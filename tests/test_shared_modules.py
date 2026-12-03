"""Guards the consolidations that have no behavioural test: one catalog, one
status report, one schedule pattern.

Only cross-file contracts live here. Assertions that a command is registered, or
that a value reaches the model, are covered by running the extension and the
gateway (tests/test_extension_wiring.mjs, tests/test_notify.py), because reading
the source for a call cannot tell a live call from a dead one.
"""
import json
import subprocess
import unittest
from pathlib import Path


ROOT = Path(__file__).resolve().parent.parent
BRIDGE_TELEGRAM = 'bridges/telegram.py'
BRIDGE_QQ = 'bridges/qq.js'


def read(name):
    return (ROOT / name).read_text(encoding='utf-8')


class SharedSourcesTests(unittest.TestCase):
    def test_command_catalog_is_the_single_source(self):
        catalog = json.loads(read('commands.json'))
        names = [c['name'] for c in catalog['commands']]
        self.assertEqual(len(names), len(set(names)), 'command names are unique')
        for required in ['/start', '/help', '/status', '/restart', '/sessions',
                         '/aimodel', '/schedule', '/new', '/remember', '/memory', '/forget']:
            self.assertIn(required, names)
        # Neither bridge may hard-code its own list again.
        self.assertIn("commands.json", read(BRIDGE_TELEGRAM))
        self.assertIn("commands.json", read(BRIDGE_QQ))

    def test_schedule_phrase_pattern_is_shared(self):
        catalog = json.loads(read('commands.json'))
        self.assertIn('schedule_pattern', catalog)
        self.assertIn("CATALOG['schedule_pattern']", read(BRIDGE_TELEGRAM))

    def test_status_has_one_implementation(self):
        source = read(BRIDGE_TELEGRAM)
        self.assertIn('from shared.status import status_text as system_status', source)
        self.assertNotIn('def system_status(', source)
        qq = read(BRIDGE_QQ)
        self.assertIn("'status.py'", qq)
        self.assertNotIn('/proc/meminfo', qq)

    def test_status_report_runs_and_has_expected_shape(self):
        result = subprocess.run(['python3', str(ROOT / 'shared' / 'status.py')], capture_output=True, text=True, check=True)
        for line in ['系统负载', 'CPU 逻辑核心数', '内存已用', 'Swap 已用', '根目录硬盘已用']:
            self.assertIn(line, result.stdout)


if __name__ == '__main__':
    unittest.main()
