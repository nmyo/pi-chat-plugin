import builtins
import io
import json
import queue
import runpy
import threading
import time
import unittest
from unittest.mock import patch

class StopGateway(BaseException):
    pass

class TelegramGatewayTests(unittest.TestCase):
    def test_busy_task_and_denial(self):
        updates = queue.Queue()
        sent = queue.Queue()
        last_message = {}
        responded = threading.Event()
        pid_ready = threading.Event()
        class FakeProcess:
            def __init__(self, *args, **kwargs):
                self.stdin = self
                self.stdout = self.lines()
                self.input = []
                self.responded = threading.Event()
                pid_ready.set()
            def poll(self): return None
            def write(self, data):
                self.input.append(data)
                if 'extension_ui_response' in data:
                    self.responded.set(); responded.set()
            def flush(self): pass
            def lines(self):
                yield json.dumps({'type':'extension_ui_request','method':'confirm','title':'操作审批（具有进程当前权限）','id':'ui1','message':'test operation'})
                self.responded.wait(3)
                yield json.dumps({'type':'agent_settled'})
        class Response:
            def __init__(self, data): self.data = data
            def __enter__(self): return self
            def __exit__(self, *args): pass
            def read(self): return json.dumps(self.data).encode()
        def urlopen(req_or_url, timeout=None, *args, **kwargs):
            req = req_or_url if hasattr(req_or_url, 'full_url') else type('Req', (), {'full_url': req_or_url, 'data': json.dumps(kwargs.get('data')).encode()})()
            method = req.full_url.rsplit('/', 1)[-1]
            body = json.loads(req.data)
            if method == 'getUpdates':
                item = updates.get(timeout=3)
                if item is None: raise StopGateway()
                return Response({'ok':True,'result':[item]})
            if method == 'sendMessage':
                last_message.clear(); last_message.update(body)
                sent.put(body['text'])
            return Response({'ok':True,'result':True})
        real_open = builtins.open
        def open_file(path, *args, **kwargs):
            if path == '/etc/pi-telegram/platforms.json': return io.StringIO(json.dumps({'telegram':{'user_id':42,'token_file':'/fake/token','session_dir':'/tmp'}}))
            if path == '/fake/token': return io.StringIO('fake')
            return real_open(path,*args,**kwargs)
        def update(i, text): return {'update_id':i,'message':{'chat':{'type':'private','id':42},'from':{'id':42},'text':text}}
        def gateway():
            try: runpy.run_path('telegram.py',run_name='__test_gateway__')
            except StopGateway: pass
        with patch('builtins.open',side_effect=open_file), patch('urllib.request.urlopen',side_effect=urlopen), patch('subprocess.Popen',FakeProcess):
            thread = threading.Thread(target=gateway,daemon=True); thread.start()
            try:
                self.assertEqual(sent.get(timeout=2),'机器人服务已启动。')
                updates.put(update(1,'first task'))
                self.assertTrue(pid_ready.wait(2))
                approval = sent.get(timeout=2)
                self.assertIn('操作审批',approval)
                keyboard = last_message.get('reply_markup',{}).get('inline_keyboard',[])
                self.assertEqual([b['text'] for b in keyboard[0]],['同意','拒绝'])
                deny_button = keyboard[0][1]
                code = deny_button['callback_data'].split(':',1)[1]
                updates.put(update(2,'second task'))
                self.assertEqual(sent.get(timeout=2),'已有任务正在运行或等待审批，请处理后重试。')
                updates.put({'update_id':3,'callback_query':{'id':'cb1','data':'deny:'+code,'from':{'id':42},'message':{'message_id':501,'chat':{'id':42},'text':approval}}})
                self.assertTrue(responded.wait(2), 'deny button reaches Pi')
            finally:
                updates.put(None); thread.join(timeout=3)
                self.assertFalse(thread.is_alive())

if __name__ == '__main__': unittest.main()
