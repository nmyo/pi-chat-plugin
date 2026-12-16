"""Runs the real gateway against a stubbed Telegram API and a stubbed Pi.

Every assertion here comes from what the bridge did with a message: what it sent
back, what it handed to Pi, what it refused to download. Reading the source for
`send(UNKNOWN_COMMAND_TEXT)` cannot tell a live branch from a dead one, and it silently
survives reordering the branches.

Nothing touches the network or the host state: the config, the token file, the
session directory and the memory file all live in a temporary directory, and both
`urllib.request.urlopen` and `subprocess` are replaced.
"""
import contextlib
import io
import urllib.error
import json
import os
import queue
import re
import runpy
import shutil
import subprocess
import sys
import tempfile
import threading
import time
import unittest
from pathlib import Path
from lib.config import config as bridge_config
from unittest import mock
from unittest.mock import patch

ROOT = Path(__file__).resolve().parent.parent
TELEGRAM = ROOT / 'bridges' / 'telegram.py'
CATALOG_FILE = ROOT / 'commands.json'

STARTUP_TEXT = '机器人服务已启动。'
BUSY_TEXT = '上一个任务还没结束，等它跑完或者先处理审批。'
# Read from the shared file, not retyped: the point of that file is that the wording
# has exactly one home, and a test constant is a second home that silently goes stale.
with open(ROOT / 'shared' / 'approval-protocol.json', encoding='utf-8') as _f:
    APPROVAL = json.load(_f)
APPROVAL_TITLE = APPROVAL['title']
# Taken from the bridge so a wording change is a one-line edit, not a test hunt.
UNKNOWN_COMMAND_TEXT = '没有这个命令，发 /help 看看有哪些。'
with open(ROOT / 'shared' / 'media-prompts.json', encoding='utf-8') as _f:
    MEDIA_PROMPTS = json.load(_f)
UNSUPPORTED_TEXT = MEDIA_PROMPTS['unsupported']
with open(ROOT / 'shared' / 'replies.json', encoding='utf-8') as _f:
    REPLIES = json.load(_f)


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
        # Session switches are commands, not turns: they are answered without ever
        # reaching the model, and a test that cannot see them cannot tell a switch
        # from an ordinary message.
        self.sessions = []
        # Pi owns the model list, so the stub answers the /model questions with one.
        self.commands = []
        self.model = {'provider': 'ccproxy', 'id': 'deepseek/deepseek-v4.1-flash'}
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
        self._ui.put({'type':'__end__'})

    def write(self, data):
        try:
            payload = json.loads(data)
        except ValueError:
            return
        if payload.get('type') == 'extension_ui_response':
            self.responses.append(payload)
            return
        if payload.get('type') in ('get_state', 'get_available_models', 'set_model',
                                   'get_available_thinking_levels',
                                   'set_thinking_level', 'set_session_name'):
            self.commands.append(payload)
            if payload['type'] == 'get_state':
                # /name reads the same state /model does; a stub that answered only the
                # model fields could not show a session name.
                answer = {'model': self.model, 'sessionName': '归档',
                          'thinkingLevel': 'medium',
                          'sessionFile': '/root/.pi/sessions/a.jsonl'}
            elif payload['type'] == 'get_available_models':
                answer = {'models': [{'provider': 'ccproxy', 'id': 'deepseek/deepseek-v4.1-flash'},
                                     {'provider': 'ccproxy', 'id': 'deepseek/deepseek-v4.1-pro'}]}
            elif payload['type'] == 'get_available_thinking_levels':
                answer = {'levels': ['off', 'low', 'medium', 'high']}
            elif payload['type'] == 'set_model':
                self.model = {'provider': payload.get('provider'), 'id': payload.get('modelId')}
                answer = self.model
            else:
                answer = None
            self.emit({'type': 'response', 'id': payload.get('id'),
                       'command': payload['type'], 'success': True, 'data': answer})
            self._prompt.set()
            return
        if payload.get('type') == 'new_session':
            self.sessions.append(payload)
            self.emit({'type': 'response', 'id': payload.get('id'), 'command': 'new_session',
                       'success': True, 'data': {'cancelled': False}})
            self._prompt.set()
            return
        self.prompts.append(payload.get('message', ''))
        self.images.append(payload.get('images') or [])
        self._prompt.set()

    def flush(self):
        pass

    def emit(self, event):
        """Queue an event for the next turn's stdout stream."""
        self._ui.put(event)

    # When set, the child keeps the turn open until the test emits `agent_settled`.
    # Without it every turn ends the moment its events are read, so "the task is still
    # running" -- the state the busy rules exist for -- could only be tested by racing
    # the stub.
    hold = False

    def _lines(self):
        while True:
            if not self._prompt.wait(5):
                continue
            self._prompt.clear()
            while True:
                if FakeProcess.hold:
                    event = self._ui.get()
                else:
                    try:
                        event = self._ui.get_nowait()
                    except queue.Empty:
                        yield json.dumps({'type': 'agent_settled'})
                        break
                # A raw string is a log line the real child can print on stdout; it is
                # passed through unserialised so the bridge's handling of it is real.
                yield event if isinstance(event, str) else json.dumps(event)
                # The child can also die mid-turn: its stream simply ends, which the
                # bridge must report rather than wait on forever.
                if isinstance(event, dict) and event.get('type') == '__end__':
                    return
                if isinstance(event, dict) and event.get('type') == 'agent_settled':
                    break


class Gateway:
    """One gateway process worth of state, started and stopped per test."""

    def __init__(self, case):
        self.case = case
        # Under the home directory, not /tmp: this host's /tmp is a 484MB tmpfs, and
        # the download path refuses to write when fewer than 2GB are free, so every
        # media test would exercise the refusal instead of the download.
        self.dir = tempfile.mkdtemp(prefix='tg-gateway-', dir=str(Path.home()))
        self.credentials = os.path.join(self.dir, 'chat-bridge', 'credentials')
        os.makedirs(self.credentials, mode=0o700)
        os.chmod(os.path.dirname(self.credentials), 0o700)
        token_file = os.path.join(self.credentials, 'token')
        with open(token_file, 'w', encoding='utf-8') as handle:
            handle.write('fake-token')
        os.chmod(token_file, 0o600)
        self.config = {'telegram': {
            'user_id': 42,
            'token_file': token_file,
            'session_dir': os.path.join(self.dir, 'sessions'),
        }}
        self.updates = queue.Queue()
        self.sent = []
        self.fail_send_text = None
        self.calls = []
        self.runs = []
        self.downloads = []
        # Every filesystem the download path asked about. Uploads can sit on their
        # own mount, so which one is asked is the whole of the free-space rule.
        self.disk_usage_calls = []
        # Set to a directory prefix to model a disk with nothing left on it.
        self.scarce_under = None
        # None means "downloads work"; set to an exception to model an expired link.
        self.download_error = None
        self.getfile_size = 100
        self._thread = None
        self._patches = []
        self._workers = []

    # -- Telegram and subprocess stubs -------------------------------------
    def urlopen(self, request, timeout=None):
        # The document download is a plain GET with no JSON body, so it must be
        # recognised before `request.data` is parsed.
        # `receive_media` downloads with a bare URL string, while every API call goes
        # through a Request object; the stub has to read both.
        url = request if isinstance(request, str) else request.full_url
        if 'api.telegram.org/file/bot' in url:
            self.downloads.append(url)
            # The download can fail on its own (an expired file link), and the message
            # the user then gets is the whole of what they see.
            if self.download_error is not None:
                raise self.download_error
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
            if self.fail_send_text and self.fail_send_text in body['text']:
                self.fail_send_text = None
                raise OSError('simulated send failure')
            self.sent.append(body['text'])
            return Response({'ok': True, 'result': {'message_id': len(self.sent)}})
        if method == 'getFile':
            # The download path only ever sees what getFile reports, so the stub has to
            # answer it the way Telegram does or the media path is untestable.
            return Response({'ok': True, 'result': {
                'file_size': self.getfile_size, 'file_unique_id': 'uid%d' % len(self.calls),
                'file_path': 'photos/x.jpg'}})
        return Response({'ok': True, 'result': True})

    def disk_usage(self, path):
        # The real call, so a directory that does not exist raises exactly as it does
        # in the bridge and the walk up to the nearest ancestor stays under test.
        path = str(path)
        self.disk_usage_calls.append(path)
        stat = os.statvfs(path)
        free = 0 if self.scarce_under and path.startswith(self.scarce_under) else stat.f_bavail * stat.f_frsize
        return type('Usage', (), {'free': free, 'total': free, 'used': 0})()

    def subprocess_run(self, args, **kwargs):
        self.runs.append(args)
        return type('Result', (), {'returncode': 0})()

    # -- lifecycle ---------------------------------------------------------
    def start(self):
        FakeProcess.instances = []
        FakeProcess.hold = False
        env = patch.dict(os.environ, {
            'PI_BRIDGE_CONFIG': json.dumps(self.config),
            'PI_BRIDGE_STATE_DIR': self.dir,
            'PI_MEMORY_FILE': os.path.join(self.dir, 'memory.json'),
        })
        self._patches = [
            env,
            patch('urllib.request.urlopen', side_effect=self.urlopen),
            # API calls go out on the bridge's kept-alive connection; downloads
            # above still use a bare urlopen. Both end up in this one stub.
            patch('shared.telegram_api._post', side_effect=self.urlopen),
            patch('shutil.disk_usage', side_effect=self.disk_usage),
            patch('subprocess.run', side_effect=self.subprocess_run),
            patch('subprocess.Popen', FakeProcess),
            patch('lib.credential_path.config.agent_dir', Path(self.dir)),
            # lib.config is a module-level singleton read at import, so without this
            # every later gateway in the same process would write uploads into the
            # first one's directory -- and the disk check would measure that filesystem.
            patch.object(bridge_config, 'uploads_dir', Path(self.dir) / 'uploads'),
        ]
        for item in self._patches:
            item.start()

        def run():
            try:
                # __main__, not a private name: the module starts its poller only under
                # the entry-point guard, and importing it must stay side-effect free.
                runpy.run_path(str(TELEGRAM), run_name='__main__')
            except StopGateway:
                pass

        original_start = threading.Thread.start
        def track_start(thread):
            self._workers.append(thread)
            return original_start(thread)
        self._thread = threading.Thread(target=run, daemon=True)
        self._patches.append(patch.object(threading.Thread, 'start', track_start))
        self._patches[-1].start()
        self._thread.start()
        self.wait_text(STARTUP_TEXT, 10)

    def stop(self):
        self.updates.put(None)
        if self._thread is not None:
            self._thread.join(5)
        FakeProcess.hold = False
        for process in FakeProcess.instances:
            process.alive = False
            process.emit({'type': 'agent_settled'})
        deadline = time.monotonic() + 5
        for worker in self._workers:
            if worker is not threading.current_thread():
                worker.join(max(0, deadline - time.monotonic()))
        alive = [worker.name for worker in self._workers if worker.is_alive()]
        if alive:
            raise AssertionError(f'后台线程未退出，保留网络打桩: {alive}')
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


class UpdatePatch:
    """Replace the update command, not the bridge: npm is the boundary.

    `plan` is replaced with it so a test needs no pi-defaults.json on the host;
    resolving that file is what tests/test_update.py covers.
    """

    def __init__(self, outcome):
        self.update = mock.Mock(return_value=outcome)
        self._stack = contextlib.ExitStack()

    def __enter__(self):
        plan = {'node': '/n', 'cli': '/c/cli.js', 'prefix': '/p', 'npm': '/usr/bin/npm'}
        self._stack.__enter__()
        self._stack.enter_context(patch('shared.update.update', self.update))
        self._stack.enter_context(patch('shared.update.plan', return_value=plan))
        return self

    def __exit__(self, *exc):
        return self._stack.__exit__(*exc)


class TelegramGatewayTests(unittest.TestCase):
    def test_poll_rate_limit_waits_for_server_retry_after(self):
        gateway = Gateway(self)
        original = gateway.urlopen
        waits = []
        failed = threading.Event()

        def urlopen(request, timeout=None):
            if request.full_url.endswith('/getUpdates') and not failed.is_set():
                failed.set()
                body = io.BytesIO(json.dumps({'parameters': {'retry_after': 17}}).encode())
                raise urllib.error.HTTPError(request.full_url, 429, 'limited', {}, body)
            return original(request, timeout=timeout)

        gateway.urlopen = urlopen
        real_sleep = time.sleep
        def sleep(seconds):
            if threading.current_thread() is gateway._thread and seconds == 17:
                waits.append(seconds)
                return
            real_sleep(seconds)
        with patch('time.sleep', side_effect=sleep):
            with gateway:
                deadline = time.monotonic() + 5
                while not waits and time.monotonic() < deadline:
                    real_sleep(0.01)
                self.assertEqual(waits, [17])

    def test_importing_the_bridge_starts_no_poller(self):
        """Importing must stay side-effect free; only running it polls Telegram.

        A probe once imported this module, which started a second long poll: Telegram
        answered 409 to both until the stray process was killed, and the bot was
        silent for about two minutes.
        """
        harness = Gateway(self)
        self.addCleanup(harness.stop)
        env = dict(os.environ, **{
            'PI_BRIDGE_CONFIG': json.dumps(harness.config),
            'PI_BRIDGE_STATE_DIR': harness.dir,
            'PI_AGENT_DIR': harness.dir,
            'PI_MEMORY_FILE': os.path.join(harness.dir, 'memory.json'),
        })
        # Import only. A module that still starts the loop under import never exits,
        # so the subprocess times out and the test fails on the empty result.
        result = subprocess.run(
            [sys.executable, '-c', 'import bridges.telegram'],
            cwd=str(ROOT), env=env, capture_output=True, text=True, timeout=20)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(result.stdout, '', 'the import prints nothing')
        self.assertEqual(harness.calls, [], 'and nothing was asked of Telegram')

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

    def test_an_idle_child_is_stopped_and_the_next_message_starts_a_new_one(self):
        # 子进程只有在有消息要答时才有用：没有消息时它只是 Pi 运行时的内存，
        # 而三个桥接共用一台 967MB 的机器。下一条消息本来就会拉起新的子进程。
        with patch.dict(os.environ, {'PI_CHILD_IDLE_MS': '50'}):
            gateway = self.gateway()
            gateway.message(1, 'hello')
            gateway.wait_prompt()
            first = gateway.process()
            # 没有 hold 时，桩读完队列就自己收尾，这一轮到此结束。
            gateway.wait_text('任务跑完了，但没有输出')
            # 结束空闲子进程的是轮询循环，不是定时线程：一个线程本身就是开销。
            time.sleep(0.15)
            gateway.message(2, 'again')
            deadline = time.time() + 5
            while time.time() < deadline and len(FakeProcess.instances) < 2:
                time.sleep(0.02)
            self.assertEqual(len(FakeProcess.instances), 2, '下一条消息要重新拉起子进程')
            self.assertIsNot(FakeProcess.instances[-1], first)
            self.assertTrue(getattr(first, 'killed', False), '空闲的子进程在下一圈轮询时被结束')
            self.assertEqual(gateway.wait_prompt(), 'again')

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

    def test_new_switches_the_session_without_replacing_the_child(self):
        gateway = self.gateway()
        gateway.message(1, 'hello')
        gateway.wait_prompt()
        first = gateway.process()
        gateway.message(2, '/new')
        gateway.wait_text('已开始新会话。')
        self.assertEqual([s.get('type') for s in first.sessions], ['new_session'],
                         '/new must ask the running child for a new session')
        self.assertEqual([run for run in gateway.runs if 'restart' in run], [],
                         '/new must not restart the service')
        self.assertFalse(getattr(first, 'killed', False), '/new must keep the running child')
        # The conversation is new, the child is not: the next turn reaches it.
        gateway.message(3, 'after')
        deadline = time.time() + 5
        while time.time() < deadline and len(first.prompts) < 2:
            time.sleep(0.02)
        self.assertEqual(first.prompts[-1], 'after', 'the next turn reaches the same child')

    def test_new_while_a_task_is_running_is_refused(self):
        gateway = self.gateway()
        gateway.emit_next({'type': 'extension_ui_request', 'method': 'confirm',
                           'title': APPROVAL_TITLE, 'id': 'ui1', 'message': 'test operation'})
        gateway.message(1, 'long task')
        first = gateway.process()
        deadline = time.time() + 5
        while time.time() < deadline and not any(
                body.get('reply_markup', {}).get('inline_keyboard') for body in gateway.body_of('sendMessage')):
            time.sleep(0.02)
        gateway.message(2, '/new')
        gateway.wait_text(BUSY_TEXT)
        self.assertEqual(first.sessions, [], '/new must not switch the session mid-turn')

    def test_model_without_an_argument_lists_what_pi_reports(self):
        gateway = self.gateway()
        gateway.message(1, '/model')
        gateway.wait_text('可用模型')
        child = gateway.process()
        # Pi owns both answers; a cached list here would go stale the moment a model
        # is added on the Pi side.
        self.assertEqual([c['type'] for c in child.commands], ['get_state', 'get_available_models'])
        self.assertEqual(child.prompts, [], '/model must not reach the model')
        listed = gateway.body_of('sendMessage')[-1]['text']
        self.assertIn('2. ccproxy/deepseek/deepseek-v4.1-pro', listed,
                      'every index the switch accepts is listed')

    def test_model_switches_through_pi(self):
        gateway = self.gateway()
        gateway.message(1, '/model 2')
        gateway.wait_text('已切换到 ccproxy/deepseek/deepseek-v4.1-pro')
        child = gateway.process()
        self.assertEqual(child.model['id'], 'deepseek/deepseek-v4.1-pro', 'the child is what switches')
        self.assertEqual(child.prompts, [], 'a switch is a command, not a turn')

    def test_model_switch_while_a_task_is_running_is_refused(self):
        gateway = self.gateway()
        gateway.emit_next({'type': 'extension_ui_request', 'method': 'confirm',
                           'title': APPROVAL_TITLE, 'id': 'ui1', 'message': 'test operation'})
        gateway.message(1, 'long task')
        child = gateway.process()
        deadline = time.time() + 5
        while time.time() < deadline and not any(
                body.get('reply_markup', {}).get('inline_keyboard') for body in gateway.body_of('sendMessage')):
            time.sleep(0.02)
        gateway.message(2, '/model 2')
        gateway.wait_text(BUSY_TEXT)
        self.assertEqual(child.commands, [], 'a switch mid-turn would re-answer under another model')

    def test_a_builtin_command_is_answered_over_rpc(self):
        gateway = self.gateway()
        gateway.message(1, '/thinking high')
        gateway.wait_text(REPLIES['builtin_thinking_set'].replace('{level}', 'high'))
        child = gateway.process()
        self.assertEqual([c['type'] for c in child.commands],
                         ['get_available_thinking_levels', 'set_thinking_level'])
        self.assertEqual(child.prompts, [], 'a builtin command is not a task')

    def test_name_reads_and_writes_the_child(self):
        gateway = self.gateway()
        gateway.message(1, '/name 归档二')
        gateway.wait_text(REPLIES['builtin_name_set'].replace('{name}', '归档二'))
        child = gateway.process()
        self.assertEqual([c['type'] for c in child.commands], ['set_session_name'])

    def test_a_terminal_only_command_answers_without_touching_the_child(self):
        gateway = self.gateway()
        expected = REPLIES['builtin_terminal_only']
        gateway.message(1, '/quit')
        gateway.wait_text(expected.replace('{command}', '/quit'))
        # Kept out on purpose: compaction spends a model turn, and the session/clone/
        # export answers have no use from a chat window.
        for index, command in enumerate(('/session', '/clone', '/export', '/compact 只看结论'), start=2):
            gateway.message(index, command)
            gateway.wait_text(expected.replace('{command}', command.split()[0]))
        # Not started at all: there is nothing to ask, so nothing is spawned.
        self.assertEqual(FakeProcess.instances, [], 'the host terminal answers this, not a child')

    def test_a_builtin_command_that_needs_the_child_is_refused_mid_turn(self):
        gateway = self.gateway()
        gateway.emit_next({'type': 'extension_ui_request', 'method': 'confirm',
                           'title': APPROVAL_TITLE, 'id': 'ui1', 'message': 'test operation'})
        gateway.message(1, 'long task')
        child = gateway.process()
        deadline = time.time() + 5
        while time.time() < deadline and not any(
                body.get('reply_markup', {}).get('inline_keyboard') for body in gateway.body_of('sendMessage')):
            time.sleep(0.02)
        gateway.message(2, '/thinking high')
        gateway.wait_text(BUSY_TEXT)
        self.assertEqual(child.commands, [],
                         'one command per child: a second answer would read the first one\'s lines')

    def test_help_lists_the_builtins_chat_can_run(self):
        gateway = self.gateway()
        gateway.message(1, '/help')
        text = gateway.wait_text('/thinking')
        self.assertIn('/name', text)
        listed = [line.split()[0] for line in text.splitlines()]
        for name in ('/quit', '/compact', '/session', '/sessions', '/clone', '/export'):
            self.assertNotIn(name, listed, f'{name} only works on the host, so it is not advertised')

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

    def test_confirming_a_download_while_a_task_runs_is_refused(self):
        gateway = self.gateway()
        FakeProcess.hold = True
        gateway.message(1, 'hello')
        gateway.wait_prompt()
        # A photo can still be offered while a task runs: the offer costs nothing.
        gateway.message(2, photo=[{'file_id': 'p1', 'file_size': 100}])
        gateway.wait_text('回复“处理”')
        gateway.message(3, '处理')
        gateway.wait_text(BUSY_TEXT)
        self.assertEqual(len(FakeProcess.instances), 1, 'the running task was not replaced')
        self.assertFalse([m for m in gateway.methods() if m == 'getFile'],
                         'a refused confirmation must not download')
        gateway.process().emit({'type': 'agent_settled'})

    def test_a_selector_that_matches_nothing_waiting_says_so(self):
        gateway = self.gateway()
        gateway.message(1, photo=[{'file_id': 'p1', 'file_size': 100}])
        gateway.wait_text('回复“处理”')
        # One file is waiting but not the one asked for: silently downloading it
        # would hand the model a different file than the user pointed at.
        gateway.message(2, '处理 99')
        gateway.wait_text(REPLIES['stale_media'])
        self.assertFalse([m for m in gateway.methods() if m == 'getFile'])

    def test_a_message_with_nothing_to_work_on_says_so(self):
        gateway = self.gateway()
        gateway.message(1, sticker={'file_id': 's1', 'emoji': 'X'})
        gateway.wait_text(UNSUPPORTED_TEXT)
        time.sleep(0.2)
        self.assertEqual(FakeProcess.instances, [], 'nothing to hand the model: Pi must not start')

    def test_a_prompt_the_channel_cannot_show_is_cancelled_and_reported(self):
        gateway = self.gateway()
        gateway.emit_next({'type': 'extension_ui_request', 'method': 'input',
                           'id': 'ui-input', 'title': 'type something'})
        gateway.message(1, 'do it')
        gateway.wait_text(REPLIES['request_not_shown'])
        process = gateway.process()
        deadline = time.time() + 5
        while time.time() < deadline and not process.responses:
            time.sleep(0.02)
        self.assertTrue(process.responses, 'the cancelled request never reached Pi')
        self.assertTrue(process.responses[0].get('cancelled'),
                        'a prompt this channel cannot show must be cancelled, not left waiting')
        # "A request was skipped" without naming it leaves an operator guessing
        # which extension asked. The method and title reach the log; the prompt body
        # does not, because it can carry file paths and command lines.
        # The cancelled response is the sync point: the log is written before it, so
        # waiting for a second response means the log for this request has landed.
        # (wait_text cannot be used: the first request already produced that sentence.)
        with self.assertLogs(level='WARNING') as logs:
            gateway.emit_next({'type': 'extension_ui_request', 'method': 'select',
                               'id': 'ui-select', 'title': 'Stored Search Results',
                               'options': ['SECRET_OPTION']})
            gateway.message(2, 'again')
            deadline = time.time() + 5
            while time.time() < deadline and len(process.responses) < 2:
                time.sleep(0.02)
            self.assertEqual(len(process.responses), 2, 'the second prompt was never cancelled')
        joined = '\n'.join(logs.output)
        self.assertIn('select', joined, 'a refused request names its method')
        self.assertIn('Stored Search Results', joined, 'a refused request names its title')
        self.assertNotIn('SECRET_OPTION', joined, 'a refused request does not log its body')

    def test_a_one_way_notification_is_not_reported_as_skipped(self):
        gateway = self.gateway()
        # setWidget/setStatus/setTitle/set_editor_text are fire-and-forget in Pi's
        # RPC mode: they ask no question. Treating them as undisplayable prompts told
        # the user "a request was skipped" on every web-search status update, about a
        # request that never needed an answer.
        for method in ('setWidget', 'setStatus', 'setTitle', 'set_editor_text'):
            gateway.emit_next({'type': 'extension_ui_request', 'method': method,
                               'id': 'ui-' + method, 'widgetKey': 'web-activity',
                               'widgetLines': ['searching'], 'title': 'x', 'text': 'y'})
        gateway.message(1, 'do it')
        deadline = time.time() + 3
        while time.time() < deadline and not gateway.sent:
            time.sleep(0.02)
        time.sleep(0.3)
        self.assertNotIn(REPLIES['request_not_shown'], '\n'.join(gateway.sent),
                         'a one-way notification must not be reported as skipped')
        process = gateway.process()
        self.assertFalse([r for r in process.responses if str(r.get('id', '')).startswith('ui-set')],
                         'a one-way notification gets no reply')

    def test_an_approval_too_large_to_show_is_refused_with_the_reason(self):
        gateway = self.gateway()
        # Telegram's cap comes from the shared protocol, not from the bridge.
        too_long = 'x' * (APPROVAL['max_details']['telegram'] + 10)
        gateway.emit_next({'type': 'extension_ui_request', 'method': 'confirm',
                           'title': APPROVAL_TITLE, 'id': 'ui-big', 'message': too_long})
        gateway.message(1, 'do it')
        gateway.wait_text(REPLIES['approval_too_long'])
        process = gateway.process()
        deadline = time.time() + 5
        while time.time() < deadline and not process.responses:
            time.sleep(0.02)
        self.assertFalse(process.responses[0]['confirmed'],
                         'an operation the user cannot read must never be approved')
        self.assertFalse([b for b in gateway.body_of('sendMessage')
                          if b.get('reply_markup')], 'no approval buttons for a request we refused')

    def test_a_callback_for_an_approval_that_is_gone_is_answered(self):
        gateway = self.gateway()
        gateway.callback(1, 'allow:0123456789abcdef0123456789abcdef')
        deadline = time.time() + 5
        while time.time() < deadline and not gateway.body_of('answerCallbackQuery'):
            time.sleep(0.02)
        answers = gateway.body_of('answerCallbackQuery')
        self.assertTrue(answers, 'a stale button must be acknowledged or the client spins')
        self.assertTrue(answers[0]['text'].strip(), 'the acknowledgement must say something')

    def test_timeout_ends_the_wait(self):
        with patch.dict('shared.progress._TIMING', timeout_ms=80):
            gateway = self.gateway()
            FakeProcess.hold = True
            gateway.message(1, 'wait')
            gateway.wait_text('任务超时', timeout=2)
            self.assertTrue(gateway.process().killed)

    def test_model_error_is_not_forwarded_verbatim(self):
        gateway = self.gateway()
        gateway.emit_next({'type': 'message_end', 'message': {
            'role': 'assistant', 'content': [], 'errorMessage': 'provider overloaded'}})
        gateway.message(1, 'hello')
        text = gateway.wait_text(REPLIES['model_no_output'])
        self.assertNotIn('provider overloaded', text)

    def test_a_stray_line_on_the_child_output_does_not_end_the_turn(self):
        gateway = self.gateway()
        # Pi prints log lines on stdout in some configurations; one of them used to
        # end the read loop and the answer never arrived.
        gateway.emit_next('not json at all')
        gateway.emit_next({'type': 'message_end', 'message': {
            'role': 'assistant', 'content': [{'type': 'text', 'text': '答案在这里'}]}})
        gateway.message(1, 'hello')
        gateway.wait_text('答案在这里')

    def test_a_turn_the_extension_already_answered_returns_at_once(self):
        gateway = self.gateway()
        FakeProcess.hold = True
        gateway.emit_next({'type': 'extension_ui_request', 'method': 'notify',
                           'message': '已经用工具办完了'})
        gateway.emit_next({'type': 'response', 'id': 'telegram', 'success': True,
                           'data': {'disposition': 'handled'}})
        gateway.message(1, 'do it')
        # The turn stays open until `agent_settled`, so a reply here can only come
        # from the early return: an extension that already answered must not be
        # waited on for a settle that will never arrive.
        gateway.wait_text('已经用工具办完了')

    def test_a_child_that_dies_mid_turn_is_reported(self):
        gateway = self.gateway()
        FakeProcess.hold = True
        gateway.emit_next({'type': '__end__'})
        gateway.message(1, 'hello')
        gateway.wait_text(REPLIES['backend_down'])
        self.assertTrue(getattr(FakeProcess.instances[-1], 'killed', False),
                        'a dead child must be dropped, not reused')

    def test_a_failed_download_tells_the_user_to_resend(self):
        gateway = self.gateway()
        gateway.download_error = OSError('file link expired')
        gateway.message(1, photo=[{'file_id': 'p1', 'file_size': 100}])
        gateway.wait_text('回复“处理”')
        gateway.message(2, '处理')
        text = gateway.wait_text('下载失败')
        self.assertIn('重发', text, 'a failure without a next step is a dead end')
        time.sleep(0.2)
        self.assertEqual(FakeProcess.instances, [], 'a failed download must not reach the model')

    def test_a_file_bigger_than_the_platform_permits_is_refused_at_download(self):
        gateway = self.gateway()
        # The update carried no usable size, so the early check cannot catch it; the
        # size getFile reports is the last chance to refuse before pulling bytes.
        gateway.getfile_size = 6 * 1024 ** 3
        gateway.message(1, photo=[{'file_id': 'p1', 'file_size': 100}])
        gateway.wait_text('回复“处理”')
        gateway.message(2, '处理')
        text = gateway.wait_text('不允许机器人下载')
        self.assertIn('压缩', text)
        self.assertEqual(gateway.downloads, [], 'nothing may be downloaded past the limit')

    def test_the_free_space_check_looks_at_the_downloads_filesystem(self):
        gateway = self.gateway()
        # Uploads can sit on their own mount, and then the root disk's free space says
        # nothing about whether this download fits. The same rule as the QQ bridge, so
        # a scarce uploads disk must refuse even though / has gigabytes left.
        gateway.scarce_under = gateway.dir
        gateway.message(1, photo=[{'file_id': 'p1', 'file_size': 100}])
        gateway.wait_text('回复“处理”')
        gateway.message(2, '处理')
        gateway.wait_text('磁盘空间不够')
        self.assertEqual(gateway.downloads, [], 'nothing may be downloaded onto a full disk')
        self.assertTrue(gateway.disk_usage_calls, 'the download path must measure the disk it writes to')
        for path in gateway.disk_usage_calls:
            self.assertTrue(path.startswith(gateway.dir),
                            '剩余空间必须查下载落地的那块盘，而不是根分区: %s' % path)

    def test_a_quoted_media_without_words_is_named_not_guessed(self):
        gateway = self.gateway()
        # The quoted photo carries no text of its own. Naming the kind is honest; the
        # alternative is a model that answers as if it had seen the picture.
        # A photo carrying a caption, in reply to another photo: Telegram puts the
        # user's words in `caption`, so the quoted image is context, not a second
        # attachment -- it is named, and the confirmation still shows both.
        gateway.message(1, photo=[{'file_id': 'p1', 'file_size': 100}],
                        caption='这张和刚才那张比一下',
                        reply_to_message={'photo': [{'file_id': 'q1', 'file_size': 5}]})
        confirm = gateway.wait_text('收到图片')
        self.assertIn('一张图片', confirm, 'the quoted media must be named, not guessed at')
        self.assertIn('这张和刚才那张比一下', confirm)

    def test_a_file_past_the_platform_limit_is_refused_before_any_download(self):
        gateway = self.gateway()
        # Telegram will not serve anything this large, so the offer must never be made:
        # a confirmation the download cannot honour is a question with no right answer.
        gateway.message(1, document={'file_id': 'd1', 'file_name': 'huge.zip',
                                     'file_size': 6 * 1024 ** 3})
        text = gateway.wait_text('不允许机器人下载')
        self.assertIn('压缩', text)
        self.assertNotIn('回复“处理”', text, 'no offer may be made for a file we cannot fetch')
        self.assertEqual(gateway.downloads, [])

    def test_a_photo_replying_to_text_carries_the_quote_alone(self):
        gateway = self.gateway()
        quoted = {'message_id': 9, 'date': 0, 'chat': {'type': 'private', 'id': 42},
                  'from': {'id': 42}, 'text': '刚才那段报错'}
        # No caption of its own: the quote is the whole context, and a made-up
        # "[我的消息]" line would tell the model the user wrote something they did not.
        gateway.message(1, photo=[{'file_id': 'p1', 'file_size': 100}], reply_to_message=quoted)
        confirm = gateway.wait_text('收到图片')
        self.assertIn('刚才那段报错', confirm)
        self.assertNotIn('[我的消息]', confirm)

    def test_two_clicks_on_one_approval_approve_once(self):
        gateway = self.gateway()
        gateway.emit_next({'type': 'extension_ui_request', 'method': 'confirm',
                           'title': APPROVAL_TITLE, 'id': 'ui1', 'message': 'rm -rf /tmp/x'})
        gateway.message(1, 'do it')
        deadline = time.time() + 5
        code = None
        while time.time() < deadline and code is None:
            for body in gateway.body_of('sendMessage'):
                buttons = body.get('reply_markup', {}).get('inline_keyboard')
                if buttons:
                    code = buttons[0][0]['callback_data'].split(':', 1)[1]
            time.sleep(0.02)
        self.assertTrue(code, 'the approval was never offered')
        gateway.callback(2, 'approve:' + code)
        gateway.callback(3, 'approve:' + code)
        process = gateway.process()
        deadline = time.time() + 5
        while time.time() < deadline and len(process.responses) < 2:
            time.sleep(0.02)
        # The second click must be answered, and must not reach Pi: two "approved"
        # answers for one question let a single decision fire twice.
        answers = [body['text'] for body in gateway.body_of('answerCallbackQuery')]
        self.assertIn(REPLIES['approval_given'], answers)
        self.assertIn('已经处理过', answers[-1])
        self.assertEqual(len([r for r in process.responses if r.get('confirmed')]), 1,
                         'one approval must reach Pi exactly once')

    def test_managed_credentials_drive_real_gateway_authorization(self):
        gateway = Gateway(self)
        file = os.path.join(gateway.credentials, 'credentials.json')
        with open(file, 'w', encoding='utf-8') as handle:
            json.dump({'token': 'managed-fake', 'userId': 42}, handle)
        os.chmod(file, 0o600)
        gateway.config['telegram'] = {'credentials_file': file, 'session_dir': os.path.join(gateway.dir, 'sessions')}
        gateway.start()
        self.addCleanup(gateway.stop)
        gateway.message(1, '/status')
        gateway.wait_text('CPU')
        self.assertIn(42, [body.get('chat_id') for body in gateway.body_of('sendMessage')])

    def test_the_typing_indicator_is_sent_while_a_task_runs(self):
        with self.subTest('typing'):
            gateway = self.gateway()
            gateway.message(1, 'hello')
            gateway.wait_prompt()
            # A turn that produced no text: the reply is the shared "nothing came
            # back" sentence, not an empty message the API would reject.
            gateway.wait_text(REPLIES['empty_answer'])
            actions = [body.get('action') for body in gateway.body_of('sendChatAction')]
            self.assertIn('typing', actions)
            self.assertIn(42, [body.get('chat_id') for body in gateway.body_of('sendChatAction')])

    # -- progress notices --------------------------------------------------
    # The typing indicator is cleared by the client every few seconds and is unseen
    # by a closed laptop, so it cannot answer "is this still working?". The sentence
    # can, and all three platforms send the same one from shared/.
    def test_a_long_turn_says_it_is_still_running(self):
        with patch.dict(os.environ, {'PI_PROGRESS_MS': '50', 'PI_PROGRESS_REMIND_MS': '250'}):
            gateway = self.gateway()
            FakeProcess.hold = True
            gateway.message(1, 'hello')
            gateway.wait_prompt()
            gateway.wait_text(REPLIES['progress_notice'])
            gateway.wait_text(REPLIES['progress_remind'])
            # The turn still ends with the answer, and the notices are not it.
            gateway.process().emit({'type': 'agent_settled'})
            gateway.wait_text(REPLIES['empty_answer'])

    def test_a_finished_turn_does_not_announce_progress(self):
        with patch.dict(os.environ, {'PI_PROGRESS_MS': '400', 'PI_PROGRESS_REMIND_MS': '800'}):
            gateway = self.gateway()
            gateway.message(1, 'hello')
            gateway.wait_text(REPLIES['empty_answer'])
            gateway.absent_text(REPLIES['progress_notice'], settle=0.9)

    def test_an_approval_prompt_replaces_the_progress_notice(self):
        with patch.dict(os.environ, {'PI_PROGRESS_MS': '150', 'PI_PROGRESS_REMIND_MS': '400'}):
            gateway = self.gateway()
            gateway.emit_next({'type': 'extension_ui_request', 'method': 'confirm',
                               'title': APPROVAL_TITLE, 'id': 'ui1', 'message': 'test operation'})
            gateway.message(1, 'long task')
            gateway.wait_text(APPROVAL['label'])
            # A prompt already asks the user something; "still running" would be a
            # second voice in the same conversation.
            gateway.absent_text(REPLIES['progress_notice'], settle=0.9)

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

    # -- /update -----------------------------------------------------------
    @staticmethod
    def patch_update(outcome):
        return UpdatePatch(outcome)

    def test_child_start_failure_reports_error_and_allows_next_task(self):
        with Gateway(self) as gateway:
            with patch('subprocess.Popen', side_effect=OSError('private details')):
                gateway.message(1, '第一条任务')
                gateway.wait_text(REPLIES['backend_down'], timeout=3)
            gateway.message(2, '下一条任务')
            self.assertEqual(gateway.wait_prompt(timeout=3), '下一条任务')
            self.assertFalse(any('private details' in text for text in gateway.sent))

    def test_whitespace_only_message_gets_a_useful_reply(self):
        with Gateway(self) as gateway:
            gateway.message(1, '  \n  ')
            gateway.wait_text(UNSUPPORTED_TEXT, timeout=2)

    def test_update_notification_failure_does_not_leave_bridge_busy(self):
        with Gateway(self) as gateway:
            gateway.fail_send_text = REPLIES['updating']
            gateway.message(1, '/update keep')
            deadline = time.monotonic() + 3
            while gateway.fail_send_text is not None and time.monotonic() < deadline:
                time.sleep(0.02)
            self.assertIsNone(gateway.fail_send_text, 'update notification was attempted')
            gateway.message(2, '下一条任务')
            self.assertEqual(gateway.wait_prompt(timeout=9), '下一条任务')

    def test_update_runs_pi_update_then_restarts(self):
        """Updating without restarting is a no-op: the executable path is fixed at start."""
        gateway = self.gateway()
        outcome = {'ok': True, 'code': 0, 'killed': False, 'seconds': 14,
                   'summary': 'Updated pi from 1.7.0 to 1.8.0'}
        with self.patch_update(outcome):
            gateway.message(1, '/update')
            gateway.wait_text('正在更新')
            gateway.wait_text('Updated pi from 1.7.0 to 1.8.0')
            deadline = time.time() + 5
            while time.time() < deadline and not gateway.runs:
                time.sleep(0.02)
        self.assertTrue(gateway.runs, 'an update that installed something must restart the service')
        self.assertEqual(gateway.runs[0][-1], 'pi-telegram.service')

    def test_update_keep_restarts_nothing(self):
        """The escape hatch for a turn that must not be dropped."""
        gateway = self.gateway()
        outcome = {'ok': True, 'code': 0, 'killed': False, 'seconds': 9,
                   'summary': 'pi is already up to date'}
        with self.patch_update(outcome):
            gateway.message(1, '/update keep')
            gateway.wait_text('跳过重启')
        self.assertEqual(gateway.runs, [], '/update keep must not restart the service')

    def test_a_failed_update_neither_restarts_nor_claims_success(self):
        """Nothing was installed, so nothing is stale: restarting would only drop a session."""
        gateway = self.gateway()
        outcome = {'ok': False, 'code': 1, 'killed': False, 'seconds': 3,
                   'summary': 'Error: EACCES'}
        with self.patch_update(outcome):
            gateway.message(1, '/update')
            gateway.wait_text('更新失败')
            self.assertIn('EACCES', gateway.wait_text('更新失败'))
        self.assertEqual(gateway.runs, [], 'a failed update must not restart')
        gateway.absent_text('更新完成')

    def test_a_timed_out_update_says_timeout_not_failure(self):
        """A stalled registry and a broken install need different next steps."""
        gateway = self.gateway()
        outcome = {'ok': False, 'code': None, 'killed': True, 'seconds': 1200,
                   'summary': 'still working'}
        with self.patch_update(outcome):
            gateway.message(1, '/update')
            self.assertIn('更新超时', gateway.wait_text('更新超时'))

    def test_update_is_refused_while_a_task_runs(self):
        """Restarting mid-turn would discard the answer the user is waiting for."""
        gateway = self.gateway()
        FakeProcess.hold = True
        gateway.message(1, '长任务')
        gateway.wait_prompt()
        with self.patch_update({'ok': True, 'code': 0, 'killed': False, 'seconds': 1,
                                'summary': 'done'}) as patched:
            gateway.message(2, '/update')
            gateway.wait_text('上一个任务还没结束')
        patched.update.assert_not_called()
        self.assertEqual(gateway.runs, [], 'a refused update must not restart')

    def test_update_never_reaches_the_model(self):
        """A bridge command that also asks Pi would answer twice."""
        gateway = self.gateway()
        with self.patch_update({'ok': True, 'code': 0, 'killed': False, 'seconds': 1,
                                'summary': 'done'}):
            gateway.message(1, '/update keep')
            gateway.wait_text('跳过重启')
        self.assertEqual(FakeProcess.instances, [], '/update is answered by the bridge',
                         )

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
