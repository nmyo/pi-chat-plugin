import sys

from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT))

import unittest
from prototypes.policy import classify

class PolicyTests(unittest.TestCase):
    def test_only_exact_structured_queries_auto(self):
        self.assertEqual(classify({'type': 'system_status'}), 'auto')
        self.assertEqual(classify({'type': 'working_directory'}), 'auto')
        self.assertEqual(classify({'type': 'system_status', 'command': 'rm -rf /'}), 'deny')
    def test_shell_always_requires_approval(self):
        for command in ('pwd', 'id', 'echo hello; rm -rf /'):
            self.assertEqual(classify({'type': 'root_shell', 'command': command}), 'approval')
    def test_invalid_is_denied(self):
        for value in (None, {}, {'type': 'root_shell', 'command': ''}, {'type':'root_shell','command':'x\x00y'}, {'type':'unknown'}):
            self.assertEqual(classify(value), 'deny')

if __name__ == '__main__': unittest.main()
