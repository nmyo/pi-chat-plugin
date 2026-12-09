"""Pi discovers credential commands after installing this package in isolation."""
import json
import os
from pathlib import Path
import shutil
import subprocess
import tempfile
import unittest

ROOT = Path(__file__).resolve().parent.parent

class PackageInstall(unittest.TestCase):
    def test_install_discovers_credential_commands(self):
        pi = shutil.which('pi')
        if not pi:
            self.skipTest('Pi is not installed')
        with tempfile.TemporaryDirectory(prefix='pi-package-test-') as root:
            env = {'PATH': os.environ.get('PATH', '/usr/bin:/bin'),
                   'HOME': root, 'PI_CODING_AGENT_DIR': str(Path(root) / 'agent'),
                   'PI_PLATFORM_CONFIG': str(Path(root) / 'platforms.json'),
                   'PI_BRIDGE_STATE_DIR': str(Path(root) / 'state'),
                   'PI_AGENT_DIR': str(Path(root) / 'agent')}
            installed = subprocess.run([pi, 'install', str(ROOT)], env=env, cwd=root,
                                       capture_output=True, text=True, timeout=30)
            self.assertEqual(installed.returncode, 0, installed.stderr)
            rpc = subprocess.run([pi, '--mode', 'rpc', '--no-session'], env=env, cwd=root,
                                 input=json.dumps({'type': 'get_commands', 'id': 'commands'})+'\n',
                                 capture_output=True, text=True, timeout=30)
            self.assertEqual(rpc.returncode, 0, rpc.stderr)
            responses = [json.loads(line) for line in rpc.stdout.splitlines()]
            response = next(x for x in responses if x.get('id') == 'commands')
            names = {x['name'] for x in response['data']['commands']}
            self.assertTrue({'qq', 'tg', 'wx'} <= names)
