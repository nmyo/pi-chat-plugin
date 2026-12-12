"""`docs/features.md` must describe the system that actually exists.

A feature list is the first thing to go stale: code gains an option, the prose does
not, and the document starts describing a program nobody is running. These checks
are deliberately blunt -- they tie the document to files that exist and to facts the
code can be asked about -- so the failure is a red test rather than a wrong answer
given to a user who read the docs.
"""
import json
import re
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
FEATURES = ROOT / 'docs' / 'features.md'


class FeaturesDocument(unittest.TestCase):
    def setUp(self):
        self.text = FEATURES.read_text(encoding='utf-8')

    # -- structure ---------------------------------------------------------

    def test_the_document_exists_and_has_sections(self):
        self.assertTrue(FEATURES.exists())
        self.assertIn('# 功能清单', self.text)
        # Numbered feature sections are what other docs link to.
        self.assertGreaterEqual(len(re.findall(r'^## \d+\. ', self.text, re.M)), 10)

    def test_it_declares_itself_the_single_source(self):
        """The whole point is that there is one list, not one per document."""
        self.assertIn('唯一真相源', self.text)
        self.assertIn('维护规则', self.text)

    def test_it_states_what_is_not_implemented(self):
        """Naming the gaps stops them being re-reported as bugs."""
        self.assertIn('尚未实现', self.text)

    # -- the tests it claims exist -----------------------------------------

    def test_every_test_file_it_names_exists(self):
        """A 'covered by' pointer to a deleted test is worse than no pointer."""
        named = set(re.findall(r'tests/([A-Za-z0-9_]+\.(?:py|js|mjs))(?!\w)', self.text))
        self.assertGreater(len(named), 10, 'the document should name its tests')
        for name in sorted(named):
            path = ROOT / 'tests' / name
            self.assertTrue(path.exists(), f'docs/features.md names a missing test: {name}')

    def test_every_test_class_it_names_exists(self):
        """`file.py::test_name` must resolve to a real method, not a remembered one."""
        refs = re.findall(r'tests/([A-Za-z0-9_]+\.py)::([A-Za-z0-9_]+)', self.text)
        self.assertGreater(len(refs), 0, 'the document should cite specific cases')
        for filename, test_name in refs:
            source = (ROOT / 'tests' / filename).read_text(encoding='utf-8')
            self.assertIn(f'def {test_name}(', source,
                          f'docs/features.md cites a missing case: {filename}::{test_name}')

    # -- the facts it can be checked against -------------------------------

    def test_the_attachment_limit_matches_the_code(self):
        """The 5G figure survived in three documents after the code moved to 20MB.

        Read from the bridge rather than restated, so this cannot drift again.
        """
        source = (ROOT / 'bridges' / 'telegram.py').read_text(encoding='utf-8')
        limit = re.search(r'BOT_API_MAX_BYTES = (\d+) \* 1024 \* 1024', source)
        self.assertIsNotNone(limit, 'the Telegram limit should be a named constant')
        mb = int(limit.group(1))
        self.assertIn(f'Telegram **{mb}MB**', self.text)

    def test_every_catalog_command_is_documented(self):
        """A command missing here is a feature users cannot discover from the docs."""
        catalog = json.loads((ROOT / 'commands.json').read_text(encoding='utf-8'))
        for entry in catalog['commands']:
            self.assertIn(entry['name'], self.text,
                          f"{entry['name']} is missing from docs/features.md")

    def test_the_shared_data_files_it_names_exist(self):
        for name in re.findall(r'`(shared/[a-z-]+\.(?:json|py))`', self.text):
            self.assertTrue((ROOT / name).exists(), f'features.md names a missing file: {name}')


class OtherDocumentsAgree(unittest.TestCase):
    """The stale 5G figure was duplicated across README, usage and features."""

    def test_no_document_still_promises_a_5g_telegram_limit(self):
        for name in ('README.md', 'docs/usage.md', 'docs/features.md', 'docs/deployment.md'):
            path = ROOT / name
            if not path.exists():
                continue
            text = path.read_text(encoding='utf-8')
            # QQ's 5G cap is real; the error is attributing it to Telegram. Per line,
            # and only when Telegram is bounded by 5G rather than merely mentioned
            # beside QQ's figure in the same sentence.
            for line in text.splitlines():
                if '5G' not in line or 'Telegram' not in line:
                    continue
                telegram_part = re.split(r'QQ', line)[0]
                self.assertNotIn('5G', telegram_part,
                                 f'{name} still gives Telegram a 5G limit: {line.strip()}')

    def test_the_readme_points_at_the_feature_list(self):
        readme = (ROOT / 'README.md').read_text(encoding='utf-8')
        self.assertIn('docs/features.md', readme)


if __name__ == '__main__':
    unittest.main()
