"""docs/agent-setup.md is a contract, so the contract is checked.

That document tells an agent what the commands return, what the exit codes mean,
and which fields it can branch on. A documented field that the code never emits
is worse than no documentation: the agent reads `needs_human`, finds nothing, and
concludes it can proceed on its own.

These tests compare the document against the real CLI output rather than against
a second copy of the same assumptions.
"""
import json
import os
import re
import subprocess
import tempfile
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
DOC = ROOT / 'docs' / 'agent-setup.md'
CLI = ROOT / 'bridges' / 'cli.js'


class AgentSetupDoc(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.dir = Path(self.tmp.name)
        self.text = DOC.read_text(encoding='utf-8')
        self.env = {
            'PATH': os.environ.get('PATH', '/usr/bin:/bin'),
            'HOME': str(self.dir),
            'PI_PLATFORM_CONFIG': str(self.dir / 'platforms.json'),
            'PI_DEFAULTS_FILE': str(self.dir / 'pi-defaults.json'),
            'PI_BRIDGE_STATE_DIR': str(self.dir / 'state'),
        }

    def cli(self, *args):
        return subprocess.run(['node', str(CLI), *args], capture_output=True,
                              text=True, timeout=120, env=self.env, cwd=str(ROOT))

    def test_the_document_exists_and_is_linked_from_the_readme(self):
        self.assertTrue(DOC.exists())
        readme = (ROOT / 'README.md').read_text(encoding='utf-8')
        self.assertIn('agent-setup.md', readme,
                      'an agent has to be able to find this without being told')

    def test_every_documented_command_exists(self):
        commands = set(re.findall(r'bridges/cli\.js" ([a-z][a-z-]*)', self.text))
        self.assertGreater(len(commands), 2, 'the document should name its commands')
        help_text = self.cli('--help').stdout
        for command in commands:
            with self.subTest(command=command):
                self.assertIn(command, help_text,
                              f'docs/agent-setup.md documents `{command}` but --help omits it')

    def test_documented_json_fields_are_really_emitted(self):
        """Every field the document promises must appear in real output."""
        self.cli('init', '--json')
        doctor = json.loads(self.cli('doctor', '--json').stdout)
        for field in ('ok', 'blocking_ok', 'failed', 'blocking', 'needs_human', 'items'):
            with self.subTest(field=field):
                self.assertIn(field, doctor,
                              f'docs/agent-setup.md documents `{field}` but doctor omits it')
                self.assertIn(f'"{field}"', self.text)

        item_keys = set()
        for item in doctor['items']:
            item_keys |= set(item)
        for key in ('id', 'ok', 'detail'):
            self.assertIn(key, item_keys)
        # `fix` is documented as present on every failure; check on a host that
        # actually has one.
        failed = [item for item in doctor['items'] if not item['ok']]
        self.assertTrue(failed, 'the fixture host should have failures')
        for item in failed:
            self.assertIn('fix', item, 'every failing item must carry a next step')

    def test_selftest_fields_are_really_emitted(self):
        result = self.cli('selftest', '--json', '--platform', 'telegram', '--timeout', '3')
        payload = json.loads(result.stdout)
        self.assertIn('ok', payload)
        self.assertIn('platforms', payload)
        entry = payload['platforms'][0]
        for key in ('platform', 'started', 'reason'):
            self.assertIn(key, entry, f'docs/agent-setup.md documents `{key}`')
        self.assertIn('stderr', entry, 'the bridge explanation must be carried through')

    def test_documented_exit_codes_are_the_only_ones(self):
        self.assertIn('`0` 成功 / `1` 有问题', self.text)
        for args in (('doctor', '--json'), ('selftest', '--json', '--timeout', '3'),
                     ('init', '--json'), ('nonsense',), ('doctor', '--bogus')):
            with self.subTest(args=args):
                code = self.cli(*args).returncode
                self.assertIn(code, (0, 1), f'{args} returned {code}; the document allows 0 and 1')

    def test_documented_environment_variables_are_honoured(self):
        for name in re.findall(r'\| `(PI_[A-Z_]+)` \|', self.text):
            with self.subTest(variable=name):
                # The variable must at least be read by the code somewhere.
                sources = '\n'.join(p.read_text(encoding='utf-8', errors='ignore')
                                    for p in (ROOT / 'lib').glob('*.js'))
                sources += '\n'.join(p.read_text(encoding='utf-8', errors='ignore')
                                     for p in (ROOT / 'bridges').glob('*.js'))
                sources += '\n'.join(p.read_text(encoding='utf-8', errors='ignore')
                                     for p in (ROOT / 'bridges').glob('*.py'))
                sources += '\n'.join(p.read_text(encoding='utf-8', errors='ignore')
                                     for p in (ROOT / 'lib').glob('*.py'))
                self.assertIn(name, sources, f'{name} is documented but never read')

    def test_it_says_which_steps_need_a_human(self):
        """The handover boundary is the whole point of the document."""
        self.assertIn('needs_human', self.text)
        self.assertIn('BotFather', self.text)
        self.assertIn('sudo', self.text)
        self.assertIn('白名单', self.text)

    def test_it_warns_against_the_mistakes_it_exists_to_prevent(self):
        self.assertIn('别把 `ok: false` 说成', self.text)
        self.assertIn('别把凭据内容打印', self.text)
        self.assertIn('别在 `selftest` 通过后就断言', self.text)


if __name__ == '__main__':
    unittest.main()


class PackageManifest(unittest.TestCase):
    """`pi install` loads only what the manifest declares.

    A local directory install discovers extensions by convention, so a manifest
    that forgets one still works there and fails only for npm and git installs —
    the two ways an agent is told to install. The manifest therefore has to be
    checked against the directory, not against a copy of the list.
    """

    def setUp(self):
        self.package = json.loads((ROOT / 'package.json').read_text(encoding='utf-8'))

    def test_every_declared_extension_exports_a_factory(self):
        """A declared extension must be loadable on its own.

        Pi loads each entry in `pi.extensions` as a factory; internal modules
        must not be declared as standalone extensions.
        """
        for entry in self.package['pi']['extensions']:
            with self.subTest(extension=entry):
                lines = (ROOT / entry).read_text(encoding='utf-8').splitlines()
                has_factory = any(line.startswith('export default') for line in lines)
                self.assertTrue(has_factory,
                                f'{entry} is declared in pi.extensions but has no default export')

    def test_a_registered_submodule_is_not_declared_as_an_extension(self):
        """The other half of the same rule."""
        declared = {Path(entry).name for entry in self.package['pi']['extensions']}
        for path in (ROOT / 'extensions').glob('*.mjs'):
            if path.name in declared:
                continue
            lines = path.read_text(encoding='utf-8').splitlines()
            has_factory = any(line.startswith('export default') for line in lines)
            self.assertFalse(has_factory,
                             f'{path.name} exports a factory but is not declared, '
                             'so an npm or git install would skip it')

    def test_every_declared_extension_exists(self):
        for entry in self.package['pi']['extensions']:
            with self.subTest(extension=entry):
                self.assertTrue((ROOT / entry).exists(), f'{entry} is declared but missing')

    def test_published_guides_exist_and_are_linked_from_readme(self):
        guides = {'HARDENING.md', 'docs/usage.md', 'docs/deployment.md',
                  'docs/features.md', 'docs/agent-setup.md'}
        published = {name for name in self.package['files'] if name.endswith('.md')}
        self.assertEqual(published, guides | {'README.md'})
        readme = (ROOT / 'README.md').read_text(encoding='utf-8')
        for guide in guides:
            with self.subTest(guide=guide):
                self.assertTrue((ROOT / guide).is_file())
                self.assertIn(f']({guide})', readme)

    def test_it_is_discoverable_as_a_pi_package(self):
        self.assertIn('pi-package', self.package['keywords'])

    def test_npm_test_runs_from_an_installed_copy(self):
        """`npm test` must not point at a file the package does not ship.

        `scripts.test` used to be `./check.sh`, which is in `.npmignore`; installing
        the tarball and running `npm test` failed with 127 and "check.sh: not found".
        The command has to resolve inside the published file list, and the CLI
        `check` already means the right thing in both places.
        """
        script = self.package['scripts']['test']
        self.assertIn('cli.js', script, 'npm test must go through the packaged CLI')
        self.assertNotIn('check.sh', script,
                         'check.sh is not published, so npm test cannot call it')
        self.assertTrue((ROOT / 'bridges' / 'cli.js').exists())
