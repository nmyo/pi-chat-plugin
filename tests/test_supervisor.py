"""The unused supervisor: importable, and its restart delay actually bounded.

Before this, the loop sat at module level, so importing the file started a
supervisor and never returned. That made it untestable and turned any accidental
import (a linter, a coverage run) into a hang. The restart policy is now a
function with a truth table, and the import itself is the first assertion.
"""
import subprocess
import sys
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
PROTOTYPES = ROOT / 'prototypes'
sys.path.insert(0, str(PROTOTYPES))

import supervisor  # noqa: E402  (import must terminate)


class FakeChild:
    def __init__(self, code=None):
        self.returncode = code

    def poll(self):
        return self.returncode


class ImportTests(unittest.TestCase):
    def test_importing_does_not_start_anything(self):
        # Run in a subprocess so a regression shows up as a timeout instead of
        # wedging the whole test run.
        result = subprocess.run(
            [sys.executable, '-c', 'import supervisor; print("imported")'],
            cwd=str(PROTOTYPES), capture_output=True, text=True, timeout=20,
        )
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn('imported', result.stdout)


class RestartPolicyTests(unittest.TestCase):
    def test_a_missing_child_is_started(self):
        self.assertTrue(supervisor.should_restart(None, 0.0, 100.0))

    def test_a_running_child_is_left_alone(self):
        self.assertFalse(supervisor.should_restart(FakeChild(None), 0.0, 100.0))

    def test_an_exited_child_is_restarted(self):
        self.assertTrue(supervisor.should_restart(FakeChild(1), 0.0, 100.0))

    def test_a_child_that_just_died_waits_before_respawning(self):
        # Without the delay, an adapter that crashes on start is respawned on
        # every iteration: a fork loop that buries the real error in the journal.
        self.assertFalse(supervisor.should_restart(FakeChild(1), 99.0, 100.0))
        self.assertFalse(supervisor.should_restart(None, 99.0, 100.0))

    def test_the_delay_expires(self):
        self.assertTrue(supervisor.should_restart(FakeChild(1), 95.0, 100.0))

    def test_the_retry_delay_is_positive(self):
        self.assertGreater(supervisor.RETRY_SECONDS, 0)


if __name__ == '__main__':
    unittest.main()
