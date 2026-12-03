"""Retention for the two directories that only ever grow.

Both are leftovers, not history anyone reads back:

- `uploads/` holds downloaded attachments. They exist so the model can read a file
  during one conversation; nothing ever removes them, and a single one can be
  gigabytes.
- A Pi session's `.trash/` holds sessions the user deleted. Pi moves the file there
  so the deletion is reversible, but nothing ever empties it.

Conversation `.jsonl` files are deliberately *not* swept: they are the user's
history, and deleting them silently would be indistinguishable from losing data.

The sweep is age-based and reports what it removed, because a cleaner that runs
unattended has to be auditable -- "the disk stopped filling up" is not evidence.
"""
import os
import time
import unittest
from pathlib import Path
from tempfile import TemporaryDirectory

from shared import retention


class Policy(unittest.TestCase):
    def test_default_retention_is_thirty_days(self):
        self.assertEqual(retention.DEFAULT_DAYS, 30)

    def test_only_uploads_and_trash_are_swept(self):
        """Sessions are history; sweeping them would silently destroy it."""
        # `.trash` is the name Pi actually uses; `trash` is accepted too so a
        # differently-named implementation is not silently skipped.
        self.assertEqual(sorted(retention.SWEPT_DIRS), ['.trash', 'trash', 'uploads'])

    def test_days_can_be_overridden_by_environment(self):
        self.assertEqual(retention.retention_days({'PI_RETENTION_DAYS': '7'}), 7)

    def test_bad_override_falls_back_to_the_default(self):
        for value in ('', 'abc', '0', '-3', '1.5'):
            self.assertEqual(retention.retention_days({'PI_RETENTION_DAYS': value}),
                             retention.DEFAULT_DAYS, value)


class Sweep(unittest.TestCase):
    def setUp(self):
        self.tmp = TemporaryDirectory()
        self.root = Path(self.tmp.name)

    def tearDown(self):
        self.tmp.cleanup()

    def old_file(self, path, days_old):
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_bytes(b'x' * 10)
        stamp = time.time() - days_old * 86400
        os.utime(path, (stamp, stamp))
        return path

    def test_expired_upload_is_removed(self):
        target = self.old_file(self.root / 'uploads' / 'telegram' / 'a.jpg', 40)
        result = retention.sweep(self.root, days=30)
        self.assertFalse(target.exists())
        self.assertEqual(result.removed, 1)

    def test_fresh_upload_is_kept(self):
        target = self.old_file(self.root / 'uploads' / 'qq' / 'b.mp4', 3)
        retention.sweep(self.root, days=30)
        self.assertTrue(target.exists())

    def test_trash_is_swept_too(self):
        target = self.old_file(self.root / 'qq-sessions' / '.trash' / 'c.jsonl', 40)
        retention.sweep(self.root, days=30)
        self.assertFalse(target.exists())

    def test_live_sessions_are_never_swept(self):
        """The one mistake this tool must not make."""
        live = self.old_file(self.root / 'sessions' / 'd.jsonl', 400)
        trashed = self.old_file(self.root / 'qq-sessions' / '.trash' / 'e.jsonl', 400)
        retention.sweep(self.root, days=30)
        self.assertTrue(live.exists(), 'a live session survived')
        self.assertFalse(trashed.exists())

    def test_bytes_are_reported(self):
        self.old_file(self.root / 'uploads' / 'qq' / 'f.bin', 40)
        result = retention.sweep(self.root, days=30)
        self.assertEqual(result.freed, 10)

    def test_empty_directories_are_left_alone(self):
        """Removing an empty uploads dir only makes the bridge recreate it."""
        directory = self.root / 'uploads' / 'telegram'
        directory.mkdir(parents=True)
        retention.sweep(self.root, days=30)
        self.assertTrue(directory.is_dir())

    def test_sweep_is_idempotent(self):
        self.old_file(self.root / 'uploads' / 'qq' / 'g.bin', 40)
        first = retention.sweep(self.root, days=30)
        second = retention.sweep(self.root, days=30)
        self.assertEqual(first.removed, 1)
        self.assertEqual(second.removed, 0)
        self.assertEqual(second.freed, 0)

    def test_missing_directories_are_not_an_error(self):
        """A host that never received an attachment has no uploads/ at all."""
        result = retention.sweep(self.root, days=30)
        self.assertEqual(result.removed, 0)

    def test_a_vanished_file_does_not_abort_the_sweep(self):
        """Another process may remove a file between listing and unlinking."""
        gone = self.old_file(self.root / 'uploads' / 'qq' / 'h.bin', 40)
        keep = self.old_file(self.root / 'uploads' / 'qq' / 'i.bin', 40)
        gone.unlink()
        result = retention.sweep(self.root, days=30)
        self.assertFalse(keep.exists(), 'the rest of the sweep continued')
        self.assertEqual(result.removed, 1)

    def test_directories_inside_uploads_are_not_followed(self):
        """A nested directory must not be deleted as if it were a file."""
        nested = self.root / 'uploads' / 'qq' / 'sub'
        nested.mkdir(parents=True)
        inner = self.old_file(nested / 'j.bin', 40)
        retention.sweep(self.root, days=30)
        self.assertTrue(inner.exists(), 'only files are swept')


class RunsAsAScript(unittest.TestCase):
    """The unit execs this file directly, so it must run outside the package.

    Imported as `shared.retention` the repo root is already on the path; run as
    `/usr/bin/python3 shared/retention.py` from another directory it is not, and
    `lib.config` fails with ModuleNotFoundError -- which only showed up when the
    real systemd unit ran it.
    """

    def test_entry_point_resolves_lib_from_any_working_directory(self):
        import subprocess
        import sys
        root = Path(__file__).resolve().parent.parent
        # Point the sweep at a throwaway directory: the entry point must not be
        # able to touch the real state directory just because a test ran it.
        with TemporaryDirectory() as state:
            result = subprocess.run(
                [sys.executable, str(root / 'shared' / 'retention.py')],
                cwd='/', capture_output=True, text=True, timeout=60,
                env={**os.environ, 'PI_BRIDGE_STATE_DIR': state},
            )
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn('older than', result.stdout)


if __name__ == '__main__':
    unittest.main()
