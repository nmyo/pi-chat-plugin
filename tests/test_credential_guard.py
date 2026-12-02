import re
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
GATE = ROOT / 'extensions' / 'approval-gate.ts'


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
        # The directory is injected so a published copy protects its own agent dir;
        # the fallback must still be Pi's conventional location.
        self.assertIn("process.env.PI_AGENT_DIR || '/root/.pi/agent'", self.source)
        self.assertIn("const SECRET_PATHS = SECRET_FILES.map((name) => AGENT_DIR + '/' + name);", self.source)

    def test_mentions_are_allowed_but_contents_are_refused(self):
        source = self.source
        self.assertIn('function mentionsSecret', source)
        self.assertIn('function revealsContents', source)
        # Path and variable references stay usable; reading still refuses.
        self.assertIn('if (!mentionsSecret(command)) return undefined;', source)
        self.assertIn('if (revealsContents(command)) return \'拒绝访问。\';', source)
        self.assertIn('readsProtected', source)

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

    def test_only_deletions_require_approval(self):
        source = self.source
        self.assertIn('const DELETE_PATTERNS', source)
        self.assertIn('if (!risky) return;', source)
        self.assertIn("reason: '删除操作需要确认。'", source)
        block = source[source.index('const DELETE_PATTERNS'):source.index('function isRisky')]
        for pattern in ['rm', 'rmdir', 'shred', 'unlink', '-delete', 'truncate', 'clean']:
            self.assertIn(pattern, block)
        for absent in ['systemctl', 'chmod', 'curl', 'sudo']:
            self.assertNotIn(absent, block)

    def test_long_payloads_are_summarised_not_dropped(self):
        self.assertIn('function shorten(input', self.source)
        self.assertIn('已省略', self.source)
        self.assertIn('summary.length > 1100', self.source)
        self.assertIn('操作内容过长，未发起审批', self.source)
        self.assertNotIn('command.slice(0, 500)', self.source)


if __name__ == '__main__':
    unittest.main()
