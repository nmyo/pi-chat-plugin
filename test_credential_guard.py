import re
import unittest
from pathlib import Path

GATE = Path(__file__).with_name('extensions') / 'approval-gate.ts'


class CredentialGuardTests(unittest.TestCase):
    """Calls touching agent credential files are refused, never approved."""

    def setUp(self):
        self.source = GATE.read_text(encoding='utf-8')

    def guard(self):
        return self.source[self.source.find('const SECRET_PATHS'):self.source.find('export default function')]

    def test_guard_runs_before_approval_and_auto_allow(self):
        guard = self.source.find('credentialRisk')
        read = self.source.find("event.toolName === 'read'")
        confirm = self.source.find('ctx.ui.confirm')
        self.assertGreaterEqual(guard, 0, 'credential guard is missing')
        self.assertLess(guard, read, 'guard must run before automatic reads')
        self.assertLess(guard, confirm, 'guard must run before approval prompt')

    def test_protects_auth_and_models_files(self):
        self.assertIn('/root/.pi/agent/auth.json', self.source)
        self.assertIn('/root/.pi/agent/models.json', self.source)

    def test_reference_pattern_covers_split_and_expanded_names(self):
        pattern = re.search(r'const SECRET_REFERENCE = /(.+)/i;', self.source).group(1)
        probes = ['.pi/agent/auth.json', '/root/.pi/agent', 'auth" + ".json', "models' + '.json", 'PI_CODING_AGENT_DIR']
        for probe in probes:
            self.assertRegex(probe, re.compile(pattern, re.I), probe)

    def test_bash_and_other_tools_refuse_without_approval(self):
        block = self.guard()
        self.assertIn("toolName === 'bash'", block)
        self.assertIn('SECRET_REFERENCE.test(command)', block)
        self.assertIn('SECRET_REFERENCE.test(allText)', block)
        self.assertIn('texts.some((t) => SECRET_REFERENCE.test(t))', block)
        self.assertIn("return '命令涉及认证或模型配置文件，已拒绝。';", block)
        self.assertIn("return '操作涉及认证或模型配置文件，已拒绝。';", block)


if __name__ == '__main__':
    unittest.main()
