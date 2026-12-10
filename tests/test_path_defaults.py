"""Both bridges must resolve the same current paths with no env set.

The two config modules used to fall back to an older layout when it existed on
disk. That made the default depend on the host and let one machine keep reading
stale copies after an upgrade. These checks run the real modules with the
relevant environment variables removed, so a reintroduced fallback fails here.
"""
import os
import subprocess
import sys
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
CLEAR = {k: v for k, v in os.environ.items()
         if k not in ('PI_PLATFORM_CONFIG', 'PI_BRIDGE_STATE_DIR', 'PI_BRIDGE_UPLOADS_DIR')}


class DefaultsAreTheCurrentLayout(unittest.TestCase):
    def test_python_config(self):
        code = ('import sys; sys.path.insert(0, %r); import lib.config as c; '
                'print(c.config.platform_config); print(c.config.state_dir)' % str(ROOT))
        result = subprocess.run([sys.executable, '-c', code], capture_output=True,
                                text=True, timeout=60, env=CLEAR)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(result.stdout.split(),
                         ['/etc/pi-chat-bridge/platforms.json', '/var/lib/pi-chat-bridge'])

    def test_node_config(self):
        code = ('const {config}=require(%r);'
                'console.log(config.platformConfig); console.log(config.stateDir);'
                'console.log(config.uploadsDir)' % str(ROOT / 'lib' / 'config.js'))
        result = subprocess.run(['node', '-e', code], capture_output=True,
                                text=True, timeout=60, env=CLEAR)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(result.stdout.split(), ['/etc/pi-chat-bridge/platforms.json',
                                                 '/var/lib/pi-chat-bridge',
                                                 '/var/lib/pi-chat-bridge/uploads'])

    def test_no_legacy_layout_constant_remains(self):
        for name in ('lib/config.js', 'lib/config.py'):
            source = (ROOT / name).read_text(encoding='utf-8')
            self.assertNotIn('pi-telegram/', source, name)
            self.assertNotIn('/var/lib/pi-telegram', source, name)


if __name__ == '__main__':
    unittest.main()
