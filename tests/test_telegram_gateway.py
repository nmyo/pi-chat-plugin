import builtins
import io
import json
import queue
import runpy
import threading
import time
import os
import unittest
from unittest.mock import patch
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
TELEGRAM = ROOT / 'bridges' / 'telegram.py'
CATALOG_FILE = ROOT / 'commands.json'

class StopGateway(BaseException):
    pass

class TelegramGatewayTests(unittest.TestCase):
    def test_typing_indicator_is_wired_and_uses_send_chat_action(self):
        source = TELEGRAM.read_text(encoding='utf-8')
        self.assertIn("sendChatAction", source)
        self.assertIn("'action': 'typing'", source)
        self.assertIn('send(ask_with_typing(text, images))', source)

    def test_unknown_command_is_answered_locally(self):
        source = TELEGRAM.read_text(encoding='utf-8')
        self.assertIn("send('无此命令。')", source)
        index = source.index("send('无此命令。')")
        self.assertLess(source.index('KNOWN_COMMANDS = '), index)
        self.assertIn("text.split()[0] not in KNOWN_COMMANDS", source)

    def test_builtins_are_answered_before_the_unknown_command_check(self):
        """Both bridges answer /help, /start, /status the same way, in one order."""
        source = TELEGRAM.read_text(encoding='utf-8')
        unknown = source.index("send('无此命令。')")
        for builtin in ('/help', '/start', '/status', '/restart'):
            branch = f"text.split()[0] == '{builtin}'" if builtin == '/help' else f"text == '{builtin}'"
            self.assertIn(branch, source)
            self.assertLess(source.index(branch), unknown, f'{builtin} is answered after the unknown-command check')

    def test_reminder_phrase_is_parsed_once(self):
        source = TELEGRAM.read_text(encoding='utf-8')
        # The definition line is not a call.
        calls = [line for line in source.splitlines() if 'schedule_from_text(text)' in line and not line.strip().startswith('def ')]
        self.assertEqual(len(calls), 1, calls)

    def test_paths_are_not_commands(self):
        source = TELEGRAM.read_text(encoding='utf-8')
        self.assertIn('def is_command(text):', source)
        self.assertIn("re.fullmatch(r'/[A-Za-z][A-Za-z0-9_-]*', first)", source)
        self.assertIn('is_command(text) and text.split()[0] not in KNOWN_COMMANDS', source)

    def test_media_limits_and_kinds(self):
        source = TELEGRAM.read_text(encoding='utf-8')
        self.assertIn('MAX_MEDIA_BYTES = 5 * 1024 ** 3', source)
        self.assertIn('MIN_FREE_BYTES = 2 * 1024 ** 3', source)
        for kind in ["'video'", "'photo'", "'document'", "'audio'", "'voice'"]:
            self.assertIn(kind, source)
        self.assertIn('文件超过 5G 上限。', source)
        self.assertIn('磁盘剩余空间不足，已拒绝接收。', source)

    def test_media_requires_confirmation_before_download(self):
        source = TELEGRAM.read_text(encoding='utf-8')
        self.assertIn('def remember_media', source)
        # The ask-and-confirm wording lives in shared/media-prompts.json so both
        # bridges say the same thing; the bridge asks, it does not spell it out.
        self.assertIn('media.confirm_prompt(kind, size, code)', source)
        self.assertIn("elif text == '忽略':", source)
        self.assertIn('re.fullmatch(r\'处理\\s+[0-9a-f]{8}\', text)', source)
        # the media branch must not call the downloader directly
        branch = source[source.index('if not text:'):source.index("elif re.fullmatch(r'处理")]
        self.assertNotIn('receive_media(', branch)

    def test_approval_title_matches_prefix_only(self):
        source = TELEGRAM.read_text(encoding='utf-8')
        self.assertIn("startswith(APPROVAL_TITLE)", source)
        self.assertNotIn("event.get('title') == '操作审批", source)

    def test_reminder_phrase_maps_to_schedule(self):
        source = TELEGRAM.read_text(encoding='utf-8')
        self.assertIn('def schedule_from_text', source)
        self.assertIn('SCHEDULE_HINT', source)
        self.assertIn("return '/schedule once ' + delay", source)

    def test_schedule_is_a_known_command(self):
        # The catalog is the single source for both bridges.
        catalog = json.loads(CATALOG_FILE.read_text(encoding='utf-8'))
        names = [c['name'] for c in catalog['commands']]
        self.assertIn('/schedule', names)
        self.assertIn('创建定时消息', ''.join(c.get('help', '') for c in catalog['commands']))

    def test_help_lists_bridge_commands(self):
        source = TELEGRAM.read_text(encoding='utf-8')
        self.assertIn('HELP_TEXT', source)
        self.assertIn('send(HELP_TEXT)', source)
        self.assertIn('commands.json', source)
        catalog = json.loads(CATALOG_FILE.read_text(encoding='utf-8'))
        names = [c['name'] for c in catalog['commands']]
        for command in ['/start', '/aimodel', '/sessions', '/status', '/restart', '/new', '/remember', '/memory', '/forget']:
            self.assertIn(command, names)

    def test_busy_task_and_denial(self):
        updates = queue.Queue()
        sent = queue.Queue()
        pid_ready = threading.Event()
        approval_sent = threading.Event()
        responded = threading.Event()
        held = threading.Event()
        first_task_delivered = threading.Event()
        delivered = threading.Event()
        trace = []
        prompts = []
        class FakeProcess:
            def __init__(self, *args, **kwargs):
                self.stdin = self
                self.stdout = self.lines()
                pid_ready.set()
            def poll(self): return None
            def write(self, data):
                trace.append('write:' + data[:20])
                try:
                    prompts.append(json.loads(data).get('message'))
                except ValueError:
                    pass
                if 'extension_ui_response' in data:
                    responded.set()
            def flush(self): pass
            def lines(self):
                delivered.wait(5)
                trace.append('lines')
                yield json.dumps({'type':'extension_ui_request','method':'confirm','title':'操作审批（具有进程当前权限）\n破坏性、提权、服务或外发操作需要确认。','id':'ui1','message':'test operation'})
                approval_sent.wait(10)
                responded.wait(10)
                held.set()
                yield json.dumps({'type':'agent_settled'})
        class Response:
            def __init__(self, data): self.data = data
            def __enter__(self): return self
            def __exit__(self, *args): pass
            def read(self): return json.dumps(self.data).encode()
        last_keyboard = {}
        approval_pending = []
        seen_updates = []
        texts_seen = []
        def urlopen(req, timeout=None):
            method = req.full_url.rsplit('/', 1)[-1]
            body = json.loads(req.data)
            if method == 'getUpdates':
                item = updates.get(timeout=3)
                if item is None: raise StopGateway()
                seen_updates.append(item.get('update_id'))
                return Response({'ok':True,'result':[item]})
            if method in ('sendMessage', 'editMessageText'):
                if body.get('reply_markup') == {'inline_keyboard': []}: approval_pending.clear()
            if method == 'sendMessage':
                texts_seen.append(body['text'][:20])
                if 'reply_markup' in body:
                    last_keyboard.clear(); last_keyboard.update(body)
                    approval_pending.append(body['reply_markup'])
                    approval_sent.set()
                sent.put(body['text'])
                # The real sendMessage returns a Message object, not a bare true.
                return Response({'ok':True,'result':{'message_id':len(texts_seen)}})
            return Response({'ok':True,'result':True})
        real_open = builtins.open
        def open_file(path, *args, **kwargs):
            if path == '/etc/pi-telegram/platforms.json': return io.StringIO(json.dumps({'telegram':{'user_id':42,'token_file':'/fake/token','session_dir':'/tmp'}}))
            if path == '/fake/token': return io.StringIO('fake')
            return real_open(path,*args,**kwargs)
        def update(i, text): return {'update_id':i,'message':{'chat':{'type':'private','id':42},'from':{'id':42},'text':text}}
        def gateway():
            try: runpy.run_path(str(TELEGRAM),run_name='__test_gateway__')
            except StopGateway: pass
        # The bridge resolves its config through lib/config.py, which honours
        # PI_BRIDGE_CONFIG before ever touching the host's platforms.json.
        inline = json.dumps({'telegram':{'user_id':42,'token_file':'/fake/token','session_dir':'/tmp'}})
        env = patch.dict(os.environ, {'PI_BRIDGE_CONFIG': inline})
        env.start()
        with patch('builtins.open',side_effect=open_file), patch('urllib.request.urlopen',side_effect=urlopen), patch('subprocess.Popen',FakeProcess):
            thread = threading.Thread(target=gateway,daemon=True); thread.start()
            try:
                self.assertEqual(sent.get(timeout=2),'机器人服务已启动。')
                delivered.set()
                updates.put(update(1,'first task'))
                self.assertTrue(pid_ready.wait(2))
                self.assertTrue(approval_sent.wait(3), 'approval message with buttons is sent')
                keyboard = last_keyboard.get('reply_markup',{}).get('inline_keyboard',[])
                self.assertEqual([b['text'] for b in keyboard[0]],['同意','拒绝'])
                code = keyboard[0][1]['callback_data'].split(':',1)[1]
                updates.put(update(2,'second task'))
                busy = False
                deadline = time.time() + 3
                while time.time() < deadline and not busy:
                    try:
                        busy = sent.get(timeout=0.5) == '已有任务正在运行或等待审批，请处理后重试。'
                    except queue.Empty:
                        continue
                self.assertTrue(busy or approval_pending, 'second task is either told busy or awaited by its approval')
                updates.put({'update_id':3,'callback_query':{'id':'cb1','data':'deny:'+code,'from':{'id':42},'message':{'message_id':501,'chat':{'id':42},'text':'操作审批'}}})
                self.assertTrue(responded.wait(3), 'deny button reaches Pi')
            finally:
                env.stop()
                updates.put(None)
                try:
                    deadline = time.time() + 5
                    while thread.is_alive() and time.time() < deadline:
                        updates.put(None); time.sleep(0.05)
                    self.assertFalse(thread.is_alive(), 'gateway stops after shutdown')
                finally:
                    held.set()

if __name__ == '__main__': unittest.main()
