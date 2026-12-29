#!/usr/bin/python3
import base64
import fcntl
import json
import logging
import os
import re
import secrets
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import threading
import time
import urllib.request

# The bridge lives in bridges/; shared modules and data files sit at the repo root.
ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT))

from lib.config import config, read_settings
from lib.access import grant, revoke
from lib.credential_path import validate_credential_path
from lib import builtin_command, model_command
from shared import media, telegram_api, telegram_media, update as pi_update, video
from shared.child_lifecycle import idle_ms as child_idle_ms
from shared.turn_timeout import turn_timeout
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


def _allowed_users(owner):
    """The accounts that may use this bot: the owner plus `user_ids`.

    A malformed entry stops the bridge with one readable line instead of dropping it:
    silently ignoring a typo'd ID is what makes a person think the bot is broken, and
    silently accepting a string would whitelist whatever int() happens to produce.
    """
    extra = CONFIG.get('user_ids')
    if extra is None:
        return frozenset({owner})
    if not isinstance(extra, list):
        sys.exit('[telegram] user_ids 必须是数字列表，例如 [123456789, 987654321]。'
                 '字段说明见 docs/deployment.md 第 3 节。')
    users = {owner}
    for value in extra:
        if not isinstance(value, int) or isinstance(value, bool) or value <= 0:
            sys.exit(f'[telegram] user_ids 里的 {value!r} 不是有效的数字用户 ID。'
                     '字段说明见 docs/deployment.md 第 3 节。')
        users.add(value)
    return frozenset(users)


USERS = set(_allowed_users(USER_ID))
USER_HELP = '/users 查看授权名单\n/deluser 用户ID 撤销授权'
ACCESS = json.loads((ROOT / 'shared/access.json').read_text(encoding='utf-8'))
access_requests = {}
access_cooldown = {}
access_times = []
access_workers = threading.BoundedSemaphore(ACCESS['burst'])


def active_users():
    try:
        current = read_settings()['telegram']
        owner = current.get('user_id')
        if current.get('credentials_file'):
            with open(validate_credential_path(current['credentials_file']), encoding='utf8') as source:
                owner = json.load(source)['userId']
        ids = current.get('user_ids', [])
        if type(owner) is not int or owner != USER_ID or not isinstance(ids, list):
            return set()
        return USERS.intersection({owner, *(i for i in ids if type(i) is int)})
    except Exception as exc:
        logging.error('无法复核 Telegram 授权，已拒绝请求 (%s)', type(exc).__name__)
        return set()


def authorized(account):
    return type(account) is int and account in USERS and account in active_users()


# Credential lookup, request shape and chunking live in one module shared with the
# scheduled sender; TOKEN is only needed to build file download URLs.
TOKEN = _credential(telegram_api.token, 'bot token',
                    '把真实 token 写进 token_file，权限设成 600。')
logging.basicConfig(level=logging.INFO, format='%(asctime)s %(message)s')
# The only requests that wait for a human. Pi sends setWidget, setStatus, setTitle
# and set_editor_text too, but those are fire-and-forget decorations for a TUI this
# channel does not have; cancelling them produced a "a request was skipped" message
# on every web-search status update.
INTERACTIVE_METHODS = {'confirm', 'select', 'input', 'editor'}
SEND_FILE_TITLE = 'pi-chat-bridge:send-file'

api = telegram_api.api

# Environment overrides the launcher understands; anything else is not forwarded.
BRIDGE_ENV = ('PI_MODEL_ENDPOINTS', 'PI_DEFAULT_PROVIDER',
              'PI_DEFAULT_MODEL', 'PI_MODEL_STATE_FILE', 'PI_BRIDGE_CONFIG', 'PI_PLATFORM_CONFIG', 'PI_AGENT_DIR', 'PI_BRIDGE_STATE_DIR')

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


class ChatState:
    """Everything that belongs to one conversation.

    These lived at module level while exactly one account was allowed, which was the
    same thing. A second account made them shared: one busy flag meant one person's
    message was refused while another's turn ran, and one set of pending offers meant
    a download offered in one chat could be confirmed from the other.
    """

    def __init__(self, chat_id):
        self.chat_id = chat_id
        self.revoked = threading.Event()
        self.pi = Pi(self)
        self.busy = threading.Lock()
        self.busy_lock = threading.Lock()
        self.waiting = []
        self.conversing = False
        self.cancelled = threading.Event()
        self.pending_media = {}
        self.last_used = time.monotonic()


STATES = {}
STATES_LOCK = threading.Lock()
# A child is tens of MB of Pi runtime and one host runs three bridges. This is a
# memory guard, not a queue: children that are all busy are left alone rather than
# refused, and a new message still gets an answer.
MAX_CHILDREN = 3


def state_for(chat_id):
    with STATES_LOCK:
        state = STATES.get(chat_id)
        if state is None:
            state = STATES[chat_id] = ChatState(chat_id)
        state.last_used = time.monotonic()
        return state


# A chat whose child already exited still costs a dictionary entry. Keeping one per
# id that ever wrote would grow for the life of the service, so an idle state without
# a child is forgotten once it has been untouched this long -- recent ones are kept,
# because the message being handled may be about to start its child again.
STALE_STATE_SECONDS = 60


def make_room(chat_id):
    """Stop the least recently used idle child when the cap is reached."""
    now = time.monotonic()
    with STATES_LOCK:
        others = []
        for state in list(STATES.values()):
            if state.chat_id == chat_id:
                continue
            if (state.pi.process is None and not state.busy.locked()
                    and now - state.last_used > STALE_STATE_SECONDS):
                STATES.pop(state.chat_id, None)
                continue
            others.append(state)
    live = [s for s in others if s.pi.process is not None and s.pi.process.poll() is None]
    if len(live) < MAX_CHILDREN:
        return
    idle = sorted((s for s in live if not s.busy.locked()), key=lambda s: s.last_used)
    for state in idle[:len(live) - MAX_CHILDREN + 1]:
        logging.info('子进程数到上限，结束 %s 的空闲子进程', state.chat_id)
        state.pi.discard()


def send_turn(state, text):
    # The old state remains invalid even if this ID is granted again.
    if not state.revoked.is_set() and authorized(state.chat_id) and not state.revoked.is_set():
        send(text, state.chat_id)


def maintenance_lock():
    directory = Path(os.environ.get('PI_BRIDGE_STATE_DIR') or config.state_dir)
    directory.mkdir(mode=0o700, parents=True, exist_ok=True)
    fd = os.open(directory, os.O_DIRECTORY | os.O_NOFOLLOW | os.O_RDONLY)
    try:
        fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
        return fd
    except OSError:
        os.close(fd)
        return None


def send(text, chat_id=None):
    """Send to `chat_id`, or to the owner when the caller has no chat (startup)."""
    telegram_api.send_message(text, USER_ID if chat_id is None else chat_id)


PENDING_TTL_SECONDS = 300


def remember_media(state, kind, value, caption=None):
    code = secrets.token_hex(4)
    state.pending_media[code] = (time.time(), kind, value, caption)
    cutoff = time.time() - PENDING_TTL_SECONDS
    for key in [k for k, v in state.pending_media.items() if v[0] < cutoff]:
        state.pending_media.pop(key, None)
    return code


def take_media(state, code):
    entry = state.pending_media.pop(code, None)
    if not entry or entry[0] < time.time() - PENDING_TTL_SECONDS:
        return None
    return entry[1:]


_AMBIGUOUS = object()


def live_media_codes(state):
    """The confirmation codes whose download offer has not yet expired."""
    now = time.time()
    return [key for key, entry in state.pending_media.items()
            if entry[0] >= now - PENDING_TTL_SECONDS]


def has_live_media(state):
    return bool(live_media_codes(state))


def live_media_code(state, selector):
    """What a "处理 [<code>] <instruction>" message refers to, or `_AMBIGUOUS`.

    Shared with the QQ bridge so the two cannot disagree about which file "处理 2"
    means. A stale selector is reported rather than silently applied to whatever
    else happens to be waiting.
    """
    picked = media.select_pending(selector, live_media_codes(state))
    return _AMBIGUOUS if picked == media.AMBIGUOUS else picked


def live_media_labels(state):
    """The waiting files in arrival order, named so the list can be counted."""
    return [media.label_of(state.pending_media[key][1]) for key in live_media_codes(state)]


class Pi:
    def __init__(self, chat):
        self.chat = chat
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
        if self.chat.revoked.is_set() or not authorized(self.chat.chat_id):
            raise PermissionError('授权已撤销')
        make_room(self.chat.chat_id)
        # Only the bridge's own overrides are forwarded: the parent environment may
        # carry unrelated Pi variables (PI_SESSION_FILE, PI_MODEL, ...) that must not
        # steer the child's session or model.
        env = {key: os.environ[key] for key in BRIDGE_ENV if key in os.environ}
        # Inherit the caller's HOME/PATH so Pi finds its own agent directory; only
        # the bridge's own overrides are added on top.
        env.update(HOME=os.environ.get('HOME', '/root'), PATH=os.environ.get('PATH', '/usr/local/bin:/usr/bin:/bin'),
                   LANG=os.environ.get('LANG', 'C.UTF-8'))
        env['PI_REMINDER_BOT'] = TOKEN.partition(':')[0] if ':' in TOKEN else ''
        env['PI_CHAT_USER'] = env['PI_CHAT_ID'] = str(self.chat.chat_id)
        args = [config.node, str(ROOT / 'pi-launch.js'), 'telegram']
        self.process = subprocess.Popen(args, start_new_session=True, stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, cwd=str(ROOT), env=env, text=True, encoding='utf-8', bufsize=1)
        if self.chat.revoked.is_set():
            self.discard()
            raise PermissionError('授权已撤销')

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
                if getattr(process, 'pid', None):
                    os.killpg(process.pid, 9)
                else:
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
        with self.chat.busy_lock:
            if self.chat.cancelled.is_set():
                return None
            if self.process is None or self.process.poll() is not None:
                self.start()
            process = self.process
        expired = threading.Event()

        def expire():
            if self.process is process and process.poll() is None:
                expired.set()
                try:
                    if getattr(process, 'pid', None):
                        os.killpg(process.pid, 9)
                    else:
                        process.kill()
                except OSError as exc:
                    logging.error('Pi timeout stop failed (%s)', type(exc).__name__)

        timer = threading.Timer(turn_timeout(), expire)
        timer.daemon = True
        timer.start()
        try:
            answer = self._read_turn(message, images)
        except (BrokenPipeError, OSError):
            if not expired.is_set():
                raise
        finally:
            timer.cancel()
            timer.join()
        if expired.is_set():
            self.discard()
            return reply('turn_timeout')
        return answer

    def _read_turn(self, message, images):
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
                elif event.get('method') == 'confirm' and event.get('title') == SEND_FILE_TITLE:
                    self._handle_send_file(event)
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
                    return reply('turn_failed')
                if event.get('data', {}).get('disposition') == 'handled':
                    return '\n'.join(texts) or reply('empty_answer')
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
                    return reply('model_no_output')
                return reply('empty_answer')
        self.discard()
        return reply('backend_down')

    def _handle_send_file(self, event):
        """Upload a local file for the child's send_file tool and answer its confirm.

        The tool blocks the turn until this response arrives. The bridge keeps the
        recipient (this chat), so a prompt cannot redirect the file to another chat.
        """
        def respond(confirmed):
            try:
                self.process.stdin.write(json.dumps({
                    'type': 'extension_ui_response', 'id': event.get('id'),
                    'confirmed': bool(confirmed), 'cancelled': False,
                }) + '\n')
                self.process.stdin.flush()
            except (BrokenPipeError, OSError, ValueError):
                pass

        try:
            payload = json.loads(event.get('message') or '')
            if not isinstance(payload, dict) or not isinstance(payload.get('path'), str) or not payload['path']:
                raise ValueError('请求无效')
            if self.chat.revoked.is_set() or not authorized(self.chat.chat_id):
                raise PermissionError('授权已撤销')
            caption = payload.get('caption') if isinstance(payload.get('caption'), str) else ''
            worker = CONFIG.get('worker') if isinstance(CONFIG.get('worker'), dict) else {}
            roots = [config.agent_dir]
            if worker.get('agent_dir'):
                roots.append(worker['agent_dir'])
            telegram_media.send_local_file(payload['path'], caption, self.chat.chat_id, roots)
            respond(True)
        except Exception as exc:  # noqa: BLE001 - failure is reported through the tool
            logging.warning('发送文件失败 (%s)', str(exc)[:160])
            respond(False)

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


def video_frames(path):
    """Extract frames from a received video -> (images, info), empty on failure.

    Frames are read into memory and the temporary directory is removed before the
    model is asked, so a rejected or failed turn leaves no frames behind. Extraction
    is best-effort: if ffmpeg/ffprobe are missing or the file cannot be decoded, the
    caller sends the path-only prompt instead of failing the conversation.
    """
    directory = None
    try:
        UPLOAD_DIR.mkdir(parents=True, exist_ok=True, mode=0o700)
        directory = tempfile.mkdtemp(prefix='.video-', dir=str(UPLOAD_DIR))
        result = video.extract_frames(path, directory)
        if not result.get('ok') or not result.get('frames'):
            logging.warning('Video frames unavailable (%s)', result.get('reason', 'failed'))
            return [], None
        images = []
        total = 0
        for frame in result['frames']:
            raw = Path(frame).read_bytes()
            if len(raw) > media.SOLVER_IMAGE_BYTES:
                continue
            total += len(raw)
            # The whole images block must fit one RPC request: cap the combined
            # size at the same 20MB limit used for a single image.
            if total > media.SOLVER_IMAGE_BYTES:
                break
            images.append({'type': 'image',
                           'data': base64.b64encode(raw).decode(),
                           'mimeType': media.image_mime(raw)})
        if not images:
            return [], None
        info = {'frames': len(images), 'duration': result.get('duration', 0),
                'width': result.get('width', 0), 'height': result.get('height', 0)}
        return images, info
    except Exception as exc:
        logging.warning('Video frame extraction failed (%s)', type(exc).__name__)
        return [], None
    finally:
        if directory:
            shutil.rmtree(directory, ignore_errors=True)


def run_media_turn(state, kind, value, caption=None, handling=None):
    path, reason = receive_media(kind, value)
    if state.cancelled.is_set():
        return
    if not path:
        send_turn(state, reason)
        return
    images = []
    video_info = None
    if media.kind_of(kind) == 'image':
        # An attachment may be up to 20MB, but that is the download cap, not a
        # cap the model accepts. Anything above the shared limit is described
        # instead of encoded, so one large image cannot allocate a string large
        # enough to take the service down.
        too_big = media.too_large_to_solve(Path(path).stat().st_size)
        if too_big:
            send_turn(state, media.too_large_reason())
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
    elif media.kind_of(kind) == 'video':
        frames, video_info = video_frames(path)
        images.extend(frames)
        if state.cancelled.is_set():
            return
    answer = ask_with_typing(
        state,
        media.media_prompt(kind, path, caption=caption, handling=handling,
                           frames=video_info),
        images)
    if answer and not state.cancelled.is_set():
        send_turn(state, answer)


def handle_media(state, kind, value, caption=None, handling=None):
    try:
        try:
            run_media_turn(state, kind, value, caption, handling)
        except Exception as exc:
            logging.error('Media task failed (%s)', type(exc).__name__)
            send_turn(state, reply('backend_down'))
    finally:
        following = next_task(state)
        if following is not None:
            handle_task(state, following)


def free_bytes(directory):
    """Free space on the filesystem `directory` lands on.

    The caller creates the directory first; unknown capacity blocks the transfer.
    """
    try:
        return shutil.disk_usage(str(directory)).free
    except OSError:
        return 0


def receive_media(kind, value):
    try:
        UPLOAD_DIR.mkdir(parents=True, exist_ok=True, mode=0o700)
        directory = os.open(UPLOAD_DIR.parent, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
        try:
            fcntl.flock(directory, fcntl.LOCK_EX | fcntl.LOCK_NB)
            return receive_locked(kind, value)
        finally:
            os.close(directory)
    except OSError as error:
        logging.warning('附件目录暂时不可用 (%s)', type(error).__name__)
        return None, reply('upload_busy')


def receive_locked(kind, value):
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
    used = sum(entry.stat(follow_symlinks=False).st_size for entry in UPLOAD_DIR.iterdir())
    budget_start = budget = min(MAX_MEDIA_BYTES, free_bytes(UPLOAD_DIR) - MIN_FREE_BYTES,
                                1024 ** 3 - used)
    if budget <= 0 or budget < size:
        return None, reply('disk_full')
    target = None
    try:
        if not re.fullmatch(r'\.[A-Za-z0-9]{1,12}', suffix):
            suffix = ext
        url = 'https://api.telegram.org/file/bot' + TOKEN + '/' + info['file_path']
        with urllib.request.urlopen(url, timeout=300) as response, tempfile.NamedTemporaryFile(
                dir=UPLOAD_DIR, suffix=suffix, delete=False) as out:
            target = Path(out.name)
            while chunk := response.read(65536):
                budget -= len(chunk)
                if budget < 0:
                    raise OverflowError('attachment exceeds budget')
                out.write(chunk)
            worker = CONFIG.get('worker')
            if worker:
                gid = worker['gid']
                if type(gid) is not int or not 0 < gid < 4294967295:
                    raise PermissionError('无效的附件读取组')
                os.fchown(out.fileno(), -1, gid)
                os.fchmod(out.fileno(), 0o640)
            if getattr(response, 'length', None) not in (None, 0):
                raise EOFError('incomplete attachment')
    except Exception as exc:
        if target is not None:
            target.unlink(missing_ok=True)
        logging.error('Media download failed (%s)', type(exc).__name__)
        if isinstance(exc, OverflowError):
            if media.kind_of(kind) == 'image' and media.too_large_to_solve(budget_start - budget):
                return None, media.too_large_reason()
            return None, reply('disk_full') if budget_start < MAX_MEDIA_BYTES else '文件太大，请压缩后重发。'
        return None, '下载失败，可能是文件太大或链接已过期，请重发一次。'
    return str(target), None


def ask_with_typing(state, message, images=None):
    """Run one turn while refreshing Telegram's typing indicator.

    The indicator is refreshed every few seconds because Telegram clears it, and
    no interim text is sent: the user hears back when the answer is ready.
    """
    stop = threading.Event()
    def show_typing():
        while not stop.is_set() and not state.revoked.is_set():
            try:
                api('sendChatAction', {'chat_id': state.chat_id, 'action': 'typing'})
            except Exception as exc:
                logging.warning('Typing indicator failed (%s)', type(exc).__name__)
            if stop.wait(4):
                break
    worker = threading.Thread(target=show_typing, daemon=True)
    worker.start()
    try:
        if state.revoked.is_set() or not authorized(state.chat_id):
            raise PermissionError('授权已撤销')
        return state.pi.ask(message, images)
    finally:
        stop.set()


def builtin_answer(state, route):
    """Answer a Pi builtin command (/session, /thinking, /name ...) from chat.

    The terminal dispatches these itself and nothing over RPC does; lib/builtin_command.py
    knows which ones have an RPC equivalent and which can only be used on the host.
    """
    return builtin_command.answer(REPLIES, route, state.pi.request)


def model_answer(state, text):
    """Answer /model: list when bare, switch when the argument names a model.

    The child is the only owner of the model list, so nothing is cached here; the
    wording, the pick and the reachability refusal live in lib/model_command.py,
    which the other two bridges mirror.
    """
    parts = text.split(None, 1)
    argument = parts[1].strip() if len(parts) > 1 else ''
    snapshot = state.pi.model_snapshot()
    if snapshot is None:
        return reply('backend_down')
    return model_command.answer(REPLIES, snapshot, argument, state.pi.set_model)


def announce_startup():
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


def unknown_account(account_id):
    if type(account_id) is not int or not 0 < account_id <= 2**53 - 1:
        return
    now = time.monotonic()
    for key, (_, until) in list(access_requests.items()):
        if until <= now:
            del access_requests[key]
    for key, until in list(access_cooldown.items()):
        if until <= now:
            del access_cooldown[key]
    access_times[:] = [t for t in access_times if now - t < ACCESS['window_seconds']]
    if (account_id in access_cooldown or len(access_requests) >= ACCESS['limit']
            or len(access_times) >= ACCESS['burst'] or not access_workers.acquire(False)):
        return
    access_times.append(now)
    logging.info('忽略未授权账号 %s', account_id)
    code = secrets.token_hex(6)
    access_cooldown[account_id] = now + ACCESS['minutes'] * 60
    access_requests[account_id] = (code, access_cooldown[account_id])

    def notify():
        try:
            for target, body in ((account_id, ACCESS['denied']), (USER_ID, ACCESS['prompt'].format(
                    id=account_id, code=code, minutes=ACCESS['minutes']))):
                try:
                    send(body, target)
                except Exception as error:
                    logging.warning('权限提示发送失败: %s', type(error).__name__)
        finally:
            access_workers.release()
    threading.Thread(target=notify, daemon=True).start()


def manage_users(parts):
    if parts == ['/users']:
        users = active_users()
        if USER_ID not in users:
            return '无法读取名单，请检查 Telegram 配置后重试。'
        others = '、'.join(map(str, sorted(users - {USER_ID}))) or '无'
        return f'主用户：{USER_ID}\n其他用户：{others}'
    if len(parts) != 2 or parts[0] != '/deluser' or not re.fullmatch(r'[1-9][0-9]{0,15}', parts[1]):
        return USER_HELP
    account = int(parts[1])
    if account == USER_ID:
        return '不能删除主用户。发 /users 查看其他用户。'
    if os.environ.get('PI_BRIDGE_CONFIG'):
        return '当前使用只读配置，请在 PI_BRIDGE_CONFIG 中移除对应用户并重启服务。'
    try:
        removed = revoke(config.platform_config, USER_ID, account)
    except Exception as error:
        logging.error('撤销授权失败: %s', type(error).__name__)
        return '未能撤销授权，请检查配置文件、写入权限和主用户设置后重试。'
    if not removed:
        return f'账号 {account} 不在授权名单中。发 /users 核对 ID。'
    USERS.discard(account)
    with STATES_LOCK:
        old = STATES.pop(account, None)
        if old:
            old.revoked.set()
    if old:
        old.pending_media.clear()
        old.pi.discard()
    access_requests.pop(account, None)
    return f'已撤销账号 {account} 的授权。已执行的操作不会回滚。'


def decide_access(chat_id, text):
    parts = (text or '').split()
    if parts and parts[0] in ('/users', '/deluser'):
        send(manage_users(parts) if chat_id == USER_ID else '只有主用户可以管理授权名单。', chat_id)
        return True
    if not parts or parts[0] not in ('/allow', '/deny'):
        return False
    if chat_id != USER_ID:
        send(ACCESS['owner_only'], chat_id)
        return True
    for account, (code, until) in access_requests.items():
        if len(parts) == 2 and code == parts[1] and time.monotonic() < until:
            break
    else:
        send(ACCESS['expired'])
        return True
    # Keep the cooldown even after rejection. A replay must not change a decision.
    del access_requests[account]
    if parts[0] == '/deny':
        send(ACCESS['rejected'].format(id=account))
    elif os.environ.get('PI_BRIDGE_CONFIG'):
        send(ACCESS['inline'])
    else:
        try:
            grant(config.platform_config, 'telegram', USER_ID, account)
        except Exception as error:
            logging.error('添加账号失败: %s', type(error).__name__)
            access_cooldown.pop(account, None)
            send(ACCESS['failed'])
        else:
            USERS.add(account)
            send(ACCESS['added'].format(id=account))
    return True


def handle_update(state, keep, lock_fd):
    """Update Pi, then restart the service unless the caller asked to keep it.

    The update itself is `pi update`, not a second implementation: this only fills in
    the installation the bridge launches and the npm prefix that owns it.
    """
    try:
        if state.chat_id != USER_ID or not authorized(USER_ID):
            return
        outcome = pi_update.update(pi_update.plan())
        outcome['summary'] = reply('update_private')
        if not outcome['ok']:
            reason = '超时' if outcome['killed'] else '失败'
            send(reply('update_failed', reason=reason, seconds=outcome['seconds'],
                       summary=outcome['summary']), state.chat_id)
            return
        send(reply('updated', seconds=outcome['seconds'], summary=outcome['summary']),
             state.chat_id)
        if keep:
            send(reply('update_kept'), state.chat_id)
            return
        send(reply('restarting'), state.chat_id)
        api('getUpdates', {'offset': offset, 'timeout': 0, 'limit': 1,
                           'allowed_updates': ['message']})
        subprocess.run(['/usr/bin/systemctl', '--no-block', 'restart',
                        'pi-telegram.service'], check=True)
    except Exception as exc:
        logging.error('Update failed (%s)', type(exc).__name__)
        send(reply('update_failed', reason='失败', seconds=0,
                   summary=reply('unknown_error')), state.chat_id)
    finally:
        os.close(lock_fd)
        state.busy.release()


def handle_task(state, item, images=None):
    while True:
        try:
            if isinstance(item, tuple) and item and item[0] == 'media':
                _, kind, value, caption, handling = item
                try:
                    run_media_turn(state, kind, value, caption, handling)
                except Exception as exc:
                    logging.error('Media task failed (%s)', type(exc).__name__)
                    state.pi.discard()
                    send_turn(state, reply('backend_down'))
            else:
                text = item
                try:
                    answer = ask_with_typing(state, text, images)
                except Exception as exc:
                    logging.error('Task failed (%s)', type(exc).__name__)
                    state.pi.discard()
                    answer = reply('backend_down')
                if answer == reply('backend_down') and state.pi.process is None:
                    # Reconnect once, without repeating a possibly destructive prompt.
                    with state.busy_lock:
                        if not state.cancelled.is_set() and not state.revoked.is_set():
                            try:
                                state.pi.start()
                                state.pi.arm_idle()
                            except Exception as exc:
                                logging.warning('Reconnect failed (%s)', type(exc).__name__)
                if not state.cancelled.is_set():
                    send_turn(state, answer)
        except Exception as exc:
            logging.error('Task reply failed (%s)', type(exc).__name__)
        item, images = next_task(state), None
        if item is None:
            return


def next_task(state):
    with state.busy_lock:
        state.cancelled.clear()
        if state.waiting and not state.revoked.is_set():
            return state.waiting.pop(0)
        state.waiting.clear()
        state.conversing = False
        state.busy.release()
        return None


def queue_media_task(state, kind, value, caption=None):
    """Start a small attachment's download/analysis, or queue it behind the turn."""
    item = ('media', kind, value, caption, None)
    notice = None
    with state.busy_lock:
        if state.busy.acquire(blocking=False):
            state.conversing = True
            threading.Thread(target=handle_task, args=(state, item), daemon=True).start()
        elif not state.conversing:
            notice = BUSY_TEXT
        elif len(state.waiting) >= 5:
            notice = reply('queue_full')
        else:
            state.waiting.append(item)
            notice = reply('queued')
    return notice


def main():
    """Poll Telegram until the process is restarted.

    Only the entry point calls this: importing the module must not start a second
    poller. It once did, and Telegram answered 409 to both long polls until the
    stray process was killed.
    """
    global offset
    announce_startup()
    while True:
        # 每条更新之前先看一眼子进程还该不该留着：没有消息要答的时候，它只是
        # Pi 运行时的内存，而下一条消息本来就会拉起一个新的。
        for state in list(STATES.values()):
            state.pi.tick_idle()
        try:
            # Telegram returns immediately on the first update; drain bursts in order.
            data = {'timeout': 30, 'limit': 20, 'allowed_updates': ['message']}
            if offset is not None:
                data['offset'] = offset
            for update in api('getUpdates', data):
                # 每条更新之前再看一眼：这条消息可能是空闲超时之后的第一条，那就该由
                # 一个新的子进程来答，而不是唤醒一个已经超时的。
                for state in list(STATES.values()):
                    state.pi.tick_idle()
                offset = update['update_id'] + 1
                msg = update.get('message', {})
                chat = msg.get('chat') or {}
                sender = msg.get('from') or {}
                chat_id = chat.get('id')
                # Private chat, with the same account on both sides. A group, a channel
                # or a message forwarded from somebody else is not this person writing,
                # and it says nothing about who is allowed in: logging a whitelisted
                # person as "unauthorised" because they wrote in a group would send the
                # operator to fix the wrong thing.
                if chat.get('type') != 'private' or sender.get('id') != chat_id:
                    continue
                if not authorized(chat_id):
                    if chat_id not in USERS and authorized(USER_ID):
                        unknown_account(chat_id)
                    continue
                text = msg.get('text')
                if chat_id != USER_ID and (text or '').split()[:1] in (['/update'], ['/restart']):
                    send('只有主用户可以更新或重启服务。', chat_id)
                    continue
                if decide_access(chat_id, text):
                    continue
                state = state_for(chat_id)
                if (text or '').strip() in ('停止', '取消', '/stop'):
                    with state.busy_lock:
                        stopping = state.conversing
                        if stopping:
                            state.waiting.clear()
                            state.cancelled.set()
                            state.pi.discard()
                    send_turn(state, reply('stopped' if stopping else 'nothing_running'))
                    continue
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
                             % (MAX_MEDIA_BYTES // (1024 * 1024)), chat_id)
                        continue
                    context = (text or '').strip() if promoted \
                        else with_quote(text or caption_of(msg) or '', msg).strip()
                    # Small attachments are downloaded and analysed directly; only
                    # large files need the user's y/n before spending bandwidth.
                    if not media.needs_confirmation(size):
                        notice = queue_media_task(state, kind, value, context or None)
                        if notice:
                            send_turn(state, notice)
                        continue
                    code = remember_media(state, kind, value, context or None)
                    send(media.confirm_prompt(kind, size, code, context=context), chat_id)
                    continue
                if not text or not text.strip():
                    # Neither a caption nor a quoted attachment: nothing to work on.
                    send(media.unsupported_prompt(), chat_id)
                    continue
                # Parsed once: the branch test and the body must agree, and re-parsing
                # in the body is how the two come to disagree after an edit.
                confirmation = media.parse_confirmation(text)
                declining = media.parse_decline(text)
                if has_live_media(state) and (declining or confirmation):
                    if declining:
                        # Declining has to *remove* the offers. Replying "已忽略" while the
                        # entries stayed in pending_media meant the same files could still
                        # be downloaded afterwards with a bare "处理" -- a decision that
                        # does not take effect is worse than no decision. Every offer goes,
                        # because "否" answers the question currently being asked and that
                        # question is "do you want this download at all".
                        for code in live_media_codes(state):
                            take_media(state, code)
                        send(media.declined_prompt(), chat_id)
                    else:
                        # Anything after the code is the instruction for this file. Matching
                        # the whole message as "处理 <code>" dropped every trailing sentence,
                        # the message then fell through to the model as a plain task with no
                        # image, and the model went looking for a file named after the code.
                        code, handling = confirmation
                        # No code means "the file I just sent": unambiguous only when exactly
                        # one attachment is waiting. Guessing between two would download the
                        # wrong one, so the ambiguity is answered rather than resolved.
                        live = live_media_code(state, code)
                        if live is _AMBIGUOUS:
                            send(media.ambiguous_pending_prompt(live_media_labels(state)), chat_id)
                        elif live is None:
                            send(media.no_pending_prompt() if code is None
                                 else reply('stale_media'), chat_id)
                        elif state.busy.locked():
                            send(BUSY_TEXT, chat_id)
                        else:
                            state.busy.acquire()
                            state.conversing = True
                            threading.Thread(target=handle_media,
                                             args=(state, *take_media(state, live), handling or None),
                                             daemon=True).start()
                elif text == '忽略' or confirmation or declining:
                    # Reached only when nothing is waiting: a waiting attachment claimed
                    # these words above. Saying so is the point -- the alternative was
                    # handing "处理" to the model as an ordinary task, which answers a
                    # request to download a file nobody offered.
                    send(media.no_pending_prompt(), chat_id)
                elif (command := schedule_from_text(text)):
                    # Answered by the bridge so it works even if the model does not call
                    # /schedule itself. Parsed once: the helper is pure today, and calling
                    # it in both the test and the body lets the two disagree later.
                    busy_notice = False
                    with state.busy_lock:
                        if state.busy.acquire(blocking=False):
                            threading.Thread(target=handle_task, args=(state, command),
                                             daemon=True).start()
                        else:
                            busy_notice = True
                    if busy_notice:
                        send(BUSY_TEXT, chat_id)
                # Built-in commands are answered before anything is handed to the model,
                # in the same order as the QQ bridge: media, reminders, built-ins, then
                # the task. Keeping one order means the same message gets the same
                # answer on both platforms.
                elif text.split()[0] == '/help':
                    send(HELP_TEXT + ('\n' + USER_HELP if chat_id == USER_ID else ''), chat_id)
                elif text == '/start':
                    send(reply('connected'), chat_id)
                elif text == '/status':
                    send(system_status(), chat_id)
                elif text == '/new':
                    # A new conversation with the same child and model: only the session
                    # is replaced. Refused while a turn runs, because the switch would
                    # throw away the answer the user is still waiting for.
                    if state.busy.locked():
                        send(BUSY_TEXT, chat_id)
                    else:
                        send(state.pi.new_session(), chat_id)
                elif text.split()[0] == '/model':
                    # Pi's own /model is an interactive selector, so the list and the
                    # switch are asked for over RPC. Refused while a turn runs: the
                    # answer being waited for would land under a different model.
                    if state.busy.locked():
                        send(BUSY_TEXT, chat_id)
                    else:
                        send(model_answer(state, text), chat_id)
                elif text == '/reload':
                    # Refresh only this chat's child: it reads its session once at start,
                    # so a repaired or rotated session is invisible until it is replaced.
                    # The service and its poll offset survive,
                    # which is the difference from /restart.
                    # Only when idle: replacing a child mid-turn would discard the answer
                    # the user is still waiting for.
                    if state.busy.locked():
                        send(BUSY_TEXT, chat_id)
                    else:
                        state.pi.discard()
                        # Start the replacement now rather than on the next message: the
                        # reply then means the session was actually re-read, not queued to.
                        state.pi.start()
                        send(reply('reloaded'), chat_id)
                elif text.split()[0] == '/update':
                    # Updating without restarting is a no-op here: the bridge resolves its
                    # Pi executable once at start, so the new files would sit unused. The
                    # restart is therefore the default, and "keep" is for a turn that must
                    # not be dropped. Acknowledge first: the restart ends this process.
                    keep = len(text.split()) > 1 and text.split()[1] in ('keep', '--keep', '--no-restart')
                    if state.busy.locked() or (lock_fd := maintenance_lock()) is None:
                        send(BUSY_TEXT, chat_id)
                    else:
                        state.busy.acquire()
                        try:
                            send(reply('updating'), chat_id)
                            threading.Thread(target=handle_update, args=(state, keep, lock_fd),
                                             daemon=True).start()
                        except Exception:
                            os.close(lock_fd)
                            state.busy.release()
                            raise
                elif text == '/restart':
                    lock_fd = maintenance_lock()
                    if lock_fd is None:
                        send(BUSY_TEXT, chat_id)
                        continue
                    try:
                        send(reply('restarting'), chat_id)
                    # Acknowledge the restart update before restarting to prevent a loop.
                        api('getUpdates', {'offset': offset, 'timeout': 0, 'limit': 1, 'allowed_updates': ['message']})
                        subprocess.run(['/usr/bin/systemctl', '--no-block', 'restart', 'pi-telegram.service'], check=True)
                    finally:
                        os.close(lock_fd)
                    break
                elif (route := builtin_command.route(text)) is not None:
                    # Pi's own /session, /thinking, /name ... have no dispatcher over RPC.
                    # The ones with an RPC equivalent are answered here and the rest say the
                    # host terminal is needed, so none of them reaches the model as a task
                    # ("/session" used to come back as 没有这个命令).
                    # A route that needs the child waits its turn like /model: one command
                    # per child at a time, or the two answers read each other's lines.
                    if route['action'] and state.busy.locked():
                        send(BUSY_TEXT, chat_id)
                    else:
                        send(builtin_answer(state, route), chat_id)
                elif is_command(text) and text.split()[0] not in KNOWN_COMMANDS:
                    # Only a bare command word is treated as a command; paths such as
                    # /var/log are ordinary messages and reach the model.
                    send(reply('unknown_command'), chat_id)
                else:
                    prompt = with_quote(text, msg)
                    notice = None
                    with state.busy_lock:
                        if state.busy.acquire(blocking=False):
                            state.conversing = not is_command(text)
                            threading.Thread(target=handle_task, args=(state, prompt), daemon=True).start()
                        elif not state.conversing or is_command(text):
                            notice = BUSY_TEXT
                        elif len(state.waiting) >= 5:
                            notice = reply('queue_full')
                        else:
                            state.waiting.append(prompt)
                            notice = reply('queued')
                    if notice:
                        send_turn(state, notice)
        except telegram_api.RateLimited as exc:
            logging.warning('Telegram 限流，%s 秒后重试。', exc.retry_after)
            time.sleep(exc.retry_after)
        except Exception as exc:
            # Never log URLs or exception text: HTTP errors may contain the bot token.
            logging.error('Request or Pi processing failed (%s); retrying', type(exc).__name__)
            time.sleep(5)


if __name__ == '__main__':
    main()
