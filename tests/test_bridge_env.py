"""The child process environment is a whitelist, and both bridges must agree.

`pi-launch.js` and the bridges each spawn a child with a reduced environment so a
credential in the parent's environment does not reach the model's shell. The two
bridges carry the list separately (one Python, one JavaScript), so nothing stops
one from gaining a variable the other never gets. That drift is invisible: both
bridges keep working, and only the platform that lost a variable behaves
differently.

There is no behavioural way to compare the two lists without spawning both
bridges against a stub Pi, so this reads the two declarations and compares them.
The extraction is guarded: an empty result would make every comparison below
pass vacuously.
"""
import re
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
TELEGRAM = ROOT / 'bridges' / 'telegram.py'
QQ = ROOT / 'bridges' / 'qq.js'

# Any of these in the whitelist would mean the bridge forwards the thing the
# whitelist exists to hold back.
FORBIDDEN = re.compile(r'TOKEN|KEY|SECRET|AUTH|PASSWORD|CREDENTIAL')


def declared(path, opener, closer):
    source = path.read_text(encoding='utf-8')
    start = source.index('BRIDGE_ENV')
    start = source.index(opener, start)
    end = source.index(closer, start)
    names = re.findall(r'["\']([A-Za-z0-9_]+)["\']', source[start:end])
    return names


class BridgeEnvTests(unittest.TestCase):
    def setUp(self):
        self.python = declared(TELEGRAM, '(', ')')
        self.javascript = declared(QQ, '[', ']')

    def test_both_lists_were_actually_found(self):
        # Without this, a renamed constant would compare two empty lists and pass.
        self.assertTrue(self.python, 'BRIDGE_ENV not found in telegram.py')
        self.assertTrue(self.javascript, 'BRIDGE_ENV not found in qq.js')

    def test_the_two_lists_are_identical(self):
        self.assertEqual(self.python, self.javascript,
                         'the two bridges pass a different environment to their child')

    def test_every_entry_is_a_pi_variable(self):
        for name in self.python + self.javascript:
            self.assertTrue(name.startswith('PI_'), name)

    def test_no_credential_variable_is_forwarded(self):
        for name in self.python + self.javascript:
            self.assertIsNone(FORBIDDEN.search(name), name)

    def test_the_child_is_started_with_the_whitelist_not_the_parent_environment(self):
        # The list only means something if it is what the child actually gets.
        # Each bridge builds the child's environment by iterating it, and neither
        # may start from a copy of the parent's environment.
        telegram = TELEGRAM.read_text(encoding='utf-8')
        qq = QQ.read_text(encoding='utf-8')
        self.assertIn('for key in BRIDGE_ENV', telegram)
        self.assertIn('env=env', telegram)
        self.assertNotIn('os.environ.copy()', telegram)
        self.assertIn('for (const key of BRIDGE_ENV)', qq)
        self.assertNotIn('...process.env', qq)


if __name__ == '__main__':
    unittest.main()
