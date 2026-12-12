"""The idle threshold has one home for three platforms.

Same table as tests/test_child_idle.js (`tests/child_idle_cases.json`): a Python and
a JavaScript copy of one number drift exactly like two copies of one sentence, so
both are held to the shared cases instead of each carrying its own expectations.
"""
import json
import os
import sys
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT))

from shared.child_lifecycle import idle_ms  # noqa: E402

CASES = json.loads((ROOT / 'tests' / 'child_idle_cases.json').read_text(encoding='utf-8'))
SHARED = json.loads((ROOT / 'shared' / 'child-lifecycle.json').read_text(encoding='utf-8'))


class ChildIdleCases(unittest.TestCase):
    def run_case(self, case):
        if case['env'] is None:
            os.environ.pop('PI_CHILD_IDLE_MS', None)
        else:
            os.environ['PI_CHILD_IDLE_MS'] = case['env']
        expected = SHARED['idle_ms'] if case['expect_ms'] == 'shared' else case['expect_ms']
        self.assertEqual(idle_ms(), expected, case['why'])

    def test_the_two_languages_answer_the_same_table(self):
        before = os.environ.get('PI_CHILD_IDLE_MS')
        try:
            for case in CASES:
                self.run_case(case)
        finally:
            if before is None:
                os.environ.pop('PI_CHILD_IDLE_MS', None)
            else:
                os.environ['PI_CHILD_IDLE_MS'] = before

    def test_the_shared_value_is_thirty_minutes(self):
        self.assertEqual(SHARED['idle_ms'], 30 * 60 * 1000)


if __name__ == '__main__':
    unittest.main()
