import re
import unittest
from pathlib import Path

GATE = Path(__file__).with_name('extensions') / 'approval-gate.ts'


class CredentialGuardTests(unittest.TestCase):
    """The shared gate must refuse secret-exposing calls before any approval."""

    def setUp(self):
        self.source = GATE.read_text(encoding='utf-8')

    def test_guard_runs_before_approval_and_auto_allow(self):
        guard = self.source.find('credentialRisk')
        read = self.source.find("event.toolName === 'read'")
        confirm = self.source.find('ctx.ui.confirm')
        self.assertGreaterEqual(guard, 0, 'credential guard is missing')
        self.assertLess(guard, read, 'guard must run before automatic reads')
        self.assertLess(guard, confirm, 'guard must run before approval prompt')

    def test_guard_covers_secret_locations_and_env_output(self):
        for marker in ['/etc/pi-telegram', 'auth.json', 'models.json', '.env', 'apikey', 'environ', 'printenv', 'models-store.json']:
            self.assertTrue(marker.lower() in self.source.lower(), marker)

    def test_credential_commands_are_refused_without_approval(self):
        block = self.source[self.source.find('toolName === \'bash\''):]
        for pattern in ['SECRET_NAME.test(command)', r'\$(\{)?\w*', 'printenv']:
            self.assertIn(pattern, block, pattern)
        self.assertIn("return '命令涉及凭据，已拒绝。';", block)

    def test_guard_is_fail_closed(self):
        self.assertIn('block: true', self.source)
        self.assertLess(self.source.find('credentialRisk'), self.source.find('} catch'))


if __name__ == '__main__':
    unittest.main()
