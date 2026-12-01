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

    def test_guard_covers_the_auth_file_only(self):
        self.assertIn('/root/.pi/agent/auth.json', self.source)
        self.assertIn('/root/.pi/agent/models.json', self.source)
        self.assertNotIn("'/etc/pi-telegram',", self.source)

    def test_auth_file_commands_are_refused_without_approval(self):
        block = self.source[self.source.find('toolName === \'bash\''):]
        self.assertIn('SECRET_NAME.test(command)', block)
        self.assertIn("return '命令涉及认证或模型配置文件，已拒绝。';", block)

    def test_guard_is_fail_closed(self):
        self.assertIn('block: true', self.source)
        self.assertLess(self.source.find('credentialRisk'), self.source.find('} catch'))


if __name__ == '__main__':
    unittest.main()
