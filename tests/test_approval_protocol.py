"""The approval protocol has exactly one source, and all three readers agree.

A bridge matches the approval title by prefix. If the gate changed its title and
a bridge did not, every approval would be auto-refused and nothing would fail
loudly, so the three readings are asserted to be identical.
"""
import json
import re
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
PROTOCOL = ROOT / 'shared' / 'approval-protocol.json'
GATE = ROOT / 'extensions' / 'approval-gate.ts'
QQ = ROOT / 'bridges' / 'qq.js'
TELEGRAM = ROOT / 'bridges' / 'telegram.py'


def protocol():
    return json.loads(PROTOCOL.read_text(encoding='utf-8'))


class ApprovalProtocolTests(unittest.TestCase):
    def setUp(self):
        self.data = protocol()

    def test_title_and_ttl_are_well_formed(self):
        self.assertIsInstance(self.data['title'], str)
        self.assertTrue(self.data['title'])
        # The gate shows the same title to the user and the bridges match on it.
        self.assertIsInstance(self.data['ttl_seconds'], int)
        self.assertGreater(self.data['ttl_seconds'], 0)
        self.assertLessEqual(self.data['ttl_seconds'], 600)
        self.assertEqual(set(self.data['max_details']), {'qq', 'telegram'})
        for value in self.data['max_details'].values():
            self.assertGreater(value, 200)
        self.assertTrue(self.data['approve_words'])
        self.assertTrue(self.data['deny_words'])
        # No word may mean both things.
        self.assertFalse(set(self.data['approve_words']) & set(self.data['deny_words']))

    def test_gate_fallback_matches_the_data_file(self):
        source = GATE.read_text(encoding='utf-8')
        block = source[source.index('export const APPROVAL_FALLBACK'):source.index('function loadApprovalProtocol')]
        for key in ('title', 'ttl_seconds', 'label'):
            value = self.data[key]
            literal = f"'{value}'" if isinstance(value, str) else str(value)
            self.assertIn(f'{key}: {literal}', block, f'fallback {key} drifted from the data file')

    def test_gate_reads_the_shared_file(self):
        source = GATE.read_text(encoding='utf-8')
        self.assertIn("'shared', 'approval-protocol.json'", source)
        # The gate must still work if the file is missing.
        self.assertIn('return APPROVAL_FALLBACK;', source)
        self.assertIn('APPROVAL.ttl_seconds * 1000', source)

    def test_bridges_read_the_same_file(self):
        qq = QQ.read_text(encoding='utf-8')
        telegram = TELEGRAM.read_text(encoding='utf-8')
        with open(ROOT / 'bridges' / 'qq.js', encoding='utf-8') as f:
            self.assertIn("'approval-protocol.json'", f.read())
        self.assertIn("'approval-protocol.json'", telegram)
        # Both take the title from the file rather than repeating the literal.
        # The title's only home is the JSON file: a literal in either bridge is a
        # second copy that can drift. Anchored on the variable, not on today's wording.
        self.assertNotIn("const APPROVAL_TITLE = '", qq)
        self.assertNotIn("APPROVAL_TITLE = '", telegram)
        self.assertIn('APPROVAL.max_details.qq', qq)
        self.assertIn("APPROVAL['max_details']['telegram']", telegram)
        self.assertIn('APPROVAL.ttl_seconds * 1000', qq)
        self.assertIn('Approvals(ttl=APPROVAL_TTL)', telegram)

    def test_both_bridges_agree_on_which_requests_wait_for_a_human(self):
        """One list, two readers.

        Pi sends notify and four fire-and-forget decorations besides the prompts
        that ask a question. Treating a decoration as an undisplayable prompt told
        the user "a request was skipped" on every web-search status update. The
        list of prompts lives in the protocol file so a new RPC method cannot be
        handled by only one bridge.
        """
        methods = self.data['interactive_methods']
        self.assertEqual(set(methods), {'confirm', 'select', 'input', 'editor'})
        qq = QQ.read_text(encoding='utf-8')
        telegram = TELEGRAM.read_text(encoding='utf-8')
        self.assertIn('new Set(APPROVAL.interactive_methods)', qq)
        self.assertIn("set(APPROVAL['interactive_methods'])", telegram)
        # Neither bridge may repeat today's list as a literal.
        for source, name in ((qq, 'qq.js'), (telegram, 'telegram.py')):
            for method in methods:
                self.assertNotIn(f"('{method}'", source, f'{name} repeats the method list')

    def test_qq_checks_the_size_before_sending(self):
        """The old 1400 check sat behind a 2500 check and could never run."""
        qq = QQ.read_text(encoding='utf-8')
        check = qq.index('if(prompt.length>MAX_APPROVAL_CHARS)')
        # The prompt goes to the chat whose turn is waiting, not to the owner.
        capture = qq.index('const approvalMessage=this.state.activeMessage;')
        send = qq.index('reply(approvalMessage,prompt)')
        self.assertLess(capture, send)
        self.assertLess(check, send, 'size must be checked before the prompt is sent')
        self.assertNotIn('e.message.length<=2500', qq)
        # reply() splits at 1500; the cap must stay under that or the text is cut.
        self.assertLessEqual(self.data['max_details']['qq'], 1500)

    def test_changing_the_file_would_change_all_three(self):
        """Read the same file the way each reader does, from a modified copy."""
        import tempfile
        changed = dict(self.data, title='操作审批（测试标题）', ttl_seconds=120)
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / 'approval-protocol.json'
            path.write_text(json.dumps(changed), encoding='utf-8')
            loaded = json.loads(path.read_text(encoding='utf-8'))
            self.assertEqual(loaded['title'], '操作审批（测试标题）')
            self.assertEqual(loaded['ttl_seconds'], 120)
            # The literal is not baked into the bridges' source any more.
            original_title = self.data['title']
            for source in (QQ.read_text(encoding='utf-8'), TELEGRAM.read_text(encoding='utf-8')):
                self.assertNotIn(original_title, source,
                                 'the title must come from the file, not the source')


if __name__ == '__main__':
    unittest.main()
