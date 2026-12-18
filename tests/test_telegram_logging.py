import builtins
import io
import json
import logging
import os
import queue
import runpy
import shutil
import tempfile
import threading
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
            if req.full_url.endswith('/getUpdates'):
                item = updates.get(timeout=5)
                if item is None: raise StopGateway()
                return Response({'ok': True, 'result': [item]})
            return Response({'ok': True, 'result': True})
        # A real token file in a real credential directory: the bridge validates both
        # before it starts, and a faked path only passed when an earlier test had left
        # a token cached in shared.telegram_api, which made this file pass alone or in
        # the suite depending on what ran before it.
        agent = tempfile.mkdtemp(prefix='tg-log-')
        self.addCleanup(shutil.rmtree, agent, True)
        credentials = os.path.join(agent, 'chat-bridge', 'credentials')
        os.makedirs(credentials, mode=0o700)
        os.chmod(os.path.dirname(credentials), 0o700)
        token_file = os.path.join(credentials, 'token')
        with open(token_file, 'w', encoding='utf-8') as handle: handle.write('fake')
        os.chmod(token_file, 0o600)
        real_open = builtins.open
        def open_file(path, *args, **kwargs):
            if path == '/etc/pi-chat-bridge/platforms.json':
                return io.StringIO(json.dumps({'telegram':{'user_id':42,'token_file':token_file,'session_dir':'/tmp'}}))
            return real_open(path, *args, **kwargs)
        def update(i, text): return {'update_id':i,'message':{'chat':{'type':'private','id':42},'from':{'id':42},'text':text}}
        def gateway():
            # __main__: the poller only starts under the entry-point guard.
            try: runpy.run_path(str(TELEGRAM), run_name='__main__')
            except StopGateway: pass
        def no_sleep(_seconds):
            updates.put(None)
        handler = Handler()
        # Config comes from PI_BRIDGE_CONFIG, so the test never reads the host's
        # platforms.json.
        inline = json.dumps({'telegram':{'user_id':42,'token_file':token_file,'session_dir':'/tmp'}})
        env = patch.dict(os.environ, {'PI_BRIDGE_CONFIG': inline, 'PI_AGENT_DIR': agent})
        env.start()
        # The credential directory is read from this module's config object, which is
        # built at import time: without this patch the test only passes when some
        # earlier test has not imported lib.config yet. Order is not a fixture.
        with patch('builtins.open', side_effect=open_file), patch('shared.telegram_api._post', side_effect=urlopen), patch('lib.credential_path.config.agent_dir', Path(agent)), patch('time.sleep', no_sleep), patch('subprocess.Popen', side_effect=RuntimeError('SECRET_MARKER')):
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
