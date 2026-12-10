import builtins
import io
import json
import logging
import queue
import runpy
import threading
import os
import unittest
from unittest.mock import patch
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
TELEGRAM = ROOT / 'bridges' / 'telegram.py'

class StopGateway(BaseException):
    pass

class TelegramLogRedactionTests(unittest.TestCase):
    def test_failure_log_omits_exception_text(self):
        logs = []
        updates = queue.Queue()
        class Handler(logging.Handler):
            def emit(self, record): logs.append(record.getMessage())
        class Response:
            def __init__(self, body): self.body = body
            def __enter__(self): return self
            def __exit__(self, *args): pass
            def read(self): return json.dumps(self.body).encode()
        def urlopen(req, timeout):
            body = json.loads(req.data)
            if body.get('limit') == 1:
                item = updates.get(timeout=5)
                if item is None: raise StopGateway()
                return Response({'ok': True, 'result': [item]})
            return Response({'ok': True, 'result': True})
        real_open = builtins.open
        def open_file(path, *args, **kwargs):
            if path == '/etc/pi-chat-bridge/platforms.json':
                return io.StringIO(json.dumps({'telegram':{'user_id':42,'token_file':'/fake/token','session_dir':'/tmp'}}))
            if path == '/fake/token': return io.StringIO('fake')
            return real_open(path, *args, **kwargs)
        def update(i, text): return {'update_id':i,'message':{'chat':{'type':'private','id':42},'from':{'id':42},'text':text}}
        def gateway():
            try: runpy.run_path(str(TELEGRAM), run_name='__test_gateway__')
            except StopGateway: pass
        def no_sleep(_seconds):
            updates.put(None)
        handler = Handler()
        # Config comes from PI_BRIDGE_CONFIG, so the test never reads the host's
        # platforms.json.
        inline = json.dumps({'telegram':{'user_id':42,'token_file':'/fake/token','session_dir':'/tmp'}})
        env = patch.dict(os.environ, {'PI_BRIDGE_CONFIG': inline})
        env.start()
        with patch('builtins.open', side_effect=open_file), patch('urllib.request.urlopen', side_effect=urlopen), patch('time.sleep', no_sleep), patch('subprocess.Popen', side_effect=RuntimeError('SECRET_MARKER')):
            original = logging.getLogger()
            original.addHandler(handler)
            thread = threading.Thread(target=gateway, daemon=True); thread.start()
            try:
                updates.put(update(1, 'run task'))
                thread.join(timeout=5)
            finally:
                original.removeHandler(handler)
                env.stop()
                updates.put(None)
        self.assertTrue(logs, 'failure is logged: %r' % logs)
        self.assertTrue(all('SECRET_MARKER' not in line for line in logs), logs)

if __name__ == '__main__': unittest.main()
