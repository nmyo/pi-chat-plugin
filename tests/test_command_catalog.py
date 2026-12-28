"""commands.json is the catalogue; the bridges and Pi must both follow it.

The bridges already derive their command list from the file, but Pi registers its
commands by hand in the extensions. Nothing compared the two, and they had
already drifted (the catalogue promised session cleanup that does not exist).
"""
import functools
import json
import re
import shutil
import subprocess
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
CATALOG = ROOT / 'commands.json'
EXTENSIONS = ROOT / 'extensions'


def catalog():
    return json.loads(CATALOG.read_text(encoding='utf-8'))


@functools.lru_cache(maxsize=1)
def registered_in_pi():
    """Install the extensions for real and record what they register.

    A regex over the source finds names inside conditions and dead branches that
    never run, so it cannot tell a registered command from a mentioned one.
    """
    node = shutil.which('node') or 'node'
    result = subprocess.run(
        [node, str(ROOT / 'tests' / 'registered_commands.mjs')],
        capture_output=True, text=True, timeout=120, check=True,
    )
    return set(json.loads(result.stdout))


class CommandCatalogTests(unittest.TestCase):
    def setUp(self):
        self.data = catalog()
        self.names = [c['name'] for c in self.data['commands']]

    def test_the_registration_capture_actually_found_commands(self):
        # Every comparison below is vacuous if the helper returned nothing.
        self.assertTrue(registered_in_pi(), 'no commands were captured from the extensions')

    def entries(self):
        return {c['name']: c for c in self.data['commands']}

    def test_each_command_names_its_owner(self):
        self.assertEqual(set(self.entries()), set(self.names))
        for entry in self.data['commands']:
            self.assertIn(entry.get('owner'), ('pi', 'bridge'), entry['name'])

    def test_every_pi_command_is_registered_in_pi(self):
        registered = registered_in_pi()
        for name, entry in self.entries().items():
            if entry['owner'] == 'pi':
                self.assertIn(name.lstrip('/'), registered, f'{name} is owned by pi but no extension registers it')

    def test_every_registered_command_is_in_the_catalogue(self):
        registered = registered_in_pi()
        for name in registered:
            self.assertEqual(self.entries().get('/' + name, {}).get('owner'), 'pi', f'/{name} is registered but not declared as a pi command')

    def test_bridge_commands_are_not_registered_in_pi(self):
        registered = registered_in_pi()
        for name, entry in self.entries().items():
            if entry['owner'] == 'bridge':
                self.assertNotIn(name.lstrip('/'), registered, f'{name} is a bridge command')

    def test_names_are_bare_and_unique(self):
        self.assertEqual(len(self.names), len(set(self.names)))
        for name in self.names:
            self.assertRegex(name, r'^/[a-z][a-z0-9_-]*$')

    def test_every_command_has_help_text(self):
        for entry in self.data['commands']:
            self.assertTrue(entry.get('help'), entry['name'])
            self.assertTrue(entry.get('menu'), entry['name'])

    def test_removed_commands_do_not_come_back(self):
        """/sessions listed session files on the host; it was removed on request."""
        self.assertNotIn('/sessions', self.names, 'the catalogue no longer offers it')
        source = (EXTENSIONS / 'session-manager.mjs').read_text(encoding='utf-8')
        self.assertNotIn('registerCommand("sessions"', source,
                         'and nothing registers a handler for it either')

    def test_bridges_derive_their_list_from_the_file(self):
        qq = (ROOT / 'bridges' / 'qq.js').read_text(encoding='utf-8')
        telegram = (ROOT / 'bridges' / 'telegram.py').read_text(encoding='utf-8')
        self.assertIn('commands.json', qq)
        self.assertIn('commands.json', telegram)
        # The help/menu text is derived from the file, never retyped per bridge:
        # a retyped list is what drifted before.
        # Matched as a complete quoted literal, not a substring: `重启服务` occurs
        # inside the unrelated sentence `正在重启服务，稍等十几秒。`, and a substring
        # check reads that as a retyped help line.
        for entry in self.data['commands']:
            for field in ('help', 'menu'):
                text = entry.get(field)
                if not text:
                    continue
                for quote in ("'", '"', '`'):
                    literal = f'{quote}{text}{quote}'
                    self.assertNotIn(literal, qq,
                                     f"{entry['name']} {field} is hardcoded in qq.js")
                    self.assertNotIn(literal, telegram,
                                     f"{entry['name']} {field} is hardcoded in telegram.py")

    def test_a_bridge_cannot_implement_a_command_the_catalog_hides(self):
        """The catalog decides what /help lists and what survives the unknown check.

        QQ implements /restart, but the catalog marked it Telegram-only, so QQ's
        /help omitted a command that works. A command a bridge actually handles must
        be declared for that bridge; otherwise the two disagree and the user never
        learns the feature exists.
        """
        qq = (ROOT / 'bridges' / 'qq.js').read_text(encoding='utf-8')
        telegram = (ROOT / 'bridges' / 'telegram.py').read_text(encoding='utf-8')
        by_name = {c['name']: c for c in self.data['commands']}
        for name in by_name:
            platforms = by_name[name].get('platforms', ['telegram', 'qq'])
            # A bridge-level command is dispatched by comparing the text, so the
            # literal is the evidence that the bridge handles it.
            for bridge, source in (('qq', qq), ('telegram', telegram)):
                handles = f"'{name}'" in source
                if handles:
                    self.assertIn(bridge, platforms,
                                  f"{name} is handled by {bridge} but not declared for it")

    def test_platform_only_commands_are_declared(self):
        for entry in self.data['commands']:
            if 'platforms' in entry:
                self.assertIsInstance(entry['platforms'], list)
                self.assertTrue(set(entry['platforms']) <= {'telegram', 'qq'}, entry['name'])


if __name__ == '__main__':
    unittest.main()
