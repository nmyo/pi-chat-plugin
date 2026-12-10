"""Pi builtin commands answered from chat: the routing table, and both copies of it.

Pi's terminal dispatches /thinking, /name itself; over RPC it would not.
shared/builtin-commands.json decides, per Pi command, whether the bridge runs the same
job over RPC or answers that only the host terminal can do it. That decision is written
twice (lib/builtin_command.py for Telegram, lib/builtin-command.js for QQ/Weixin), so
this file holds both copies to the same answers.
"""
import json
import os
import subprocess
import sys
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT))

from lib import builtin_command  # noqa: E402

REPLIES = json.loads((ROOT / 'shared' / 'replies.json').read_text(encoding='utf-8'))

# One canned answer per RPC command the routes use. Both languages read this, so a
# difference in the output is a difference in the rule, not in the fixture.
ANSWERS = {
    'get_state': {'success': True, 'data': {'sessionName': '归档', 'thinkingLevel': 'medium',
                                            'sessionFile': '/root/.pi/sessions/a.jsonl'}},
    'get_available_thinking_levels': {'success': True, 'data': {'levels': ['off', 'low', 'medium', 'high']}},
    'set_thinking_level': {'success': True},
    'set_session_name': {'success': True},
}
TEXTS = ['/compact', '/compact 只看结论', '/session', '/session 多余', '/thinking', '/thinking high',
         '/thinking weird', '/name', '/name 归档', '/clone', '/export', '/export /tmp/x.html',
         '/quit', '/modelling', '/var/log 是什么']


class FakeChild:
    def __init__(self, answers=None):
        self.answers = ANSWERS if answers is None else answers
        self.calls = []

    def __call__(self, payload):
        self.calls.append(payload)
        return self.answers.get(payload['type'], {'success': True})


class RoutingTable(unittest.TestCase):
    def test_the_table_names_every_pi_command_once(self):
        names = [command['name'] for command in builtin_command.TABLE]
        self.assertEqual(len(names), len(set(names)), 'no duplicate entries')
        self.assertGreaterEqual(len(names), 20, 'the whole builtin list is listed')

    def test_every_route_is_one_the_bridge_implements(self):
        routes = {command['route'] for command in builtin_command.TABLE}
        self.assertLessEqual(routes, {None, 'new', 'model', 'reload', 'thinking', 'name'})

    def test_only_a_bare_command_word_is_a_command(self):
        self.assertIsNone(builtin_command.route('/modelling'), 'a longer word is not /model')
        self.assertIsNone(builtin_command.route('/var/log 是什么'), 'a pasted path is not a command')
        self.assertIsNone(builtin_command.route('随便聊聊'))
        route = builtin_command.route('/name 归档')
        self.assertEqual((route['name'], route['argument'], route['action']),
                         ('name', '归档', 'name'))

    def test_help_lists_the_commands_chat_can_run(self):
        lines = builtin_command.help_lines()
        self.assertEqual([line.split()[0] for line in lines], ['/thinking', '/name'],
                         'help advertises exactly the routed commands')
        for name in ('/compact', '/session', '/clone', '/export', '/quit'):
            self.assertNotIn(name, [line.split()[0] for line in lines],
                             f'{name} only works on the host, so it is not advertised')
        self.assertNotIn('/quit', ' '.join(lines), 'the commands that do not work here are not advertised')


class Answers(unittest.TestCase):
    def answer(self, text, answers=None):
        child = FakeChild(answers)
        route = builtin_command.route(text)
        self.assertIsNotNone(route, text)
        return builtin_command.answer(REPLIES, route, child), child

    def test_a_terminal_only_command_says_so_without_touching_the_child(self):
        text, child = self.answer('/quit')
        self.assertEqual(text, REPLIES['builtin_terminal_only'].replace('{command}', '/quit'))
        self.assertEqual(child.calls, [], 'nothing is asked of the child')

    def test_compaction_is_left_to_the_terminal(self):
        # Not routed on purpose: it spends a model turn, and the message says where it
        # does work rather than pretending chat can do it.
        text, child = self.answer('/compact 只看结论')
        self.assertEqual(text, REPLIES['builtin_terminal_only'].replace('{command}', '/compact'))
        self.assertEqual(child.calls, [])

    def test_a_failed_command_names_the_reason(self):
        text, _ = self.answer('/name 归档', {'set_session_name': {'success': False, 'error': 'name too long'}})
        self.assertEqual(text, REPLIES['builtin_failed'].replace('{command}', '/name')
                         .replace('{error}', 'name too long'))

    def test_a_dead_child_is_reported_as_such(self):
        route = builtin_command.route('/thinking')
        self.assertEqual(builtin_command.answer(REPLIES, route, lambda payload: None),
                         REPLIES['backend_down'])

    def test_the_unrouted_commands_answer_without_asking_the_child(self):
        # One rule covers the whole terminal-only group, so a route cannot be widened
        # back in without this failing.
        for text in ('/session', '/session 多余', '/clone', '/export', '/export /tmp/x.html',
                     '/compact', '/quit'):
            command = text.split()[0]
            answer, child = self.answer(text)
            self.assertEqual(child.calls, [], f'{text} asks nothing of the child')
            self.assertEqual(answer, REPLIES['builtin_terminal_only'].replace('{command}', command))

    def test_thinking_reads_then_writes(self):
        read, child = self.answer('/thinking')
        self.assertEqual([call['type'] for call in child.calls],
                         ['get_available_thinking_levels', 'get_state'])
        self.assertIn('medium', read)
        self.assertIn('high', read, 'the levels a user can pick are listed')
        written, child = self.answer('/thinking high')
        self.assertEqual(child.calls, [{'type': 'get_available_thinking_levels'},
                                       {'type': 'set_thinking_level', 'level': 'high'}])
        self.assertEqual(written, REPLIES['builtin_thinking_set'].replace('{level}', 'high'))

    def test_an_unknown_level_is_refused_instead_of_clamped(self):
        # The child clamps, so asking it to set 'weird' would silently pick another
        # level: the refusal has to happen before the call.
        text, child = self.answer('/thinking weird')
        self.assertEqual(child.calls, [{'type': 'get_available_thinking_levels'}])
        self.assertIn('weird', text)
        self.assertIn('high', text)

    def test_name_reads_and_writes(self):
        read, child = self.answer('/name')
        self.assertEqual(child.calls, [{'type': 'get_state'}])
        self.assertIn('归档', read)
        written, child = self.answer('/name 新名字')
        self.assertEqual(child.calls, [{'type': 'set_session_name', 'name': '新名字'}])
        self.assertEqual(written, REPLIES['builtin_name_set'].replace('{name}', '新名字'))



# What the JS copy has to reproduce, one entry per text: the route it picks, the
# sentence it sends back, and every RPC payload (plus the wait it asks for) on the way.
SCRIPT = """
const b = require('./lib/builtin-command');
const replies = require('./shared/replies.json');
const answers = @ANSWERS@;
const texts = @TEXTS@;
(async () => {
  const out = {};
  for (const text of texts) {
    const route = b.route(text);
    if (route === null) { out[text] = null; continue; }
    const calls = [];
    const call = payload => {
      calls.push(payload);
      return answers[payload.type] || {success: true};
    };
    out[text] = {route, answer: await b.answer({replies, route, call}), calls};
  }
  console.log(JSON.stringify(out));
})();
"""


class BothLanguagesAgree(unittest.TestCase):
    def test_the_two_copies_route_and_answer_the_same(self):
        """A second copy of one rule is only safe while both copies answer the same."""
        python = {}
        for text in TEXTS:
            route = builtin_command.route(text)
            child = FakeChild()
            python[text] = None if route is None else {
                'route': route,
                'answer': builtin_command.answer(REPLIES, route, child),
                'calls': child.calls,
            }
        script = SCRIPT.replace('@ANSWERS@', json.dumps(ANSWERS)) \
                       .replace('@TEXTS@', json.dumps(TEXTS))
        env = {k: v for k, v in os.environ.items() if not k.startswith('PI_')}
        result = subprocess.run(['node', '-e', script], cwd=ROOT, env=env,
                                capture_output=True, text=True, check=True, timeout=60)
        self.assertEqual(json.loads(result.stdout), python)


if __name__ == '__main__':
    unittest.main()
