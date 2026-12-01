import re
import unittest
from pathlib import Path

GATE = Path(__file__).with_name('extensions') / 'approval-gate.ts'


class CredentialGuardTests(unittest.TestCase):
    """Calls touching protected agent files are refused, never approved."""

    def setUp(self):
        self.source = GATE.read_text(encoding='utf-8')

    def guard(self):
        start = self.source.find('const AGENT_DIR')
        end = self.source.find('export default function')
        return self.source[start:end]

    def test_guard_runs_before_approval_and_auto_allow(self):
        guard = self.source.find('credentialRisk')
        read = self.source.find("event.toolName === 'read'")
        confirm = self.source.find('ctx.ui.confirm')
        self.assertGreaterEqual(guard, 0, 'credential guard is missing')
        self.assertLess(guard, read, 'guard must run before automatic reads')
        self.assertLess(guard, confirm, 'guard must run before approval prompt')

    def test_protected_files_are_exactly_the_documented_set(self):
        self.assertIn("const SECRET_FILES = ['auth.json', 'models.json', 'models-store.json'];", self.source)
        self.assertIn("const AGENT_DIR = '/root/.pi/agent';", self.source)

    def test_guard_refuses_the_protected_files_without_approval(self):
        block = self.guard()
        self.assertIn('SECRET_PATHS.some', block)
        self.assertIn('SECRET_NAME.test', block)
        self.assertIn("return '拒绝访问。';", block)
        self.assertNotIn('ctx.ui.confirm', block)

    def test_unrelated_paths_are_not_refused(self):
        pattern = re.search(r'const SECRET_NAME = /(.+)/i;', self.source).group(1)
        compiled = re.compile(pattern, re.I)
        for probe in ['auth.json', 'models.json', 'models-store.json', 'auth" + ".json']:
            self.assertRegex(probe, compiled, probe)
        for probe in ['/root/.pi/agent 是什么结构', '/etc/hosts', 'models.md']:
            self.assertNotRegex(probe, compiled, probe)

    def test_only_risky_operations_require_approval(self):
        source = self.source
        self.assertIn('const RISKY_PATTERNS', source)
        self.assertIn('if (!risky && !(await modelJudgesRisky(', source)
        for pattern in ['rm', 'chmod', 'systemctl', 'curl', 'write']:
            self.assertIn(pattern, source)
        self.assertIn("target.startsWith('/home/pi/')", source)

    def test_model_assists_the_judgement(self):
        source = self.source
        self.assertIn('async function modelJudgesRisky', source)
        self.assertIn('modelJudgesRisky(ctx, event.toolName, input)', source)
        # A failed or uncertain judgement must stay risky.
        self.assertIn('} catch {\n    return true;', source)
        self.assertIn('RISKY', source)
        self.assertIn('模型判断该操作可能具有风险。', source)

    def test_truncated_summaries_are_refused(self):
        self.assertIn('summary.length > 1100', self.source)
        self.assertIn('无法完整展示', self.source)
        self.assertNotIn('command.slice(0, 500)', self.source)


if __name__ == '__main__':
    unittest.main()
