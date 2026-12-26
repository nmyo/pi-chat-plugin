"""Model sync keeps worker configs aligned with the terminal Pi models.json.

The sync helper runs from a root-owned systemd oneshot unit. These tests use a
fake chown and fake systemctl so they never touch host files or services.
"""
import copy
import json
import stat
import sys
import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT))

from bridges import model_sync  # noqa: E402

SECRET = 'sk-test-upstream-key-do-not-leak'
PROVIDER = 'rain'


class ModelSyncTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.base = Path(self.tmp.name)
        self.source = self.base / 'models.json'
        self.config = self.base / 'platforms.json'
        self.state_dir = self.base / 'bridge-state'
        self.state_dir.mkdir()
        self.workers = {}
        self.platforms = {}
        for index, (name, uid, gid) in enumerate((
                ('telegram', 998, 997),
                ('qq', 997, 996),
                ('weixin', 996, 995),
        )):
            agent_dir = self.base / f'{name}-agent'
            agent_dir.mkdir()
            self.workers[name] = agent_dir
            self.platforms[name] = {
                'worker': {
                    'uid': uid,
                    'gid': gid,
                    'work_dir': str(self.base / f'{name}-work'),
                    'agent_dir': str(agent_dir),
                },
                'session_dir': str(self.base / f'{name}-sessions'),
            }
        self.source_data = {
            'providers': {
                PROVIDER: {
                    'api': 'openai-completions',
                    'baseUrl': 'https://upstream.example/v1',
                    'apiKey': SECRET,
                    'models': [
                        {
                            'id': 'deepseek-v4.1-flash-1214',
                            'name': 'DeepSeek V4.1 Flash',
                            'reasoning': True,
                            'input': ['text', 'image'],
                            'contextWindow': 128000,
                        },
                        {'id': 'backup-model'},
                    ],
                },
            },
        }
        self.write_source()
        self.write_config()
        self.env = {
            'PI_MODEL_SYNC_SOURCE': str(self.source),
            'PI_MODEL_SYNC_PLATFORM_CONFIG': str(self.config),
            'PI_BRIDGE_STATE_DIR': str(self.state_dir),
        }
        self.calls = []
        self.chown_calls = []

        def fake_run(command, check=False):
            self.calls.append(list(command))
            return SimpleNamespace(returncode=0)

        def fake_chown(path, uid, gid):
            self.chown_calls.append((str(path), uid, gid))

        self.fake_run = fake_run
        self.fake_chown = fake_chown

    def write_source(self, data=None):
        self.source.write_text(
            json.dumps(self.source_data if data is None else data, ensure_ascii=False),
            encoding='utf-8',
        )

    def write_config(self, data=None):
        self.config.write_text(
            json.dumps({'common': {'worker': None}, **self.platforms}
                       if data is None else data, ensure_ascii=False),
            encoding='utf-8',
        )

    def sync(self, env=None):
        return model_sync.sync(
            env=self.env if env is None else env,
            run=self.fake_run,
            chown=self.fake_chown,
        )

    def read_json(self, path):
        return json.loads(Path(path).read_text(encoding='utf-8'))

    # -- happy paths -------------------------------------------------------

    def test_relay_mode_syncs_workers_and_state_without_upstream_key(self):
        for name in self.workers:
            (self.workers[name] / 'model-state.json').write_text(
                json.dumps({'provider': 'old', 'model': 'old-model'}),
                encoding='utf-8',
            )
        (self.state_dir / 'model-state.json').write_text(
            json.dumps({'provider': 'old', 'model': 'old-model'}),
            encoding='utf-8',
        )
        env = dict(self.env, PI_MODEL_SYNC_RELAY_URL='http://127.0.0.1:18763/v1',
                   PI_MODEL_SYNC_EXTRA_RESTART_UNITS='pi-model-proxy.service, pi-extra.service')

        result = self.sync(env)

        self.assertEqual(result['provider'], PROVIDER)
        self.assertEqual(result['models'],
                         ['deepseek-v4.1-flash-1214', 'backup-model'])
        self.assertEqual(result['relay'], 'http://127.0.0.1:18763/v1')
        self.assertEqual(result['bridge_state_changed'], True)
        self.assertEqual(result['restart_units'], [
            'pi-model-proxy.service', 'pi-extra.service',
            'pi-telegram.service', 'pi-qq.service', 'pi-weixin.service',
        ])
        self.assertEqual(self.calls, [[
            'systemctl', 'try-restart', '--no-block',
            'pi-model-proxy.service', 'pi-extra.service',
            'pi-telegram.service', 'pi-qq.service', 'pi-weixin.service',
        ]])
        for name, agent_dir in self.workers.items():
            with self.subTest(platform=name):
                models_path = agent_dir / 'models.json'
                raw = models_path.read_text(encoding='utf-8')
                self.assertNotIn(SECRET, raw)
                self.assertEqual(stat.S_IMODE(models_path.stat().st_mode), 0o600)
                data = self.read_json(models_path)
                self.assertEqual(list(data['providers']), [PROVIDER])
                spec = data['providers'][PROVIDER]
                self.assertEqual(spec['api'], 'openai-completions')
                self.assertEqual(spec['baseUrl'], 'http://127.0.0.1:18763/v1')
                self.assertEqual(spec['apiKey'], 'local-relay')
                self.assertEqual(spec['models'],
                                 self.source_data['providers'][PROVIDER]['models'])
                self.assertEqual(spec['models'][0]['input'], ['text', 'image'])
                state = self.read_json(agent_dir / 'model-state.json')
                self.assertEqual(state['provider'], PROVIDER)
                self.assertEqual(state['model'], 'deepseek-v4.1-flash-1214')
                self.assertTrue(state['updatedAt'].endswith('Z'))
                chowned = [(Path(p), u, g) for p, u, g in self.chown_calls
                           if Path(p).parent == agent_dir]
                self.assertGreaterEqual(len(chowned), 2)
                self.assertTrue(all(
                    u == self.platforms[name]['worker']['uid']
                    and g == self.platforms[name]['worker']['gid']
                    for _, u, g in chowned
                ))
                self.assertTrue(all(
                    path.name.startswith('.pi-model-sync-') for path, _, _ in chowned
                ))
        bridge_state = self.read_json(self.state_dir / 'model-state.json')
        self.assertEqual(bridge_state['provider'], PROVIDER)
        self.assertEqual(bridge_state['model'], 'deepseek-v4.1-flash-1214')

    def test_passthrough_without_relay_keeps_provider_config(self):
        for name in self.workers:
            (self.workers[name] / 'model-state.json').write_text(
                json.dumps({
                    'provider': PROVIDER,
                    'model': 'backup-model',
                    'updatedAt': 'keep-me',
                }),
                encoding='utf-8',
            )
        (self.state_dir / 'model-state.json').write_text(
            json.dumps({
                'provider': PROVIDER,
                'model': 'backup-model',
                'updatedAt': 'keep-me',
            }),
            encoding='utf-8',
        )

        result = self.sync()

        self.assertIsNone(result['relay'])
        self.assertEqual(result['bridge_state_changed'], False)
        self.assertEqual(self.read_json(self.state_dir / 'model-state.json')['updatedAt'],
                         'keep-me')
        self.assertEqual(result['restart_units'], [
            'pi-telegram.service', 'pi-qq.service', 'pi-weixin.service',
        ])
        for name, agent_dir in self.workers.items():
            with self.subTest(platform=name):
                self.assertEqual(result['platforms'][
                    ['telegram', 'qq', 'weixin'].index(name)
                ]['state_changed'], False)
                data = self.read_json(agent_dir / 'models.json')
                spec = data['providers'][PROVIDER]
                self.assertEqual(spec['baseUrl'], 'https://upstream.example/v1')
                self.assertEqual(spec['apiKey'], SECRET)
                self.assertEqual(self.read_json(agent_dir / 'model-state.json')['updatedAt'],
                                 'keep-me')

    def test_missing_state_is_not_created_and_bad_state_is_repaired(self):
        bad = self.workers['qq'] / 'model-state.json'
        bad.write_text('{not json', encoding='utf-8')

        result = self.sync()

        self.assertFalse((self.workers['telegram'] / 'model-state.json').exists())
        self.assertFalse((self.workers['weixin'] / 'model-state.json').exists())
        self.assertFalse((self.state_dir / 'model-state.json').exists())
        self.assertTrue(result['platforms'][0]['state_changed'] is False)
        self.assertTrue(result['platforms'][1]['state_changed'] is True)
        self.assertEqual(self.read_json(bad)['model'], 'deepseek-v4.1-flash-1214')
        self.assertFalse(result['bridge_state_changed'])

    # -- validation --------------------------------------------------------

    def test_invalid_source_is_rejected_before_writing(self):
        original = self.source_data
        cases = []

        def mutate(change):
            data = copy.deepcopy(original)
            change(data)
            return data

        cases.append(('multiple providers', {
            'providers': {
                PROVIDER: original['providers'][PROVIDER],
                'other': copy.deepcopy(original['providers'][PROVIDER]),
            },
        }))
        cases.append(('no providers', {'providers': {}}))
        cases.append(('wrong api', mutate(
            lambda d: d['providers'][PROVIDER].__setitem__('api', 'anthropic')
        )))
        for label, base in (
            ('http baseUrl', 'http://upstream.example/v1'),
            ('baseUrl path', 'https://upstream.example/api'),
            ('baseUrl query', 'https://upstream.example/v1?x=1'),
            ('baseUrl auth', 'https://user:pass@upstream.example/v1'),
        ):
            cases.append((label, mutate(
                lambda d, value=base: d['providers'][PROVIDER].__setitem__('baseUrl', value)
            )))
        cases.append(('no models', mutate(
            lambda d: d['providers'][PROVIDER].__setitem__('models', [])
        )))
        cases.append(('duplicate ids', mutate(
            lambda d: d['providers'][PROVIDER].__setitem__('models', [
                {'id': 'same'}, {'id': 'same'},
            ])
        )))
        cases.append(('missing id', mutate(
            lambda d: d['providers'][PROVIDER].__setitem__('models', [{'name': 'nameless'}])
        )))
        cases.append(('empty key', mutate(
            lambda d: d['providers'][PROVIDER].__setitem__('apiKey', '   ')
        )))

        for label, data in cases:
            with self.subTest(case=label):
                self.write_source(data)
                with self.assertRaises(model_sync.SyncError) as caught:
                    self.sync()
                self.assertNotIn(SECRET, str(caught.exception))
                self.assertEqual(self.calls, [])
                for agent_dir in self.workers.values():
                    self.assertFalse((agent_dir / 'models.json').exists())

    def test_bad_json_and_bad_relay_url_are_rejected(self):
        self.source.write_text('{"providers": {"x": ', encoding='utf-8')
        with self.assertRaises(model_sync.SyncError) as caught:
            self.sync()
        self.assertIn('不是合法 JSON', str(caught.exception))
        self.assertNotIn(SECRET, str(caught.exception))

        self.write_source()
        for value in ('ftp://127.0.0.1:18763/v1',
                      'http://127.0.0.1:18763/api',
                      'http://127.0.0.1:18763/v1?token=x',
                      'http://user:pass@127.0.0.1:18763/v1'):
            with self.subTest(relay=value):
                with self.assertRaises(model_sync.SyncError) as caught:
                    self.sync(dict(self.env, PI_MODEL_SYNC_RELAY_URL=value))
                self.assertNotIn(SECRET, str(caught.exception))
                self.assertNotIn('pass', str(caught.exception))

    def test_invalid_worker_configs_are_rejected(self):
        bad_configs = []
        data = copy.deepcopy({'common': {'worker': None}, **self.platforms})
        data['telegram']['worker']['uid'] = 0
        bad_configs.append(('root uid', data))
        data = copy.deepcopy({'common': {'worker': None}, **self.platforms})
        data['telegram']['worker']['uid'] = True
        bad_configs.append(('bool uid', data))
        data = copy.deepcopy({'common': {'worker': None}, **self.platforms})
        data['telegram']['worker']['agent_dir'] = 'relative/agent'
        bad_configs.append(('relative agent_dir', data))
        data = copy.deepcopy({'common': {'worker': None}, **self.platforms})
        data['telegram']['worker']['agent_dir'] = str(self.base / 'missing-agent')
        bad_configs.append(('missing agent_dir', data))
        data = copy.deepcopy({'common': {'worker': None}, **self.platforms})
        data['telegram']['worker']['agent_dir'] = str(self.workers['telegram']) + '/'
        bad_configs.append(('non-canonical agent_dir', data))
        data = copy.deepcopy({'common': {'worker': None}, **self.platforms})
        data['telegram']['worker'] = 'not-a-dict'
        bad_configs.append(('worker not dict', data))
        bad_configs.append(('no worker', {'common': {'worker': None}, 'telegram': {}}))

        symlink = self.base / 'linked-agent'
        symlink.symlink_to(self.workers['telegram'])
        data = copy.deepcopy({'common': {'worker': None}, **self.platforms})
        data['telegram']['worker']['agent_dir'] = str(symlink)
        bad_configs.append(('symlink agent_dir', data))

        for label, config in bad_configs:
            with self.subTest(case=label):
                self.write_config(config)
                with self.assertRaises(model_sync.SyncError):
                    self.sync()
                for agent_dir in self.workers.values():
                    self.assertFalse((agent_dir / 'models.json').exists())

    # -- restart and output ------------------------------------------------

    def test_systemctl_failure_and_bad_unit_are_reported(self):
        def failing_run(command, check=False):
            self.calls.append(list(command))
            return SimpleNamespace(returncode=3)

        with self.assertRaises(model_sync.SyncError) as caught:
            model_sync.sync(env=self.env, run=failing_run, chown=self.fake_chown)
        self.assertIn('返回码 3', str(caught.exception))
        self.assertEqual(self.calls[0][:4],
                         ['systemctl', 'try-restart', '--no-block', 'pi-telegram.service'])

        self.calls.clear()
        bad_env = dict(self.env, PI_MODEL_SYNC_EXTRA_RESTART_UNITS='bad unit;rm')
        with self.assertRaises(model_sync.SyncError) as caught:
            self.sync(bad_env)
        self.assertIn('单元名无效', str(caught.exception))
        self.assertEqual(self.calls, [])

        def missing_systemctl(command, check=False):
            raise FileNotFoundError('systemctl')

        with self.assertRaises(model_sync.SyncError) as caught:
            model_sync.sync(env=self.env, run=missing_systemctl, chown=self.fake_chown)
        self.assertIn('无法执行 systemctl', str(caught.exception))

    def test_main_prints_summary_without_secret_and_returns_nonzero_on_error(self):
        import contextlib
        import io

        env = dict(self.env, PI_MODEL_SYNC_RELAY_URL='http://127.0.0.1:18763/v1')
        out = io.StringIO()
        err = io.StringIO()
        with contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
            code = model_sync.main(env=env, run=self.fake_run, chown=self.fake_chown)
        self.assertEqual(code, 0, err.getvalue())
        self.assertIn('已同步 3 个平台', out.getvalue())
        self.assertIn('deepseek-v4.1-flash-1214', out.getvalue())
        self.assertNotIn(SECRET, out.getvalue() + err.getvalue())

        self.write_source({'providers': {}})
        out = io.StringIO()
        err = io.StringIO()
        with contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
            code = model_sync.main(env=env, run=self.fake_run, chown=self.fake_chown)
        self.assertEqual(code, 1)
        self.assertIn('pi-chat-model-sync 失败', err.getvalue())
        self.assertNotIn(SECRET, out.getvalue() + err.getvalue())


if __name__ == '__main__':
    unittest.main()
