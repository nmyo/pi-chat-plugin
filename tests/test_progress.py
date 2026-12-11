"""The two progress sentences and their timing have one home for three platforms.

Same table as tests/test_progress.js (`tests/progress_cases.json`): a Python and a
JavaScript copy of one schedule drift exactly like two copies of one sentence, so
both are held to the shared cases instead of each carrying its own expectations.
"""
import json
import sys
import time
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT))

from shared.progress import ProgressTurn  # noqa: E402

CASES = json.loads((ROOT / 'tests' / 'progress_cases.json').read_text(encoding='utf-8'))
TEXTS = ['notice', 'remind']


class ProgressTurnCases(unittest.TestCase):
    def run_case(self, case):
        sent = []
        progress = ProgressTurn(sent.append, texts=TEXTS, delays=case['delays'])
        # Not started yet: nothing can have been sent.
        progress.start()
        if 'stopped_after' in case:
            time.sleep(case['stopped_after'] / 1000.0)
            progress.stop()
        if 'prompted_after' in case:
            time.sleep(case['prompted_after'] / 1000.0)
            progress.mark_prompted()
        time.sleep(case['waited'] / 1000.0)
        progress.stop()
        return sent

    def test_the_shared_cases(self):
        for case in CASES:
            with self.subTest(case['why']):
                self.assertEqual(self.run_case(case), case['expect'])

    def test_the_cases_can_fail(self):
        """Guards the harness: a case that always expects nothing proves nothing."""
        reached = [case for case in CASES if case['expect']]
        self.assertTrue(reached, 'no case expects a notice; the table went quiet')
        silent = [case for case in CASES if not case['expect']]
        self.assertTrue(silent, 'no case expects silence; the stop paths are untested')


class SharedWording(unittest.TestCase):
    def test_both_sentences_are_shared_and_distinct(self):
        replies = json.loads((ROOT / 'shared' / 'replies.json').read_text(encoding='utf-8'))
        for key in ('progress_notice', 'progress_remind'):
            self.assertTrue(replies.get(key), f'{key} is missing from shared/replies.json')
        self.assertNotEqual(replies['progress_notice'], replies['progress_remind'])

    def test_the_timing_defaults_are_ordered_and_sane(self):
        timing = json.loads((ROOT / 'shared' / 'progress.json').read_text(encoding='utf-8'))
        self.assertGreater(timing['first_ms'], 0)
        self.assertGreater(timing['remind_ms'], timing['first_ms'])
        # A twenty-minute default would be silence with extra steps.
        self.assertLessEqual(timing['remind_ms'], 10 * 60 * 1000)


if __name__ == '__main__':
    unittest.main()
