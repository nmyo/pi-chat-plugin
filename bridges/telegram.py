#!/usr/bin/python3
import base64
import json
import logging
import os
import re
import secrets
from pathlib import Path
import shutil
import subprocess
import sys
import threading
import time
import urllib.request

# The bridge lives in bridges/; shared modules and data files sit at the repo root.
ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT))

from lib.config import config, read_settings
from lib import builtin_command, model_command
from shared import media, telegram_api, update as pi_update
from shared.approval import Approvals
from shared.child_lifecycle import idle_ms as child_idle_ms
from shared.progress import ProgressTurn
from shared.status import status_text as system_status

# Configuration is read once at import time, so a host that is not set up yet must
# get one actionable line instead of a traceback: a person reads a traceback as a
# crash, and an agent has nothing to act on.
def _startup_config():
    try:
        settings = read_settings()
    except Exception as error:  # noqa: BLE001 - re-raised as one readable line
        sys.exit(f"[telegram] {error}")
    platform = settings.get("telegram")
    if not isinstance(platform, dict):
        sys.exit('[telegram] 平台配置里没有 telegram 这一段。加上 '
                 '{"telegram": {"user_id": ..., "token_file": ..., "session_dir": ...}}，'
                 '字段说明见 docs/deployment.md 第 3 节。')
    return platform


CONFIG = _startup_config()


def _credential(read, what, hint):
    try:
        value = read()
    except Exception as error:  # noqa: BLE001 - re-raised as one readable line
        sys.exit(f"[telegram] 读不了 {what}：{error}。{hint}")
    if not value:
        sys.exit(f"[telegram] {what}是空的。{hint}")
    return value


USER_ID = _credential(lambda: telegram_api.load_config()['user_id'] if CONFIG.get('credentials_file') else CONFIG['user_id'], 'user_id',
                      '填你的数字用户 ID，不是用户名。')
# Credential lookup, request shape and chunking live in one module shared with the
# scheduled sender; TOKEN is only needed to build file download URLs.
TOKEN = _credential(telegram_api.token, 'bot token',
                    '把真实 token 写进 token_file，权限设成 600。')
logging.basicConfig(level=logging.INFO, format='%(asctime)s %(message)s')
# The approval protocol is shared with the gate and the QQ bridge so the title
# they match and the lifetime they honour cannot drift apart.
with open(ROOT / 'shared' / 'approval-protocol.json', encoding='utf-8') as f:
    APPROVAL = json.load(f)
APPROVAL_TITLE = APPROVAL['title']
APPROVAL_LABEL = APPROVAL['label']
APPROVAL_TTL = APPROVAL['ttl_seconds']
MAX_APPROVAL_CHARS = APPROVAL['max_details']['telegram']
# The only requests that wait for a human. Pi sends setWidget, setStatus, setTitle
# and set_editor_text too, but those are fire-and-forget decorations for a TUI this
# channel does not have; cancelling them produced a "a request was skipped" message
# on every web-search status update.
INTERACTIVE_METHODS = set(APPROVAL['interactive_methods'])
approvals = Approvals(ttl=APPROVAL_TTL)
pending_ui = {}
pending_lock = threading.Lock()

api = telegram_api.api

# Environment overrides the launcher understands; anything else is not forwarded.
BRIDGE_ENV = ('PI_MODEL_ENDPOINTS', 'PI_DEFAULT_PROVIDER',
              'PI_DEFAULT_MODEL', 'PI_MODEL_STATE_FILE', 'PI_BRIDGE_CONFIG')

# Every sentence both bridges can send in the same situation lives in one file, for
# the same reason the command catalog does: two copies drift, and the drift is only
# visible when one platform explains a failure differently from the other.
with open(ROOT / 'shared' / 'replies.json', encoding='utf-8') as f:
    REPLIES = json.load(f)


def reply(key, **fields):
    """The shared sentence for `key`, with its {placeholders} filled in."""
    template = REPLIES[key]
    return template.format(**fields) if fields else template


BUSY_TEXT = REPLIES['busy']
# The command catalog lives in commands.json so both bridges and the Telegram menu
# list the same commands with the same wording.
with open(ROOT / 'commands.json', encoding='utf-8') as f:
    CATALOG = json.load(f)
KNOWN_COMMANDS = {c['name'] for c in CATALOG['commands']}
# The catalog's commands, then the Pi builtins chat can run (lib/builtin_command.py):
# without the second half nobody would guess that /session works from a chat window.
HELP_TEXT = "\n".join([f"{c['name']} {c['help']}" for c in CATALOG['commands'] if c.get('help')]
                      + builtin_command.help_lines())
BOT_COMMANDS = [{'command': c['name'][1:], 'description': c['menu']} for c in CATALOG['commands'] if c.get('menu')]
SCHEDULE_HINT = re.compile(CATALOG['schedule_pattern'], re.I)


def send(text):
    telegram_api.send_message(text, USER_ID)

# The turn in flight: an approval prompt during it silences its progress notice.
current_progress = None

pending_media = {}
PENDING_TTL_SECONDS = 300


def remember_media(kind, value, caption=None):
    code = secrets.token_hex(4)
    pending_media[code] = (time.time(), kind, value, caption)
    cutoff = time.time() - PENDING_TTL_SECONDS
    for key in [k for k, v in pending_media.items() if v[0] < cutoff]:
        pending_media.pop(key, None)
    return code


def take_media(code):
    entry = pending_media.pop(code, None)
    if not entry or entry[0] < time.time() - PENDING_TTL_SECONDS:
        return None
    return entry[1:]


_AMBIGUOUS = object()


def live_media_codes():
    """The confirmation codes whose download offer has not yet expired."""
    now = time.time()
    return [key for key, entry in pending_media.items()
            if entry[0] >= now - PENDING_TTL_SECONDS]


def has_live_media():
    return bool(live_media_codes())


def live_media_code(selector):
    """What a "处理 [<code>] <instruction>" message refers to, or `_AMBIGUOUS`.

    Shared with the QQ bridge so the two cannot disagree about which file "处理 2"
    means. A stale selector is reported rather than silently applied to whatever
    else happens to be waiting.
    """
    picked = media.select_pending(selector, live_media_codes())
    return _AMBIGUOUS if picked == media.AMBIGUOUS else picked


def live_media_labels():
    """The waiting files in arrival order, named so the list can be counted."""
    return [media.label_of(pending_media[key][1]) for key in live_media_codes()]


class Pi:
    def __init__(self):
        self.process = None
        self._idle_since = None
    def arm_idle(self):
        """Note that the child has nothing left to answer.

        The poller is what actually stops it, on its next pass, instead of a timer
        thread: the poller already wakes up every half minute, which is close enough
        to a 30-minute limit, and a thread per bridge is a cost of its own.
        """
        self._idle_since = time.monotonic()
    def clear_idle(self):
        self._idle_since = None
    def tick_idle(self):
        """Stop the child when it has been idle since before the limit."""
        since = self._idle_since
        if since is None or self.process is None:
            return
        if (time.monotonic() - since) * 1000 >= child_idle_ms():
            logging.info('空闲了，结束 Pi 子进程')
            self.discard()
    def start(self):
        self.clear_idle()
        # Only the bridge's own overrides are forwarded: the parent environment may
        # carry unrelated Pi variables (PI_SESSION_FILE, PI_MODEL, ...) that must not
        # steer the child's session or model.
        env = {key: os.environ[key] for key in BRIDGE_ENV if key in os.environ}
        # Inherit the caller's HOME/PATH so Pi finds its own agent directory; only
        # the bridge's own overrides are added on top.
        env.update(HOME=os.environ.get('HOME', '/root'), PATH=os.environ.get('PATH', '/usr/local/bin:/usr/bin:/bin'),
                   LANG=os.environ.get('LANG', 'C.UTF-8'), PI_APPROVAL_HOST_READY='1')
        args = [config.node, str(ROOT / 'pi-launch.js'), 'telegram']
        self.process = subprocess.Popen(args, stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, cwd=str(ROOT), env=env, text=True, encoding='utf-8', bufsize=1)
    def discard(self):
        """Forget the child so the next ask starts a fresh one.

        A child reads its session once at start; anything repaired on disk since
        then is invisible to it, and a turn that ended in an error will keep
        ending in that error until it is replaced.
        """
        self.clear_idle()
        process, self.process = self.process, None
        if process is not None and process.poll() is None:
            try:
                process.kill()
            except Exception as exc:
                logging.error('Could not stop the Pi child (%s)', type(exc).__name__)
    def request(self, payload):
        # From here until the answer arrives the child is busy, so the idle clock is
        # not running. Nothing else can stop it meanwhile: the poller is this thread.
        self.clear_idle()
        try:
            return self._request(payload)
        finally:
            self.arm_idle()
    def _request(self, payload):
        """Send one command and return its `response` event, or None when the child is gone.

        Commands are not turns: the child answers them itself and emits no
        agent_settled, so waiting for one would hold the caller until the timeout.
        """
        if self.process is None or self.process.poll() is not None:
            self.start()
        body = {'id': 'telegram', **payload}
        try:
            self.process.stdin.write(json.dumps(body) + '\n')
            self.process.stdin.flush()
        except (BrokenPipeError, ValueError):
            self.discard()
            return None
        for line in self.process.stdout:
            try:
                event = json.loads(line)
            except ValueError:
                continue
            if (event.get('type') == 'response' and event.get('id') == 'telegram'
                    and event.get('command') == payload['type']):
                return event
        # The stream ended instead of answering: the child died mid-request.
        self.discard()
        return None
    def new_session(self):
        """Ask the child to start a new conversation, keeping the model and process.

        This is a bridge command, not an extension command: Pi's own /new is an
        interactive-mode command, so over RPC the switch has to be requested here.
        Replacing the child instead would resume the session it was started with --
        the old conversation, not a new one.
        """
        event = self.request({'type': 'new_session'})
        if event is None:
            return reply('backend_down')
        if not event.get('success'):
            return reply('new_session_failed', error=str(event.get('error') or REPLIES['unknown_error']))
        if event.get('data', {}).get('cancelled'):
            return reply('new_session_cancelled')
        return reply('new_session')
    def model_snapshot(self):
        """The active model and every model this child can actually use.

        Pi owns both answers (`get_state`, `get_available_models`), so the bridge
        never keeps a second list that could disagree with it.
        """
        state = self.request({'type': 'get_state'})
        if state is None or not state.get('success'):
            return None
        listed = self.request({'type': 'get_available_models'})
        if listed is None or not listed.get('success'):
            return None
        return state.get('data', {}).get('model'), listed.get('data', {}).get('models') or []
    def set_model(self, provider, model_id):
        return self.request({'type': 'set_model', 'provider': provider, 'modelId': model_id})
    def ask(self, message, images=None):
        # From here until the turn ends the child is busy, so the idle clock is not
        # running. Nothing else can stop it meanwhile: the poller is this thread.
        self.clear_idle()
        try:
            return self._ask(message, images)
        finally:
            self.arm_idle()
    def _ask(self, message, images=None):
        if self.process is None or self.process.poll() is not None:
            self.start()
        payload = {'id': 'telegram', 'type': 'prompt', 'message': message}
        if images:
            payload['images'] = images
        self.process.stdin.write(json.dumps(payload, ensure_ascii=False) + '\n')
        self.process.stdin.flush()
        texts, errors = [], []
        for line in self.process.stdout:
            try:
                event = json.loads(line)
            except ValueError:
                continue
            if event.get('type') == 'extension_ui_request':
                if event.get('method') == 'notify':
                    texts.append(event.get('message', ''))
                elif event.get('method') == 'confirm' and str(event.get('title', '')).startswith(APPROVAL_TITLE):
                    details = event.get('message', '')
                    if len(details) > MAX_APPROVAL_CHARS:
                        # Refused without a word, the user saw a task that quietly did
                        # not happen and a model that never said why. The reason is
                        # the whole message here: the operation was never shown, so
                        # approving it would be approving something unseen.
                        self.process.stdin.write(json.dumps({'type': 'extension_ui_response', 'id': event['id'], 'confirmed': False}) + '\n')
                        self.process.stdin.flush()
                        texts.append(reply('approval_too_long'))
                        continue
                    req = approvals.create('telegram', str(USER_ID), {'ui_id': event['id'], 'details': details})
                    result = {'approved': False}
                    ready = threading.Event()
                    with pending_lock:
                        pending_ui[req.code] = (ready, result)
                    # The prompt is already a sign of life and it asks a question: a
                    # "still running" line next to it would talk over the answer it
                    # needs. Same rule as the other two bridges.
                    if current_progress is not None:
                        current_progress.mark_prompted()
                    try:
                        send_approval(details, req.code)
                        # Wait in short slices so a dead Pi process ends the wait
                        # immediately instead of holding the platform busy.
                        deadline = time.monotonic() + APPROVAL_TTL
                        while not ready.wait(1):
                            if self.process is None or self.process.poll() is not None:
                                break
                            if time.monotonic() >= deadline:
                                break
                    except Exception as exc:
                        logging.error('Approval delivery failed (%s)', type(exc).__name__)
                    finally:
                        with pending_lock:
                            pending_ui.pop(req.code, None)
                        approvals.decide('telegram', str(USER_ID), req.code, False)
                    self.process.stdin.write(json.dumps({'type': 'extension_ui_response', 'id': event['id'], 'confirmed': result['approved']}) + '\n')
                    self.process.stdin.flush()
                elif event.get('method') in INTERACTIVE_METHODS:
                    # A prompt this channel cannot show (no buttons, no free-text box)
                    # is cancelled so the turn does not wait forever, and saying so is
                    # what keeps the silence from reading as a crash. The method and
                    # title are logged so an operator can find which extension asked;
                    # the body is not, because it can carry paths and command lines.
                    logging.warning('UI request not shown: method=%s title=%s',
                                    event.get('method'),
                                    str(event.get('title') or '')[:120])
                    self.process.stdin.write(json.dumps({'type': 'extension_ui_response', 'id': event['id'], 'cancelled': True}) + '\n')
                    self.process.stdin.flush()
                    texts.append(reply('request_not_shown'))
            if event.get('type') == 'response' and event.get('id') == 'telegram':
                if not event.get('success'):
                    # A failed turn is not a transient message: this child loaded its
                    # session at start, so reusing it keeps failing even after the file
                    # on disk is repaired. Drop it so the next turn starts a fresh one.
                    self.discard()
                    return reply('turn_failed',
                                 error=str(event.get('error') or REPLIES['unknown_error']))
                if event.get('data', {}).get('disposition') == 'handled':
                    return '\n'.join(texts)
            if event.get('type') == 'message_end':
                msg = event.get('message', {})
                if msg.get('role') == 'assistant':
                    texts.extend(c.get('text', '') for c in msg.get('content', []) if c.get('type') == 'text')
                    if msg.get('errorMessage'):
                        errors.append(msg['errorMessage'])
            if event.get('type') == 'agent_settled':
                # A turn that produced neither text nor an error used to return '',
                # and the sentence the user saw then came from the sender's last-resort
                # fallback -- a different sentence from the one the QQ bridge sends for
                # the same situation. Naming it here is what makes the two platforms
                # say the same thing, and keeps a reply from being empty at the source.
                joined = '\n'.join(texts)
                if joined:
                    return joined
                if errors:
                    return reply('model_no_output', reason='; '.join(errors))
                return reply('empty_answer')
        self.discard()
        return reply('backend_down')

UPLOAD_DIR = config.uploads_for('telegram')
# Telegram serves files up to 20MB through getFile; a larger file can be described but
# never fetched. Checking only our own 5GB cap meant every 20MB..5GB file was accepted,
# a confirmation code was issued, and the download then failed -- so the authoritative
# limit is the platform's, enforced from the reported size before getFile is called.
BOT_API_MAX_BYTES = 20 * 1024 * 1024
MAX_MEDIA_BYTES = BOT_API_MAX_BYTES
MIN_FREE_BYTES = 2 * 1024 ** 3
# Fallback suffix per kind, used when the platform reports no file name. The second
# column that used to sit here ("preferred") only ever fed a condition that was true
# for every entry, so the branch it guarded could not be reached.
MEDIA_KINDS = {
    'video': '.mp4', 'video_note': '.mp4', 'animation': '.mp4',
    'photo': '.jpg', 'document': '', 'audio': '.mp3', 'voice': '.ogg',
}


def media_ref(msg):
    for kind in MEDIA_KINDS:
        value = msg.get(kind)
        if value:
            return kind, value
    return None, None


def caption_of(msg):
    """Telegram puts the user's text in `caption` when it is attached to media.

    Reading only `text` treated every captioned photo as a caption-less one, so the
    actual question was dropped and the model answered a question nobody asked.
    """
    value = msg.get('caption')
    return value if isinstance(value, str) else None


def quoted_of(msg):
    """The message the user replied to, as a line to put in front of their own text.

    Telegram delivers it inline as `reply_to_message`. Reading only `text` dropped it, so
    a follow-up like 「这条呢」 reached the model with no idea what 「这条」 referred to,
    and the model either guessed or asked. Only text and the kind of media are kept:
    the quoted message is context, not a request, and a photo in it is not downloaded
    here (the user confirms a download, as with any other media).
    """
    quoted = msg.get('reply_to_message')
    if not isinstance(quoted, dict):
        return None
    body = (quoted.get('text') or quoted.get('caption') or '').strip()
    if body:
        return body
    # A quoted message with no words: name the kind so the model does not answer as
    # if it had seen the content.
    kind, _ = media_ref(quoted)
    return {'photo': '一张图片', 'video': '一段视频', 'voice': '一段语音',
            'audio': '一段音频', 'document': '一个文件'}.get(kind)


def with_quote(text, msg):
    """Prefix a request with the quoted message, marked so it cannot be mistaken for it."""
    quoted = quoted_of(msg)
    if not quoted:
        return text
    # A photo carries no words of its own; the quote is then the whole message.
    if not text:
        return '[回复的消息] ' + quoted
    return '[回复的消息] ' + quoted + '\n[我的消息] ' + text


def file_id_of(kind, value):
    if kind == 'photo':
        return max(value, key=lambda p: p.get('file_size', 0)).get('file_id')
    return (value or {}).get('file_id')


def file_size_of(kind, value):
    if kind == 'photo':
        return max((p.get('file_size', 0) for p in value), default=0)
    return (value or {}).get('file_size', 0) or 0


def handle_media(kind, value, caption=None, handling=None):
    try:
        path, reason = receive_media(kind, value)
        if not path:
            send(reason)
            return
        images = []
        if media.kind_of(kind) == 'image':
            # An attachment may be up to 20MB, but that is the download cap, not a
            # cap the model accepts. Anything above the shared limit is described
            # instead of encoded, so one large image cannot allocate a string large
            # enough to take the service down.
            too_big = media.too_large_to_solve(Path(path).stat().st_size)
            if too_big:
                send(media.too_large_reason())
                return
            try:
                # Telegram always stores photos as JPEG, but `document` can be any
                # image, and labelling a PNG as image/jpeg makes the model's
                # provider reject or misread it.
                raw = Path(path).read_bytes()
                images.append({'type': 'image',
                               'data': base64.b64encode(raw).decode(),
                               'mimeType': media.image_mime(raw)})
            except Exception as exc:
                logging.warning('Image encode failed (%s)', type(exc).__name__)
        answer = ask_with_typing(
            media.media_prompt(kind, path, caption=caption, handling=handling), images)
        send(answer)
    finally:
        busy.release()


def free_bytes(directory):
    """Free space on the filesystem `directory` lands on.

    It may not exist yet; the answer then comes from the nearest ancestor that does,
    which is the filesystem it will be created on. A statvfs that fails for another
    reason reports no limit instead of refusing: the refusal wording promises a full
    disk, which is not what happened, and the write that follows names the real cause.
    """
    path = Path(directory)
    while True:
        try:
            return shutil.disk_usage(str(path)).free
        except OSError:
            if path.parent == path:
                return float('inf')
            path = path.parent


def receive_media(kind, value):
    """Download an attachment to the uploads directory and return its path.

    Size, free space and the Bot API limit are checked before downloading; any
    failure returns a short reason instead of a partial file.
    """
    expected = value.get('file_size') if kind != 'photo' else max((p.get('file_size', 0) for p in value), default=0)
    ext = MEDIA_KINDS[kind]
    name = (value.get('file_name') if isinstance(value, dict) else None) or ''
    suffix = Path(name).suffix or ext
    file_id = file_id_of(kind, value)
    info = api('getFile', {'file_id': file_id})
    size = info.get('file_size') or expected or 0
    if size > MAX_MEDIA_BYTES:
        return None, '这个文件超过了 %dMB，Telegram 不允许机器人下载。请压缩后重发。' % (MAX_MEDIA_BYTES // (1024 * 1024))
    if free_bytes(UPLOAD_DIR) - size < MIN_FREE_BYTES:
        return None, reply('disk_full')
    UPLOAD_DIR.mkdir(parents=True, exist_ok=True)
    target = UPLOAD_DIR / (info.get('file_unique_id', 'file') + suffix)
    url = 'https://api.telegram.org/file/bot' + TOKEN + '/' + info['file_path']
    try:
        with urllib.request.urlopen(url, timeout=300) as response, open(target, 'wb') as out:
            shutil.copyfileobj(response, out, 1024 * 1024)
    except Exception as exc:
        target.unlink(missing_ok=True)
        logging.error('Media download failed (%s)', type(exc).__name__)
        return None, '下载失败，可能是文件太大或链接已过期，请重发一次。'
    return str(target), None


def send_approval(details, code):
    # Buttons are bound to the confirmation code for this exact operation.
    keyboard = {'inline_keyboard': [[
        {'text': '同意', 'callback_data': 'approve:' + code},
        {'text': '拒绝', 'callback_data': 'deny:' + code},
    ]]}
    label = APPROVAL_LABEL
    for i in range(0, len(details), 3500):
        chunk = details[i:i+3500]
        payload = {'chat_id': USER_ID, 'text': (label + '\n' if i == 0 else '') + chunk}
        if i + 3500 >= len(details):
            payload['reply_markup'] = keyboard
        result = api('sendMessage', payload)
        if i + 3500 >= len(details):
            return result.get('message_id')


def handle_callback(callback):
    message = callback.get('message') or {}
    if (message.get('chat') or {}).get('id') != USER_ID or str((callback.get('from') or {}).get('id')) != str(USER_ID):
        return
    callback_id = callback.get('id')
    data = callback.get('data') or ''
    action, _, code = data.partition(':')
    if action not in ('approve', 'deny') or not code:
        api('answerCallbackQuery', {'callback_query_id': callback_id, 'text': '这个审批已经失效了。'})
        return
    allow = action == 'approve'
    with pending_lock:
        pending = pending_ui.get(code)
        operation = approvals.decide('telegram', str(USER_ID), code, allow)
        accepted = pending is not None and (operation is not None or not allow)
        if accepted:
            pending[1]['approved'] = operation is not None
            pending[1]['message_id'] = message.get('message_id')
            pending[0].set()
    if not accepted:
        api('answerCallbackQuery', {'callback_query_id': callback_id, 'text': '这个审批已经处理过或已失效。'})
        return
    api('answerCallbackQuery', {'callback_query_id': callback_id,
                                'text': reply('approval_given') if operation is not None
                                else reply('approval_denied')})
    try:
        edit = {'chat_id': USER_ID, 'message_id': message.get('message_id'), 'reply_markup': {'inline_keyboard': []}}
        if isinstance(message.get('text'), str):
            edit['text'] = message['text'] + ('\n\n' + reply('approval_given')
                                              if operation is not None
                                              else '\n\n' + reply('approval_denied'))
        api('editMessageText' if 'text' in edit else 'editMessageReplyMarkup', edit)
    except Exception as exc:
        logging.warning('Approval message update failed (%s)', type(exc).__name__)


def ask_with_typing(message, images=None):
    """Run one turn while saying it is alive.

    The typing indicator is refreshed every few seconds because Telegram clears it,
    but it only helps while this chat is open on screen: the shared "still running"
    sentence is what survives a closed laptop or a glance five minutes later. Both
    are started here, so every path that reaches the model (text, media, quoted
    media) behaves the same, and the wording and timing live in shared/.
    """
    global current_progress
    stop = threading.Event()
    def show_typing():
        while not stop.is_set():
            try:
                api('sendChatAction', {'chat_id': USER_ID, 'action': 'typing'})
            except Exception as exc:
                logging.warning('Typing indicator failed (%s)', type(exc).__name__)
            if stop.wait(4):
                break
    worker = threading.Thread(target=show_typing, daemon=True)
    worker.start()
    progress = ProgressTurn(send).start()
    current_progress = progress
    try:
        return pi.ask(message, images)
    finally:
        # The note threads must not outlive the turn: a stale "still running" after
        # the answer is worse than silence, and it would keep this bridge's HTTP
        # stub alive in a test long after the test ended.
        current_progress = None
        progress.stop()
        stop.set()

pi = Pi()


def builtin_answer(route):
    """Answer a Pi builtin command (/session, /thinking, /name ...) from chat.

    The terminal dispatches these itself and nothing over RPC does; lib/builtin_command.py
    knows which ones have an RPC equivalent and which can only be used on the host.
    """
    return builtin_command.answer(REPLIES, route, pi.request)


def model_answer(text):
    """Answer /model: list when bare, switch when the argument names a model.

    The child is the only owner of the model list, so nothing is cached here; the
    wording, the pick and the reachability refusal live in lib/model_command.py,
    which the other two bridges mirror.
    """
    parts = text.split(None, 1)
    argument = parts[1].strip() if len(parts) > 1 else ''
    snapshot = pi.model_snapshot()
    if snapshot is None:
        return reply('backend_down')
    return model_command.answer(REPLIES, snapshot, argument, pi.set_model)

try:
    api('setMyCommands', {'commands': BOT_COMMANDS})
except Exception as exc:
    logging.warning('Register bot commands failed (%s)', type(exc).__name__)
try:
    send('机器人服务已启动。')
except Exception as exc:
    logging.warning('Startup notification failed (%s)', type(exc).__name__)
offset = None
# A command is a slash followed by letters and nothing else; "/etc/hosts" or
# "/var/log 是什么" are paths and messages, not commands.
def schedule_from_text(text):
    """Turn a short natural-language reminder into the bridge's /schedule command."""
    match = SCHEDULE_HINT.match(text)
    if not match:
        return None
    amount = int(match.group(1))
    unit = match.group(2).lower()
    if unit in ('秒', 's'):
        delay = f'{amount}s'
    elif unit in ('小时', 'h'):
        delay = f'{amount}h'
    else:
        delay = f'{amount}m'
    message = (match.group(3) or '').strip() or '时间到了'
    return '/schedule once ' + delay + ' ' + message


def is_command(text):
    first = text.split()[0] if text.split() else ''
    return re.fullmatch(r'/[A-Za-z][A-Za-z0-9_-]*', first) is not None


busy = threading.Lock()
busy_lock = threading.Lock()


def handle_update(keep):
    """Update Pi, then restart the service unless the caller asked to keep it.

    The update itself is `pi update`, not a second implementation: this only fills in
    the installation the bridge launches and the npm prefix that owns it.
    """
    try:
        outcome = pi_update.update(pi_update.plan())
        if not outcome['ok']:
            reason = '超时' if outcome['killed'] else '失败'
            send(reply('update_failed', reason=reason, seconds=outcome['seconds'],
                       summary=outcome['summary']))
            return
        send(reply('updated', seconds=outcome['seconds'], summary=outcome['summary']))
        if keep:
            send(reply('update_kept'))
            return
        send(reply('restarting'))
        api('getUpdates', {'offset': offset, 'timeout': 0, 'limit': 1,
                           'allowed_updates': ['message', 'callback_query']})
        subprocess.run(['/usr/bin/systemctl', '--no-block', 'restart',
                        'pi-telegram.service'], check=True)
    except Exception as exc:
        logging.error('Update failed (%s)', type(exc).__name__)
        send(reply('update_failed', reason='失败', seconds=0,
                   summary=reply('unknown_error')))
    finally:
        busy.release()


def handle_task(text, images=None):
    try:
        try:
            answer = ask_with_typing(text, images)
        except Exception as exc:
            logging.error('Task failed (%s)', type(exc).__name__)
            pi.discard()
            answer = reply('backend_down')
        send(answer)
    except Exception as exc:
        logging.error('Task reply failed (%s)', type(exc).__name__)
    finally:
        busy.release()

def main():
    """Poll Telegram until the process is restarted.

    Only the entry point calls this: importing the module must not start a second
    poller. It once did, and Telegram answered 409 to both long polls until the
    stray process was killed.
    """
    global offset
    while True:
        # 每条更新之前先看一眼子进程还该不该留着：没有消息要答的时候，它只是
        # Pi 运行时的内存，而下一条消息本来就会拉起一个新的。
        pi.tick_idle()
        try:
            data = {'timeout': 30, 'limit': 1, 'allowed_updates': ['message', 'callback_query']}
            if offset is not None:
                data['offset'] = offset
            for update in api('getUpdates', data):
                # 每条更新之前再看一眼：这条消息可能是空闲超时之后的第一条，那就该由
                # 一个新的子进程来答，而不是唤醒一个已经超时的。
                pi.tick_idle()
                offset = update['update_id'] + 1
                callback = update.get('callback_query')
                if callback:
                    handle_callback(callback)
                    continue
                msg = update.get('message', {})
                if msg.get('chat', {}).get('type') != 'private' or msg.get('from', {}).get('id') != USER_ID or msg.get('chat', {}).get('id') != USER_ID:
                    continue
                text = msg.get('text')
                # A reply to an attachment carries an attachment too: the quoted photo is
                # what the question is about. Reading only the current message's `photo`
                # meant that asking about a quoted image produced a text-only request, so
                # the model was told an image existed and given none.
                #
                # Promoted here rather than handled in a new branch: then the confirm,
                # download, ignore and timeout rules are the ones that already exist, and
                # a quoted file cannot drift into a second, subtly different path.
                promoted = False
                if text and not media_ref(msg)[0]:
                    quoted_kind, quoted_value = media_ref(msg.get('reply_to_message') or {})
                    if quoted_kind:
                        msg = dict(msg, **{quoted_kind: quoted_value})
                        promoted = True
                kind, value = media_ref(msg)
                # `promoted` is the reply case: the attachment belongs to the quoted
                # message and the user's text is the question about it. Without this
                # condition the branch required an empty `text`, so a quoted photo asked
                # about in words was never offered for download at all.
                if kind and (not text or promoted):
                    size = file_size_of(kind, value)
                    if size > MAX_MEDIA_BYTES:
                        send('这个文件超过了 %dMB，Telegram 不允许机器人下载。\n压缩后再发，或者只发关键部分。'
                             % (MAX_MEDIA_BYTES // (1024 * 1024)))
                        continue
                    context = (text or '').strip() if promoted \
                        else with_quote(text or caption_of(msg) or '', msg).strip()
                    code = remember_media(kind, value, context or None)
                    send(media.confirm_prompt(kind, size, code, context=context))
                    continue
                if not text or not text.strip():
                    # Neither a caption nor a quoted attachment: nothing to work on.
                    send(media.unsupported_prompt())
                    continue
                # A waiting attachment claims "处理" and the decline words before anything
                # else looks at the message: "否" is also an approval denial word, and an
                # approval branch placed first answered a declined photo with "现在没有
                # 待处理的审批". Declining first means the words mean what the user is
                # currently being asked.
                # Parsed once: the branch test and the body must agree, and re-parsing
                # in the body is how the two come to disagree after an edit.
                confirmation = media.parse_confirmation(text)
                declining = media.parse_decline(text)
                if has_live_media() and (declining or confirmation):
                    if declining:
                        # Declining has to *remove* the offers. Replying "已忽略" while the
                        # entries stayed in pending_media meant the same files could still
                        # be downloaded afterwards with a bare "处理" -- a decision that
                        # does not take effect is worse than no decision. Every offer goes,
                        # because "否" answers the question currently being asked and that
                        # question is "do you want this download at all".
                        for code in live_media_codes():
                            take_media(code)
                        send(media.declined_prompt())
                    else:
                        # Anything after the code is the instruction for this file. Matching
                        # the whole message as "处理 <code>" dropped every trailing sentence,
                        # the message then fell through to the model as a plain task with no
                        # image, and the model went looking for a file named after the code.
                        code, handling = confirmation
                        # No code means "the file I just sent": unambiguous only when exactly
                        # one attachment is waiting. Guessing between two would download the
                        # wrong one, so the ambiguity is answered rather than resolved.
                        live = live_media_code(code)
                        if live is _AMBIGUOUS:
                            send(media.ambiguous_pending_prompt(live_media_labels()))
                        elif live is None:
                            send(media.no_pending_prompt() if code is None
                                 else reply('stale_media'))
                        elif busy.locked():
                            send(BUSY_TEXT)
                        else:
                            busy.acquire()
                            threading.Thread(target=handle_media,
                                             args=(*take_media(live), handling or None),
                                             daemon=True).start()
                elif text == '忽略' or confirmation or declining:
                    # Reached only when nothing is waiting: a waiting attachment claimed
                    # these words above. Saying so is the point -- the alternative was
                    # handing "处理" to the model as an ordinary task, which answers a
                    # request to download a file nobody offered.
                    send(media.no_pending_prompt())
                elif (command := schedule_from_text(text)):
                    # Answered by the bridge so it works even if the model does not call
                    # /schedule itself. Parsed once: the helper is pure today, and calling
                    # it in both the test and the body lets the two disagree later.
                    busy_notice = False
                    with busy_lock:
                        if busy.acquire(blocking=False):
                            threading.Thread(target=handle_task, args=(command,), daemon=True).start()
                        else:
                            busy_notice = True
                    if busy_notice:
                        send(BUSY_TEXT)
                # Built-in commands are answered before anything is handed to the model,
                # in the same order as the QQ bridge: media, reminders, built-ins, then
                # the task. Keeping one order means the same message gets the same
                # answer on both platforms.
                elif text.split()[0] == '/help':
                    send(HELP_TEXT)
                elif text == '/start':
                    send(reply('connected'))
                elif text == '/status':
                    send(system_status())
                elif text == '/new':
                    # A new conversation with the same child and model: only the session
                    # is replaced. Refused while a turn runs, because the switch would
                    # throw away the answer the user is still waiting for.
                    if busy.locked():
                        send(BUSY_TEXT)
                    else:
                        send(pi.new_session())
                elif text.split()[0] == '/model':
                    # Pi's own /model is an interactive selector, so the list and the
                    # switch are asked for over RPC. Refused while a turn runs: the
                    # answer being waited for would land under a different model.
                    if busy.locked():
                        send(BUSY_TEXT)
                    else:
                        send(model_answer(text))
                elif text == '/reload':
                    # Refresh only the Pi child: it reads its session once at start, so a
                    # repaired or rotated session is invisible until it is replaced. The
                    # service, its poll offset and the approval state all survive, which
                    # is the difference from /restart.
                    # Only when idle: replacing a child mid-turn would discard the answer
                    # the user is still waiting for.
                    if busy.locked():
                        send(BUSY_TEXT)
                    else:
                        pi.discard()
                        # Start the replacement now rather than on the next message: the
                        # reply then means the session was actually re-read, not queued to.
                        pi.start()
                        send(reply('reloaded'))
                elif text.split()[0] == '/update':
                    # Updating without restarting is a no-op here: the bridge resolves its
                    # Pi executable once at start, so the new files would sit unused. The
                    # restart is therefore the default, and "keep" is for a turn that must
                    # not be dropped. Acknowledge first: the restart ends this process.
                    keep = len(text.split()) > 1 and text.split()[1] in ('keep', '--keep', '--no-restart')
                    if busy.locked():
                        send(BUSY_TEXT)
                    else:
                        busy.acquire()
                        try:
                            send(reply('updating'))
                            threading.Thread(target=handle_update, args=(keep,), daemon=True).start()
                        except Exception:
                            busy.release()
                            raise
                elif text == '/restart':
                    send(reply('restarting'))
                    # Acknowledge the restart update before restarting to prevent a loop.
                    api('getUpdates', {'offset': offset, 'timeout': 0, 'limit': 1, 'allowed_updates': ['message', 'callback_query']})
                    subprocess.run(['/usr/bin/systemctl', '--no-block', 'restart', 'pi-telegram.service'], check=True)
                    break
                elif (route := builtin_command.route(text)) is not None:
                    # Pi's own /session, /thinking, /name ... have no dispatcher over RPC.
                    # The ones with an RPC equivalent are answered here and the rest say the
                    # host terminal is needed, so none of them reaches the model as a task
                    # ("/session" used to come back as 没有这个命令).
                    # A route that needs the child waits its turn like /model: one command
                    # per child at a time, or the two answers read each other's lines.
                    if route['action'] and busy.locked():
                        send(BUSY_TEXT)
                    else:
                        send(builtin_answer(route))
                elif is_command(text) and text.split()[0] not in KNOWN_COMMANDS:
                    # Only a bare command word is treated as a command; paths such as
                    # /var/log are ordinary messages and reach the model.
                    send(reply('unknown_command'))
                else:
                    busy_notice = False
                    with busy_lock:
                        if busy.acquire(blocking=False):
                            # A reply carries the message it answers; without it the request is
                            # ambiguous and the model has to guess what was meant.
                            threading.Thread(target=handle_task, args=(with_quote(text, msg),), daemon=True).start()
                        else:
                            busy_notice = True
                    if busy_notice:
                        send(BUSY_TEXT)
        except telegram_api.RateLimited as exc:
            logging.warning('Telegram 限流，%s 秒后重试。', exc.retry_after)
            time.sleep(exc.retry_after)
        except Exception as exc:
            # Never log URLs or exception text: HTTP errors may contain the bot token.
            logging.error('Request or Pi processing failed (%s); retrying', type(exc).__name__)
            time.sleep(5)


if __name__ == '__main__':
    main()
