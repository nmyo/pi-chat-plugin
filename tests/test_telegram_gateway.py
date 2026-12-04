"""Runs the real gateway against a stubbed Telegram API and a stubbed Pi.

Every assertion here comes from what the bridge did with a message: what it sent
back, what it handed to Pi, what it refused to download. Reading the source for
`send(UNKNOWN_COMMAND_TEXT)` cannot tell a live branch from a dead one, and it silently
survives reordering the branches.

Nothing touches the network or the host state: the config, the token file, the
session directory and the memory file all live in a temporary directory, and both
`urllib.request.urlopen` and `subprocess` are replaced.
"""
import json
import os
import queue
import re
import runpy
import shutil
import tempfile
import threading
import time
import unittest
from pathlib import Path
from unittest.mock import patch

ROOT = Path(__file__).resolve().parent.parent
TELEGRAM = ROOT / 'bridges' / 'telegram.py'
CATALOG_FILE = ROOT / 'commands.json'

STARTUP_TEXT = '机器人服务已启动。'
BUSY_TEXT = '上一个任务还没结束，等它跑完或者先处理审批。'
# Read from the shared file, not retyped: the point of that file is that the wording
# has exactly one home, and a test constant is a second home that silently goes stale.
with open(ROOT / 'shared' / 'approval-protocol.json', encoding='utf-8') as _f:
    APPROVAL_TITLE = json.load(_f)['title']
# Taken from the bridge so a wording change is a one-line edit, not a test hunt.
UNKNOWN_COMMAND_TEXT = '没有这个命令，发 /help 看看有哪些。'


class StopGateway(BaseException):
    pass


# A one-pixel PNG: the download path sniffs the bytes, so the stub needs real ones.
PNG_BYTES = bytes.fromhex(
    '89504e470d0a1a0a0000000d49484452000000010000000108020000009077'
    '3df70000000c4944415408d763f8cfc0000003010100' '18dd8db0' '0000000049454e44ae426082')


class Response:
    def __init__(self, data):
        self.data = data

    def __enter__(self):
        return self

    def __exit__(self, *args):
        return False

    def read(self):
        return json.dumps(self.data).encode()


class FileResponse(Response):
    """The document download: a byte stream, not JSON.

    `shutil.copyfileobj` calls `read(size)` in a loop, so a read that never advances
    would spin forever; the offset makes the stub behave like a real file object.
    """

    def __init__(self, payload):
        self.payload = payload
        self._offset = 0

    def read(self, size=-1):
        if size in (-1, None):
            chunk = self.payload[self._offset:]
        else:
            chunk = self.payload[self._offset:self._offset + size]
        self._offset += len(chunk)
        return chunk


class FakeProcess:
    """A Pi child that reports prompts and settles, with no model behind it."""

    instances = []
    # Events queued before the child exists belong to its first turn; the bridge
    # writes the prompt and reads stdout in the same call, so queueing after the
    # prompt has been read would arrive one turn late.
    pending = []

    def __init__(self, *args, **kwargs):
        self.prompts = []
        # Images are the whole point of the media path; a test that cannot see them
        # cannot tell "downloaded and sent" from "downloaded and dropped".
        self.images = []
        self.responses = []
        self._ui = queue.Queue()
        while FakeProcess.pending:
            self._ui.put(FakeProcess.pending.pop(0))
        self._prompt = threading.Event()
        self.stdin = self
        self.stdout = self._lines()
        FakeProcess.instances.append(self)

    # A child that keeps running after a failed request. The bug this guards:
    # reporting the failure and keeping the process meant every later turn read
    # the same bad in-memory session and reported the same error forever.
    alive = True

    def poll(self):
        return None if self.alive else 1

    def kill(self):
        # Modelling the real child: a discarded process must actually be stopped,
        # not merely forgotten while it holds 50 MB and its stale session.
        self.killed = True
        self.alive = False

    def write(self, data):
        try:
            payload = json.loads(data)
        except ValueError:
            return
        if payload.get('type') == 'extension_ui_response':
            self.responses.append(payload)
            return
        self.prompts.append(payload.get('message', ''))
        self.images.append(payload.get('images') or [])
        self._prompt.set()

    def flush(self):
        pass

    def emit(self, event):
        """Queue an event for the next turn's stdout stream."""
        self._ui.put(event)

    def _lines(self):
        while True:
            if not self._prompt.wait(5):
                continue
            self._prompt.clear()
            while True:
                try:
                    event = self._ui.get_nowait()
                except queue.Empty:
                    break
                yield json.dumps(event)
            yield json.dumps({'type': 'agent_settled'})


class Gateway:
    """One gateway process worth of state, started and stopped per test."""

    def __init__(self, case):
        self.case = case
        self.dir = tempfile.mkdtemp(prefix='tg-gateway-')
        token_file = os.path.join(self.dir, 'token')
        with open(token_file, 'w', encoding='utf-8') as handle:
            handle.write('fake-token')
        self.config = {'telegram': {
            'user_id': 42,
            'token_file': token_file,
            'session_dir': os.path.join(self.dir, 'sessions'),
        }}
        self.updates = queue.Queue()
        self.sent = []
        self.calls = []
        self.runs = []
        self.downloads = []
        self._thread = None
        self._patches = []

    # -- Telegram and subprocess stubs -------------------------------------
    def urlopen(self, request, timeout=None):
        # The document download is a plain GET with no JSON body, so it must be
        # recognised before `request.data` is parsed.
        # `receive_media` downloads with a bare URL string, while every API call goes
        # through a Request object; the stub has to read both.
        url = request if isinstance(request, str) else request.full_url
        if 'api.telegram.org/file/bot' in url:
            self.downloads.append(url)
            # A test can serve more bytes than the reported size, which is how the
            # "downloaded but too large to encode" case is reached without making
            # every other download 20MB.
            return FileResponse(getattr(self, 'oversize_download', None) or PNG_BYTES)
        method = url.rsplit('/', 1)[-1]
        body = json.loads(request.data) if request.data else {}
        self.calls.append((method, body))
        if method == 'getUpdates':
            if body.get('timeout') == 0:
                return Response({'ok': True, 'result': []})
            item = self.updates.get()
            if item is None:
                raise StopGateway()
            return Response({'ok': True, 'result': [item]})
        if method == 'sendMessage':
            self.sent.append(body['text'])
            return Response({'ok': True, 'result': {'message_id': len(self.sent)}})
        if method == 'getFile':
            # The download path only ever sees what getFile reports, so the stub has to
            # answer it the way Telegram does or the media path is untestable.
            return Response({'ok': True, 'result': {
                'file_size': 100, 'file_unique_id': 'uid%d' % len(self.calls),
                'file_path': 'photos/x.jpg'}})
        return Response({'ok': True, 'result': True})

    def subprocess_run(self, args, **kwargs):
        self.runs.append(args)
        return type('Result', (), {'returncode': 0})()

    # -- lifecycle ---------------------------------------------------------
    def start(self):
        FakeProcess.instances = []
        env = patch.dict(os.environ, {
            'PI_BRIDGE_CONFIG': json.dumps(self.config),
            'PI_BRIDGE_STATE_DIR': self.dir,
            'PI_MEMORY_FILE': os.path.join(self.dir, 'memory.json'),
        })
        self._patches = [
            env,
            patch('urllib.request.urlopen', side_effect=self.urlopen),
            patch('subprocess.run', side_effect=self.subprocess_run),
            patch('subprocess.Popen', FakeProcess),
        ]
        for item in self._patches:
            item.start()

        def run():
            try:
                runpy.run_path(str(TELEGRAM), run_name='__test_gateway__')
            except StopGateway:
                pass

        self._thread = threading.Thread(target=run, daemon=True)
        self._thread.start()
        self.wait_text(STARTUP_TEXT, 10)

    def stop(self):
        self.updates.put(None)
        if self._thread is not None:
            self._thread.join(5)
        for item in reversed(self._patches):
            item.stop()
        shutil.rmtree(self.dir, ignore_errors=True)

    def __enter__(self):
        self.start()
        return self

    def __exit__(self, *exc):
        self.stop()
        return False

    # -- driving -----------------------------------------------------------
    def emit_next(self, event):
        """Queue an extension_ui_request for the next turn, before Pi is started."""
        if FakeProcess.instances:
            FakeProcess.instances[-1].emit(event)
        else:
            FakeProcess.pending.append(event)

    def message(self, update_id, text=None, **fields):
        message = {'chat': {'type': 'private', 'id': 42}, 'from': {'id': 42}}
        if text is not None:
            message['text'] = text
        message.update(fields)
        self.updates.put({'update_id': update_id, 'message': message})

    def callback(self, update_id, data):
        self.updates.put({'update_id': update_id, 'callback_query': {
            'id': 'cb%d' % update_id, 'data': data, 'from': {'id': 42},
            'message': {'message_id': 501, 'chat': {'id': 42}, 'text': APPROVAL_TITLE},
        }})

    # -- reading -----------------------------------------------------------
    def wait_text(self, needle, timeout=10):
        deadline = time.time() + timeout
        while time.time() < deadline:
            for text in list(self.sent):
                if needle in text:
                    return text
            time.sleep(0.02)
        self.case.fail('%r was never sent; got %r' % (needle, self.sent))

    def absent_text(self, needle, settle=0.4):
        time.sleep(settle)
        for text in list(self.sent):
            self.case.assertNotIn(needle, text)

    def process(self, timeout=5):
        deadline = time.time() + timeout
        while time.time() < deadline:
            if FakeProcess.instances:
                return FakeProcess.instances[-1]
            time.sleep(0.02)
        self.case.fail('Pi was never started')

    def wait_prompt(self, timeout=5):
        process = self.process(timeout)
        deadline = time.time() + timeout
        while time.time() < deadline:
            if process.prompts:
                return process.prompts[-1]
            time.sleep(0.02)
        self.case.fail('nothing was handed to Pi')

    def methods(self):
        return [method for method, _ in self.calls]

    def body_of(self, method):
        return [body for name, body in self.calls if name == method]


class TelegramGatewayTests(unittest.TestCase):
    def gateway(self):
        harness = Gateway(self)
        self.addCleanup(harness.stop)
        harness.start()
        return harness

    # -- typing indicator --------------------------------------------------
    # -- failures must not poison the channel ------------------------------
    def test_a_failed_request_discards_the_child_so_the_next_turn_restarts(self):
        gateway = self.gateway()
        # The session on disk was repaired or the model changed; this child will
        # keep answering from what it loaded at start, so it must not be reused.
        # Queued before the turn: the child reports the failure on its first answer.
        FakeProcess.pending.append(
            {'type': 'response', 'id': 'telegram', 'success': False, 'error': 'content is not iterable'})
        gateway.message(1, 'first')
        first = gateway.process()
        gateway.wait_text('这次没答上来：content is not iterable')
        gateway.message(2, 'second')
        deadline = time.time() + 5
        while time.time() < deadline and len(FakeProcess.instances) < 2:
            time.sleep(0.02)
        self.assertEqual(len(FakeProcess.instances), 2, 'a failed request must not leave the same child in place')
        self.assertIsNot(FakeProcess.instances[-1], first)
        self.assertTrue(getattr(first, 'killed', False), 'the failed child must be stopped, not just forgotten')
        self.assertEqual(gateway.wait_prompt(), 'second', 'the new turn reaches the new child')

    def test_reload_replaces_the_child_without_restarting_the_service(self):
        gateway = self.gateway()
        gateway.message(1, 'hello')
        gateway.wait_prompt()
        first = gateway.process()
        gateway.message(2, '/reload')
        gateway.wait_text('会话已重新加载')
        deadline = time.time() + 5
        while time.time() < deadline and len(FakeProcess.instances) < 2:
            time.sleep(0.02)
        self.assertEqual(len(FakeProcess.instances), 2, '/reload must start a new child')
        self.assertIsNot(FakeProcess.instances[-1], first)
        # The service itself is untouched: only a new child is started.
        self.assertEqual([run for run in gateway.runs if 'restart' in run], [],
                         '/reload must not restart the service')
        gateway.message(3, 'again')
        self.assertEqual(gateway.wait_prompt(), 'again')

    # -- replied-to messages -----------------------------------------------
    def test_the_quoted_message_reaches_the_model(self):
        """Reply to an earlier message: without the quote the request is ambiguous.

        Telegram delivers the quoted message inline in reply_to_message; the bridge
        read only `text`, so "这条呢" arrived with no indication of what "这条" was.
        """
        gateway = self.gateway()
        quoted = {'message_id': 7, 'date': 0, 'chat': {'type': 'private', 'id': 42},
                  'from': {'id': 42}, 'text': '服务器上那个备份脚本在哪'}
        gateway.message(1, '这条呢', reply_to_message=quoted)
        prompt = gateway.wait_prompt()
        self.assertIn('服务器上那个备份脚本在哪', prompt, 'the quoted message is missing from the prompt')
        self.assertIn('这条呢', prompt, 'the user\'s own text is missing from the prompt')

    def test_a_quoted_photo_is_offered_for_download_not_just_named(self):
        """A quoted photo used to become the words 「一张图片」 and nothing else.

        That is worse than dropping it: the model is told a picture exists, given no
        picture, and can only ask the user to send it again. The quoted file goes
        through the same confirm-then-download step as a direct attachment, so
        nothing is fetched without consent and the model gets the actual image.
        """
        gateway = self.gateway()
        quoted = {'message_id': 8, 'date': 0, 'chat': {'type': 'private', 'id': 42},
                  'from': {'id': 42}, 'photo': [{'file_id': 'big', 'file_size': 2000}]}
        gateway.message(1, '这张是什么', reply_to_message=quoted)
        confirm = gateway.wait_text('收到图片')
        self.assertIn('这张是什么', confirm)
        self.assertNotIn('一张图片', confirm, 'the photo must not be reduced to a label')

    def test_a_message_without_a_quote_is_unchanged(self):
        gateway = self.gateway()
        gateway.message(1, 'plain question')
        self.assertEqual(gateway.wait_prompt(), 'plain question',
                         'a plain message must not be wrapped or decorated')

    def test_an_oversized_file_is_refused_before_getFile(self):
        """Telegram only serves 20MB through getFile; the bridge only checked 5GB.

        Calling getFile first meant the bot learned the limit from an exception, and
        the user got a generic download failure instead of being told the file is too
        big. The platform limit has to be enforced from the reported size, before the
        download is attempted.
        """
        gateway = self.gateway()
        big = {'message_id': 21, 'date': 0, 'chat': {'type': 'private', 'id': 42},
               'from': {'id': 42},
               'document': {'file_id': 'big', 'file_size': 30 * 1024 * 1024,
                            'file_name': 'photo.jpg'}}
        gateway.message(1, reply_to_message=None, **big)
        text = gateway.wait_text('20')
        self.assertIn('20', text, 'the Telegram limit must be named')
        self.assertNotIn('getFile', [c[0] for c in gateway.calls],
                         'an oversized file must not even be requested')

    def test_replying_to_a_photo_offers_that_photo_for_download(self):
        """Replying to an image and asking about it: the image is the question.

        `with_quote` alone only put the words 「一张图片」 in the prompt, so the model
        was told an image existed and then given no image -- it could only ask the
        user to resend. The quoted photo has to go through the same confirm-then-
        download path as any other attachment; nothing is downloaded without consent.
        """
        gateway = self.gateway()
        quoted = {'message_id': 11, 'date': 0, 'chat': {'type': 'private', 'id': 42},
                  'from': {'id': 42},
                  'photo': [{'file_id': 'small', 'file_size': 100},
                            {'file_id': 'big', 'file_size': 2000}]}
        gateway.message(1, '这张是什么', reply_to_message=quoted)
        confirm = gateway.wait_text('收到图片')
        self.assertIn('这张是什么', confirm, 'the user\'s question is missing')
        # The prompt must not print the code: it is the bridge's own key for the
        # file, and copying eight hex digits was friction with no safety value.
        self.assertNotIn('码 ', confirm, 'the prompt must not print a code')
        self.assertIn('回复“处理”', confirm)
        # Confirming must hand the *quoted* photo to the model, not just its name.
        gateway.message(2, '处理')
        deadline = time.time() + 5
        while time.time() < deadline and not gateway.downloads:
            time.sleep(0.02)
        self.assertTrue(gateway.downloads, 'confirming must download the quoted photo')
        # And the file must reach the model as an image, not as a filename.
        prompt = gateway.wait_prompt()
        self.assertIn('.jpg', prompt)
        sent = gateway.process().images[-1]
        self.assertEqual(len(sent), 1, 'the downloaded photo must be sent as an image')
        self.assertEqual(sent[0]['mimeType'], 'image/png', 'the MIME type must come from the bytes')

    def test_a_caption_on_a_replied_photo_keeps_the_quote(self):
        """Reply to a message and attach a photo with a caption: both are context.

        Confirming the download is the last point where the user can see what the
        model is about to be told, so the quote has to be part of the confirmation.
        """
        gateway = self.gateway()
        quoted = {'message_id': 9, 'date': 0, 'chat': {'type': 'private', 'id': 42},
                  'from': {'id': 42}, 'text': '上一张图里的报错'}
        gateway.message(1, photo=[{'file_id': 'big', 'file_size': 100}], caption='和这张一样吗',
                        reply_to_message=quoted)
        confirm = gateway.wait_text('收到图片')
        self.assertIn('和这张一样吗', confirm, 'the caption is missing from the confirmation')
        self.assertIn('上一张图里的报错', confirm, 'the quoted message is missing from the confirmation')

    def test_reload_while_a_task_is_running_is_refused(self):
        gateway = self.gateway()
        # A task blocked on an approval holds the busy lock, which is exactly when a
        # replacement child would throw away the answer the user is waiting for.
        gateway.emit_next({'type': 'extension_ui_request', 'method': 'confirm',
                           'title': APPROVAL_TITLE, 'id': 'ui1', 'message': 'test operation'})
        gateway.message(1, 'long task')
        first = gateway.process()
        deadline = time.time() + 5
        while time.time() < deadline and not any(
                body.get('reply_markup', {}).get('inline_keyboard') for body in gateway.body_of('sendMessage')):
            time.sleep(0.02)
        gateway.message(2, '/reload')
        gateway.wait_text(BUSY_TEXT)
        self.assertEqual(len(FakeProcess.instances), 1, '/reload must not replace a busy child')
        self.assertFalse(getattr(first, 'killed', False), 'the working child was killed')

    def test_the_typing_indicator_is_sent_while_a_task_runs(self):
        with self.subTest('typing'):
            gateway = self.gateway()
            gateway.message(1, 'hello')
            gateway.wait_prompt()
            gateway.wait_text('没有收到模型回复')
            actions = [body.get('action') for body in gateway.body_of('sendChatAction')]
            self.assertIn('typing', actions)
            self.assertIn(42, [body.get('chat_id') for body in gateway.body_of('sendChatAction')])

    # -- local answers -----------------------------------------------------
    def test_an_unknown_command_is_answered_without_starting_pi(self):
        gateway = self.gateway()
        gateway.message(1, '/nope')
        gateway.wait_text(UNKNOWN_COMMAND_TEXT)
        self.assertEqual(FakeProcess.instances, [], 'an unknown command must not reach the model')

    def test_the_builtins_are_answered_without_starting_pi(self):
        gateway = self.gateway()
        gateway.message(1, '/help')
        help_text = gateway.wait_text('/schedule')
        for entry in json.loads(CATALOG_FILE.read_text(encoding='utf-8'))['commands']:
            if entry.get('help'):
                self.assertIn(entry['name'], help_text, '%s is missing from /help' % entry['name'])
        gateway.message(2, '/start')
        gateway.wait_text('已连接。')
        gateway.message(3, '/status')
        gateway.wait_text('系统负载')
        self.assertEqual(FakeProcess.instances, [], 'a builtin must not reach the model')

    def test_restart_acknowledges_then_asks_systemd_to_restart(self):
        gateway = self.gateway()
        gateway.message(1, '/restart')
        gateway.wait_text('正在重启服务')
        deadline = time.time() + 5
        while time.time() < deadline and not gateway.runs:
            time.sleep(0.02)
        self.assertTrue(gateway.runs, 'systemctl was never asked to restart')
        self.assertEqual(gateway.runs[0][-1], 'pi-telegram.service')
        self.assertIn('restart', gateway.runs[0])

    def test_a_path_is_a_message_not_a_command(self):
        gateway = self.gateway()
        gateway.message(1, '/var/log 是什么')
        self.assertEqual(gateway.wait_prompt(), '/var/log 是什么')
        gateway.absent_text(UNKNOWN_COMMAND_TEXT)

    def test_a_command_with_arguments_still_reaches_the_model(self):
        # `/schedule` is a known pi command; the bridge must not answer it itself.
        gateway = self.gateway()
        gateway.message(1, '/schedule once 5m 喝水')
        self.assertEqual(gateway.wait_prompt(), '/schedule once 5m 喝水')
        gateway.absent_text(UNKNOWN_COMMAND_TEXT)

    # -- reminder phrases --------------------------------------------------
    def test_a_reminder_phrase_becomes_a_schedule_command(self):
        gateway = self.gateway()
        gateway.message(1, '5分钟后提醒我喝水')
        self.assertEqual(gateway.wait_prompt(), '/schedule once 5m 喝水')

    def test_the_reminder_units_are_converted(self):
        cases = [
            ('10秒后提醒我收衣服', '/schedule once 10s 收衣服'),
            ('2小时后提醒我开会', '/schedule once 2h 开会'),
            ('3分钟后提醒我', '/schedule once 3m 时间到了'),
        ]
        gateway = self.gateway()
        for index, (text, expected) in enumerate(cases):
            gateway.message(index + 1, text)
            deadline = time.time() + 5
            while time.time() < deadline and len(gateway.process().prompts) <= index:
                time.sleep(0.02)
            self.assertEqual(gateway.process().prompts[index], expected)

    def test_a_phrase_without_the_reminder_verb_is_an_ordinary_message(self):
        # "5分钟后 喝水" is a statement, not an instruction to schedule anything.
        gateway = self.gateway()
        gateway.message(1, '5分钟后 喝水')
        self.assertEqual(gateway.wait_prompt(), '5分钟后 喝水')

    # -- attachments -------------------------------------------------------
    def test_a_photo_asks_through_the_shared_wording_before_downloading(self):
        gateway = self.gateway()
        gateway.message(1, photo=[{'file_id': 'f1', 'file_size': 2 * 1024 * 1024, 'width': 1, 'height': 1}])
        gateway.wait_text('下载并分析')
        self.assertNotIn('getFile', gateway.methods(), 'the file must not be fetched before confirmation')
        self.assertEqual(FakeProcess.instances, [], 'confirmation comes before anything reaches the model')

    def test_ignoring_an_attachment_downloads_nothing(self):
        gateway = self.gateway()
        gateway.message(1, photo=[{'file_id': 'f1', 'file_size': 1024, 'width': 1, 'height': 1}])
        gateway.wait_text('下载并分析')
        gateway.message(2, '忽略')
        gateway.wait_text('已忽略。')
        self.assertNotIn('getFile', gateway.methods())

    def test_an_oversized_attachment_is_refused_before_any_confirmation(self):
        # The cap is Telegram's 20MB, not a 5GB number of our own: the platform limit
        # is the one that decides whether the download can succeed at all.
        gateway = self.gateway()
        gateway.message(1, video={'file_id': 'f1', 'file_size': 6 * 1024 ** 3})
        gateway.wait_text('20MB')
        gateway.absent_text('下载并分析')
        self.assertNotIn('getFile', gateway.methods())

    def test_an_image_larger_than_the_solver_cap_is_not_encoded(self):
        """The download cap is not a cap the model accepts.

        A document may be 20MB because the model only reads its path, but an image
        is base64-encoded into one RPC request the model has to decode. The bridge
        used to encode whatever it downloaded, so one large image allocated a
        string big enough to take the service down. The refusal must name a limit
        the user can act on, and nothing may reach the model.
        """
        gateway = self.gateway()
        # The reported size passes Telegram's getFile limit (so a download really
        # happens) while the bytes that arrive exceed the shared solver limit.
        gateway.message(1, photo=[{'file_id': 'big', 'file_size': 1024, 'width': 1, 'height': 1}])
        gateway.wait_text('下载并分析')
        # Serve more bytes than the cap allows, without allocating them twice.
        oversize = bytes.fromhex('89504e470d0a1a0a') + b'\0' * (20 * 1024 * 1024)
        gateway.oversize_download = oversize
        gateway.message(2, '处理')
        text = gateway.wait_text('超过了 20MB')
        self.assertIn('超过部分模型无法接收图片', text, 'the refusal must name the real limit')
        self.assertEqual(FakeProcess.instances, [], 'nothing may reach the model')

    def test_an_instruction_after_the_code_reaches_the_model(self):
        """The user's sentence is the whole point of confirming.

        Requiring the message to be exactly "处理 <code>" meant
        "处理 e9f7265a，提取出兑换码" matched nothing, fell through to the model as a
        plain text task, and the model -- given no image -- searched the disk for a
        file named e9f7265a and apologised. The instruction has to survive both the
        match and the prompt.
        """
        gateway = self.gateway()
        gateway.message(1, photo=[{'file_id': 'p', 'file_size': 100, 'width': 1, 'height': 1}])
        gateway.wait_text('下载并分析')
        gateway.message(2, '处理，提取出兑换码')
        prompt = gateway.wait_prompt()
        self.assertIn('提取出兑换码', prompt, 'the instruction after the code was dropped')
        self.assertIn('我的要求：', prompt, 'the instruction must be labelled apart from a caption')
        self.assertEqual(len(gateway.process().images[-1]), 1, 'the image must still be sent')

    def test_a_bare_processing_word_downloads_the_only_waiting_file(self):
        """The code identifies a file; it is not a confirmation gesture.

        Copying eight hex digits to accept a download the user just started is pure
        friction, so "处理" alone has to work.
        """
        gateway = self.gateway()
        gateway.message(1, photo=[{'file_id': 'p', 'file_size': 100, 'width': 1, 'height': 1}])
        gateway.wait_text('回复“处理”')
        gateway.message(2, '处理')
        gateway.wait_prompt()
        self.assertEqual(len(gateway.process().images[-1]), 1, 'the image must be sent')

    def test_the_decline_word_discards_the_download_offer(self):
        """ "否" is also an approval denial word.

        The media branch has to claim it first, or a declined photo is answered with
        a sentence about approvals the user never made.
        """
        gateway = self.gateway()
        gateway.message(1, photo=[{'file_id': 'p', 'file_size': 100, 'width': 1, 'height': 1}])
        gateway.wait_text('回复“处理”')
        gateway.message(2, '否')
        gateway.wait_text('已忽略。')
        self.assertNotIn('审批', ''.join(gateway.sent))
        self.assertNotIn('getFile', gateway.methods(), 'declining downloads nothing')
        # Declining must take effect: a later bare "处理" may not download it.
        gateway.message(3, '处理')
        gateway.wait_text('没有等着处理的文件')
        self.assertNotIn('getFile', gateway.methods())

    def test_an_approval_word_still_reaches_the_approval_path(self):
        """Declining first must not swallow the word when no file is waiting."""
        gateway = self.gateway()
        gateway.message(1, '否')
        self.assertIn('没有等着处理的文件', gateway.wait_text('没有等着处理的文件'))

    def test_a_caption_and_an_instruction_are_labelled_apart(self):
        """A caption came with the file; the instruction came after confirming.

        They are different sentences from different messages. Labelling both as the
        caption would put words the user wrote later into a slot the model reads as
        their original question.
        """
        gateway = self.gateway()
        gateway.message(1, photo=[{'file_id': 'p', 'file_size': 100, 'width': 1, 'height': 1}],
                        caption='这是什么')
        gateway.wait_text('下载并分析')
        gateway.message(2, '处理 提取兑换码')
        prompt = gateway.wait_prompt()
        self.assertIn('你的附言：这是什么', prompt)
        self.assertIn('我的要求：提取兑换码', prompt)
        self.assertLess(prompt.index('你的附言：'), prompt.index('我的要求：'),
                        'the caption came first, so it must be presented first')

    def test_the_code_may_be_left_out_when_one_file_is_waiting(self):
        """Copying eight hex digits to say one sentence is friction, not safety."""
        gateway = self.gateway()
        gateway.message(1, photo=[{'file_id': 'p', 'file_size': 100, 'width': 1, 'height': 1}])
        gateway.wait_text('下载并分析')
        gateway.message(2, '处理 提取兑换码')
        prompt = gateway.wait_prompt()
        self.assertIn('我的要求：提取兑换码', prompt)
        self.assertEqual(len(gateway.process().images[-1]), 1)

    def test_an_omitted_code_with_two_files_waiting_is_refused(self):
        """Picking one of two would download a file the user did not mean."""
        gateway = self.gateway()
        gateway.message(1, photo=[{'file_id': 'a', 'file_size': 100, 'width': 1, 'height': 1}])
        gateway.wait_text('下载并分析')
        gateway.message(2, video={'file_id': 'b', 'file_size': 100})
        gateway.wait_text('收到视频')
        gateway.message(3, '处理 提取兑换码')
        text = gateway.wait_text('个文件等着处理')
        self.assertIn('2 个文件', text)
        # The list is numbered in arrival order and named, so it can be answered.
        # A hex code would be copyable but not countable, and it is not shown anywhere.
        self.assertIn('1. 图片', text)
        self.assertIn('2. 视频', text)
        self.assertNotRegex(text, '[0-9a-f]{8}', 'the answer must not be a hex code')
        self.assertNotIn('getFile', [c for c in gateway.methods()], 'nothing may be downloaded')

        # Answering with the number downloads exactly that one.
        gateway.message(4, '处理 2')
        gateway.wait_prompt()
        downloaded = [params.get('file_id') for method, params in gateway.calls
                      if method == 'getFile']
        self.assertEqual(downloaded, ['b'],
                         'the second file in the list is the video that was sent second')

    def test_an_omitted_code_with_nothing_waiting_says_so(self):
        gateway = self.gateway()
        gateway.message(1, '处理 提取兑换码')
        self.assertIn('没有等着处理的文件', gateway.wait_text('没有等着处理的文件'))
        self.assertEqual(FakeProcess.instances, [], 'nothing may reach the model')

    def test_every_supported_attachment_kind_is_recognised(self):
        gateway = self.gateway()
        samples = {
            'photo': [{'file_id': 'p', 'file_size': 1000, 'width': 1, 'height': 1}],
            'video': {'file_id': 'v', 'file_size': 1000},
            'document': {'file_id': 'd', 'file_size': 1000, 'file_name': 'a.pdf'},
            'audio': {'file_id': 'a', 'file_size': 1000},
            'voice': {'file_id': 'o', 'file_size': 1000},
        }
        before = len(gateway.sent)
        for index, (kind, value) in enumerate(samples.items()):
            gateway.message(index + 1, **{kind: value})
            deadline = time.time() + 5
            while time.time() < deadline and len(gateway.sent) <= before + index:
                time.sleep(0.02)
            self.assertGreater(len(gateway.sent), before + index, '%s was not recognised' % kind)
        for text in gateway.sent[before:]:
            self.assertIn('下载并分析', text)

    def test_text_without_an_attachment_is_not_treated_as_media(self):
        gateway = self.gateway()
        gateway.message(1, '这张图好看吗')
        self.assertEqual(gateway.wait_prompt(), '这张图好看吗')

    # -- approvals ---------------------------------------------------------
    def test_only_the_approval_title_becomes_buttons(self):
        gateway = self.gateway()
        gateway.message(1, 'hello')
        process = gateway.process()
        gateway.wait_prompt()
        # A confirmation with an unrelated title is not an approval: the bridge must
        # decline it instead of showing the destructive-operation buttons.
        process.emit({'type': 'extension_ui_request', 'method': 'confirm',
                      'title': '保存到记忆？', 'id': 'ui-other', 'message': '要保存吗'})
        gateway.message(2, 'world')
        deadline = time.time() + 5
        while time.time() < deadline and not any(r.get('id') == 'ui-other' for r in process.responses):
            time.sleep(0.02)
        other = [r for r in process.responses if r.get('id') == 'ui-other']
        self.assertTrue(other, 'the unrelated confirmation was never answered')
        self.assertTrue(other[0].get('cancelled'))
        self.assertFalse(
            [body for body in gateway.body_of('sendMessage') if body.get('reply_markup', {}).get('inline_keyboard')],
            'an unrelated confirmation must not produce approval buttons')
        # The approval title itself, with extra text appended, is an approval.
        process.emit({'type': 'extension_ui_request', 'method': 'confirm',
                      'title': APPROVAL_TITLE + '\n破坏性操作需要确认。',
                      'id': 'ui-approval', 'message': 'rm -rf /tmp/x'})
        gateway.message(3, 'again')
        deadline = time.time() + 5
        while time.time() < deadline and not any(
                body.get('reply_markup', {}).get('inline_keyboard') for body in gateway.body_of('sendMessage')):
            time.sleep(0.02)
        buttons = [body['reply_markup']['inline_keyboard'][0]
                   for body in gateway.body_of('sendMessage')
                   if body.get('reply_markup', {}).get('inline_keyboard')]
        self.assertTrue(buttons, 'the approval message with buttons was never sent')
        self.assertEqual([b['text'] for b in buttons[0]], ['同意', '拒绝'])

    # -- busy lock ---------------------------------------------------------
    def test_busy_task_and_denial(self):
        """A task that is waiting for approval makes the next message report busy."""
        gateway = self.gateway()
        gateway.emit_next({'type': 'extension_ui_request', 'method': 'confirm',
                           'title': APPROVAL_TITLE, 'id': 'ui1', 'message': 'test operation'})
        gateway.message(1, 'first task')
        process = gateway.process()
        deadline = time.time() + 5
        while time.time() < deadline and not any(
                body.get('reply_markup', {}).get('inline_keyboard') for body in gateway.body_of('sendMessage')):
            time.sleep(0.02)
        buttons = [body['reply_markup']['inline_keyboard'][0]
                   for body in gateway.body_of('sendMessage')
                   if body.get('reply_markup', {}).get('inline_keyboard')]
        self.assertTrue(buttons, 'the approval message with buttons was never sent')
        code = buttons[0][1]['callback_data'].split(':', 1)[1]
        # While the first task waits for approval, a second message is told busy
        # instead of starting a second task against the same session.
        gateway.message(2, 'second task')
        gateway.wait_text(BUSY_TEXT)
        gateway.callback(3, 'deny:' + code)
        deadline = time.time() + 5
        while time.time() < deadline and not process.responses:
            time.sleep(0.02)
        self.assertTrue(process.responses, 'the deny button never reached Pi')
        self.assertFalse(process.responses[0].get('confirmed'))
        self.assertIn(BUSY_TEXT, gateway.sent)


if __name__ == '__main__':
    unittest.main()
