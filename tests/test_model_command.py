"""/model is one rule written twice; both copies are checked, and they must agree.

The bridge cannot ask Pi to run its /model: that command is an interactive-mode
selector, so the same job is two RPC commands (`get_available_models`, `set_model`).
Everything that turns those answers into a sentence lives in lib/model_command.py for
Telegram and lib/model-command.js for QQ/Weixin.
"""
import json
import os
import subprocess
import sys
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT))

from lib import model_command  # noqa: E402

REPLIES = json.loads((ROOT / 'shared' / 'replies.json').read_text(encoding='utf-8'))
MODELS = [
    {'provider': 'ccproxy', 'id': 'deepseek/deepseek-v4.1-flash'},
    {'provider': 'ccproxy', 'id': 'deepseek/deepseek-v4.1-pro'},
    {'provider': 'other', 'id': 'm3', 'name': 'Model Three'},
]


class ModelCommandTests(unittest.TestCase):
    def setUp(self):
        self.calls = []
        # Every case below starts with no configured endpoint: nothing to probe, so
        # nothing is trusted wrongly.
        self._previous = os.environ.pop('PI_MODEL_ENDPOINTS', None)

    def tearDown(self):
        if self._previous is not None:
            os.environ['PI_MODEL_ENDPOINTS'] = self._previous
        else:
            os.environ.pop('PI_MODEL_ENDPOINTS', None)

    def answer(self, argument='', models=MODELS, current=MODELS[0], event=None):
        def set_model(provider, model_id):
            self.calls.append((provider, model_id))
            return event if event is not None else {'success': True}
        return model_command.answer(REPLIES, (current, models), argument, set_model)

    def test_bare_lists_current_model_and_every_index(self):
        text = self.answer('')
        self.assertIn('当前模型：ccproxy/deepseek/deepseek-v4.1-flash', text)
        self.assertIn('2. ccproxy/deepseek/deepseek-v4.1-pro', text)
        self.assertIn('3. other/m3（Model Three）', text, 'a display name is shown when it differs')
        self.assertIn('/model <编号>', text, 'says how to switch')
        self.assertEqual(self.calls, [], 'listing must not switch anything')

    def test_a_number_switches(self):
        text = self.answer('2')
        self.assertEqual(self.calls, [('ccproxy', 'deepseek/deepseek-v4.1-pro')])
        self.assertIn('已切换到 ccproxy/deepseek/deepseek-v4.1-pro', text)

    def test_a_model_id_switches_without_splitting_on_the_slash(self):
        # The id itself contains a slash, so the argument is matched against the list
        # instead of being parsed into provider and model.
        self.answer('deepseek/deepseek-v4.1-pro')
        self.assertEqual(self.calls, [('ccproxy', 'deepseek/deepseek-v4.1-pro')])

    def test_provider_slash_id_and_bare_id_both_work(self):
        self.answer('other/m3')
        self.assertEqual(self.calls, [('other', 'm3')])

    def test_an_unknown_argument_is_refused_before_the_switch(self):
        text = self.answer('99')
        self.assertEqual(text, REPLIES['model_unknown'])
        self.assertEqual(self.calls, [])
        self.assertEqual(self.answer('abc'), REPLIES['model_unknown'])
        self.assertEqual(self.calls, [])

    def test_an_unreachable_endpoint_is_refused_before_the_switch(self):
        os.environ['PI_MODEL_ENDPOINTS'] = json.dumps({'other': 'http://127.0.0.1:1/v1'})
        text = self.answer('3')
        self.assertIn('无法连接服务', text)
        self.assertEqual(self.calls, [], 'recording a choice that cannot answer would fail later')

    def test_a_provider_without_a_configured_endpoint_is_trusted(self):
        os.environ['PI_MODEL_ENDPOINTS'] = json.dumps({'other': 'http://127.0.0.1:1/v1'})
        text = self.answer('1')
        self.assertIn('已切换', text, 'built-in providers are not probed')

    def test_a_child_without_a_model_names_nothing_rather_than_a_placeholder(self):
        # Pi answers get_state with provider/id "unknown" when nothing is configured;
        # reporting that as a model name would be worse than saying 未知.
        text = self.answer('', current={'provider': 'unknown', 'id': 'unknown'})
        self.assertIn('当前模型：未知', text)

    def test_no_models_is_its_own_answer(self):
        self.assertEqual(self.answer('', models=[]), REPLIES['model_empty'])
        self.assertEqual(self.calls, [])

    def test_a_refused_switch_names_the_reason(self):
        text = self.answer('2', event={'success': False, 'error': 'No API key for ccproxy/x'})
        self.assertIn('No API key', text)
        self.assertEqual(self.calls, [('ccproxy', 'deepseek/deepseek-v4.1-pro')])

    def test_the_two_languages_agree(self):
        """A second copy of one rule is only safe while both copies answer the same."""
        script = (
            "const m=require('./lib/model-command');"
            f"const models={json.dumps(MODELS)};"
            "console.log(JSON.stringify({listing:m.listing(models),label:m.label(models[2]),placeholder:m.label({provider:'unknown',id:'unknown'}),"
            "picks:['1','3','deepseek/deepseek-v4.1-pro','other/m3','99','abc'].map(a=>{"
            "const p=m.pick(models,a);return p?p.provider+'/'+p.id:null;})}));"
        )
        env = {k: v for k, v in os.environ.items() if not k.startswith('PI_')}
        result = subprocess.run(['node', '-e', script], cwd=ROOT, env=env,
                                capture_output=True, text=True, check=True, timeout=60)
        actual = json.loads(result.stdout)
        self.assertEqual(actual['listing'], model_command.listing(MODELS))
        self.assertEqual(actual['label'], model_command.label(MODELS[2]))
        self.assertEqual(actual['placeholder'], '未知')
        for model in (None, {'provider': 'unknown', 'id': 'unknown'}, {'provider': 'p'}):
            self.assertEqual(model_command.label(model), '未知', 'both copies name the same absence')
        self.assertEqual(actual['picks'], [
            (lambda model: f"{model['provider']}/{model['id']}" if model else None)(model_command.pick(MODELS, argument))
            for argument in ['1', '3', 'deepseek/deepseek-v4.1-pro', 'other/m3', '99', 'abc']
        ])


if __name__ == '__main__':
    unittest.main()
