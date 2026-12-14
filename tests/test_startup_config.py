"""A host that is not configured yet must say what to do, not print a traceback.

Both bridges read `platforms.json` before they can do anything. Before this
check, a missing file surfaced as `Error: ENOENT: no such file or directory,
open '...'` from Node and as an uncaught `FileNotFoundError` traceback from
Python. Neither names the next step, so a person reads it as a crash and an
agent has nothing to act on — the setup cannot be handed over.

These tests run the real bridges as subprocesses. The assertions are on what a
user sees (one line, exit code, no traceback) rather than on message wording, so
rewording the hint does not break them, but a regression to a stack trace does.
"""
import json
import os
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent


def run_bridge(script, env_extra, cwd=None):
    """Run a bridge the way systemd would, with everything pointed at temp dirs."""
    env = {
        'PATH': os.environ.get('PATH', '/usr/bin:/bin'),
        'HOME': os.environ.get('HOME', '/root'),
    }
    env.update(env_extra)
    return subprocess.run(
        [sys.executable, str(ROOT / 'bridges' / 'telegram.py')] if script == 'telegram'
        else ['node', str(ROOT / 'bridges' / 'qq.js')],
        capture_output=True, text=True, timeout=60, env=env, cwd=str(cwd or ROOT),
    )


class StartupProblemsAreReadable(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.dir = Path(self.tmp.name)
        self.state = self.dir / 'state'
        self.state.mkdir()
        self.credentials = self.dir / 'chat-bridge' / 'credentials'
        self.credentials.mkdir(parents=True, mode=0o700)
        self.credentials.parent.chmod(0o700)

    def base_env(self, config_path):
        return {
            'PI_PLATFORM_CONFIG': str(config_path),
            'PI_AGENT_DIR': str(self.dir),
            'PI_BRIDGE_STATE_DIR': str(self.state),
            'PI_MODEL_STATE_FILE': str(self.state / 'model-state.json'),
            'PI_MEMORY_FILE': str(self.state / 'memory.json'),
        }

    def assert_readable_failure(self, result, *, mentions):
        self.assertEqual(result.returncode, 1,
                         f'expected a clean exit, got {result.returncode}: {result.stderr[-400:]}')
        stderr = result.stderr.strip()
        self.assertTrue(stderr, 'a startup failure must say something')
        # A traceback would mean the operator again sees a crash instead of a hint.
        self.assertNotIn('Traceback (most recent call last)', stderr)
        self.assertNotIn('    at ', stderr, 'a Node stack trace is not a message')
        self.assertNotIn('readFileUtf8', stderr)
        self.assertIn(mentions, stderr, 'the message must name what to fix')

    def test_missing_platform_config_both_bridges(self):
        missing = self.dir / 'platforms.json'
        for script in ('telegram', 'qq'):
            with self.subTest(bridge=script):
                result = run_bridge(script, self.base_env(missing))
                self.assert_readable_failure(result, mentions='platforms.json')

    def test_malformed_platform_config_both_bridges(self):
        broken = self.dir / 'platforms.json'
        broken.write_text('{bad', encoding='utf-8')
        for script in ('telegram', 'qq'):
            with self.subTest(bridge=script):
                result = run_bridge(script, self.base_env(broken))
                self.assert_readable_failure(result, mentions='JSON')

    def test_platform_record_not_an_object(self):
        for content in ('[]', '"text"', 'null'):
            path = self.dir / 'platforms.json'
            path.write_text(content, encoding='utf-8')
            for script in ('telegram', 'qq'):
                with self.subTest(content=content, bridge=script):
                    result = run_bridge(script, self.base_env(path))
                    self.assertEqual(result.returncode, 1,
                                     f'{content} must be rejected, got {result.returncode}')

    def test_missing_platform_section_names_the_fields(self):
        path = self.dir / 'platforms.json'
        path.write_text(json.dumps({'qq': {}}), encoding='utf-8')
        result = run_bridge('telegram', self.base_env(path))
        self.assert_readable_failure(result, mentions='telegram')
        self.assertIn('session_dir', result.stderr, 'name the fields to fill in')

        path.write_text(json.dumps({'telegram': {}}), encoding='utf-8')
        result = run_bridge('qq', self.base_env(path))
        self.assert_readable_failure(result, mentions='qq')
        self.assertIn('session_dir', result.stderr)

    def test_missing_credential_file_names_the_path(self):
        path = self.dir / 'platforms.json'
        path.write_text(json.dumps({'telegram': {
            'user_id': 1,
            'token_file': str(self.credentials / 'absent-token'),
            'session_dir': str(self.state),
        }}), encoding='utf-8')
        result = run_bridge('telegram', self.base_env(path))
        self.assert_readable_failure(result, mentions='absent-token')

    def test_empty_credential_file_is_not_accepted(self):
        token = self.credentials / 'token'
        token.write_text('', encoding='utf-8')
        token.chmod(0o600)
        path = self.dir / 'platforms.json'
        path.write_text(json.dumps({'telegram': {
            'user_id': 1,
            'token_file': str(token),
            'session_dir': str(self.state),
        }}), encoding='utf-8')
        result = run_bridge('telegram', self.base_env(path))
        self.assert_readable_failure(result, mentions='token')

    def test_a_malformed_user_whitelist_names_the_field(self):
        """Dropping a typo'd ID silently is what makes the bot look broken."""
        path = self.dir / 'platforms.json'
        path.write_text(json.dumps({'telegram': {
            'user_id': 1,
            'user_ids': ['7'],
            'token_file': str(self.credentials / 'absent-token'),
            'session_dir': str(self.state),
        }}), encoding='utf-8')
        result = run_bridge('telegram', self.base_env(path))
        self.assert_readable_failure(result, mentions='user_ids')
        self.assertIn('deployment.md', result.stderr, 'point at the field documentation')

    def test_inline_config_is_still_accepted(self):
        """PI_BRIDGE_CONFIG is the container path and must keep working."""
        env = self.base_env(self.dir / 'unused.json')
        env['PI_BRIDGE_CONFIG'] = json.dumps({'telegram': {
            'user_id': 1,
            'token_file': str(self.credentials / 'absent-inline'),
            'session_dir': str(self.state),
        }})
        result = run_bridge('telegram', env)
        # It gets past configuration and fails on the credential instead, which
        # proves the inline path was parsed.
        self.assertIn('absent-inline', result.stderr)
        self.assertNotIn('platforms.json', result.stderr)


if __name__ == '__main__':
    unittest.main()
