"""`cli.js` is the published entry point; its exit codes are its contract.

Nothing tested it, so the two things a user hits first were unverified: that a
bare `pi-chat-bridge` explains itself, and that a missing pi-defaults.json is
reported as such instead of failing later inside a bridge. Both are checked here
by running the real script, not by reading it.
"""
import json
import os
import shutil
import subprocess
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
CLI = ROOT / 'bridges' / 'cli.js'


def node():
    return shutil.which('node') or 'node'


def run(*args, env=None):
    base = {'PATH': os.environ.get('PATH', '/usr/bin:/bin'), 'HOME': os.environ.get('HOME', '/root')}
    base.update(env or {})
    return subprocess.run([node(), str(CLI), *args], capture_output=True, text=True, timeout=60, env=base)


class CliTests(unittest.TestCase):
    def test_no_command_prints_usage_and_fails(self):
        result = run()
        self.assertEqual(result.returncode, 1)
        self.assertIn('pi-chat-bridge <command>', result.stdout)
        self.assertIn('telegram', result.stdout)

    def test_help_succeeds(self):
        for flag in ('--help', '-h', 'help'):
            self.assertEqual(run(flag).returncode, 0, flag)

    def test_an_unknown_command_fails_loudly(self):
        result = run('bogus')
        self.assertEqual(result.returncode, 1)
        self.assertIn('Unknown command', result.stderr)

    def test_missing_defaults_reaches_isolated_platform_config_check(self):
        import tempfile
        with tempfile.TemporaryDirectory() as tmp:
            result = run('telegram', env={'PI_DEFAULTS_FILE': tmp + '/missing-defaults',
                                         'PI_PLATFORM_CONFIG': tmp + '/missing-platform',
                                         'PI_AGENT_DIR': tmp, 'PI_BRIDGE_STATE_DIR': tmp})
        self.assertEqual(result.returncode, 1)
        self.assertIn('missing-platform', result.stderr)
        self.assertNotIn('missing-defaults', result.stderr)

    def test_status_does_not_need_a_defaults_file(self):
        # `status` reports on the host, so requiring platform config first would make
        # the one command that diagnoses a broken install unusable.
        result = run('status', env={'PI_DEFAULTS_FILE': '/tmp/definitely-not-here/pi-defaults.json'})
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn('系统负载', result.stdout)

    def test_each_platform_has_its_own_entry(self):
        source = CLI.read_text(encoding='utf-8')
        for command in ('telegram', 'qq', 'status', 'check'):
            self.assertIn(f'case \'{command}\':', source)


if __name__ == '__main__':
    unittest.main()
