"""Guards the consolidation: both bridges must use one catalog, one status report
and one Telegram send path, and the memory/session commands must stay registered.

These are source-level contracts. They do not start either gateway.
"""
import json
import subprocess
import unittest
from pathlib import Path


ROOT = Path(__file__).resolve().parent.parent
BRIDGE_TELEGRAM = 'bridges/telegram.py'
BRIDGE_QQ = 'bridges/qq.js'
BRIDGE_NOTIFY = 'bridges/notify.py'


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

    def test_telegram_send_path_is_shared(self):
        notify = read(BRIDGE_NOTIFY)
        self.assertIn('from shared.telegram_api import send_message', notify)
        self.assertNotIn('api.telegram.org', notify)
        bridge = read(BRIDGE_TELEGRAM)
        self.assertIn('telegram_api.send_message(text, USER_ID)', bridge)
        self.assertNotIn('def api(method, data):', bridge)

    def test_memory_and_session_commands_are_registered(self):
        # Memory behaviour lives in its own module; the session manager only wires it
        # in, so this asserts the split rather than one file having everything.
        memory = read('extensions/memory.ts')
        for command in ['remember', 'memory', 'forget']:
            self.assertIn(f'pi.registerCommand("{command}"', memory)
        source = read('extensions/session-manager.ts')
        self.assertIn('pi.registerCommand("new"', source)
        self.assertIn('registerMemoryCommands(pi)', source)
        self.assertNotIn('pi.registerCommand("remember"', source)
        # Memory is injected every turn, so deleting an entry takes effect at once.
        self.assertIn('memoryBlock()', source)
        self.assertIn('before_agent_start', source)
        # Injection must go through the system prompt only. Returning a message
        # stores a copy in the session, where it survives /forget and repeats
        # once per turn.
        handler = source[source.index('before_agent_start'):source.index('pi.on("model_select"')]
        self.assertNotIn('customType', handler)
        self.assertNotIn('message:', handler)
        # The new-session confirmation must come from the replacement context.
        self.assertIn('withSession: async (next)', source)

    def test_status_report_runs_and_has_expected_shape(self):
        result = subprocess.run(['python3', str(ROOT / 'shared' / 'status.py')], capture_output=True, text=True, check=True)
        for line in ['系统负载', 'CPU 逻辑核心数', '内存已用', 'Swap 已用', '根目录硬盘已用']:
            self.assertIn(line, result.stdout)


if __name__ == '__main__':
    unittest.main()
