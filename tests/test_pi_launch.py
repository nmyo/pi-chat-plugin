from pathlib import Path
import json
import os
import shutil
import subprocess
import tempfile
import unittest

ROOT = Path(__file__).resolve().parent.parent
# Resolve the interpreter instead of pinning one host's path.
NODE = os.environ.get('NODE') or shutil.which('node') or 'node'


class LaunchContractTests(unittest.TestCase):
    def test_package_host_dependency_and_resource_groups(self):
        package = json.loads((ROOT / 'package.json').read_text(encoding='utf-8'))
        self.assertEqual(package['peerDependencies']['@earendil-works/pi-coding-agent'], '1.10.0')
        entries = package['pi']['extensions']
        self.assertEqual(set(entries), {'./extensions/session-manager.mjs', './extensions/tool-guard.mjs', './extensions/credentials.mjs', './extensions/send-file.mjs'})
        for entry in entries:
            self.assertTrue((ROOT / entry).is_file(), entry)

    def test_launch_discovers_pi_without_defaults_or_forcing_a_model(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            cli = root / 'pi'
            cli.write_text('#!/usr/bin/env node\n', encoding='utf-8')
            cli.chmod(0o755)
            env = dict(os.environ, PI_NODE=NODE, PATH=tmp, HOME=tmp, PI_AGENT_DIR=tmp,
                       PI_DEFAULTS_FILE=str(root / 'missing.json'),
                       PI_MODEL_STATE_FILE=str(root / 'missing-state'),
                       PI_BRIDGE_CONFIG=json.dumps({'telegram': {'session_dir': str(root / 'session')}}))
            result = subprocess.run([NODE, str(ROOT / 'pi-launch.js'), '--describe', 'telegram'], env=env, capture_output=True, text=True, timeout=10)
            self.assertEqual(result.returncode, 0, result.stderr)
            spec = json.loads(result.stdout)
            self.assertEqual(spec['executable'], str(cli))
            self.assertEqual(spec['args'][:2], ['--mode', 'rpc'])
            self.assertEqual(spec['args'][spec['args'].index('--agent-dir')+1], tmp)
            self.assertNotIn('--provider', spec['args'])
            self.assertNotIn('--model', spec['args'])

    def test_launch_uses_common_pi_settings_and_platform_session(self):
        # A checkout has no pi-defaults.json (per-host, gitignored), so the test
        # writes a throwaway one instead of depending on the developer's host.
        with tempfile.TemporaryDirectory() as tmp:
            defaults = Path(tmp) / 'pi-defaults.json'
            defaults.write_text(json.dumps({k: v for k, v in {
                'node': '/test/node', 'cli': '/test/cli', 'work_dir': '/test/work',
                'agent_dir': '/test/agent', 'provider': 'test-provider',
                'model': 'test-model', 'models': {}}.items()}), encoding='utf-8')
            self.run_launch_env = dict(os.environ, PI_DEFAULTS_FILE=str(defaults))
            self._check_launch()

    def _check_launch(self):
        # A leftover model-state file from a real session must not leak into this test.
        env = dict(self.run_launch_env, PI_MODEL_STATE_FILE='/nonexistent/model-state.json', PI_BRIDGE_CONFIG=json.dumps({'common':{'node':'/test/node','cli':'/test/cli','work_dir':'/test/work','agent_dir':'/test/agent','provider':'test-provider','model':'test-model'},'telegram':{'session_dir':'/test/tg'},'qq':{'session_dir':'/test/qq'},'weixin':{'session_dir':'/test/weixin'}}))
        for platform, session in [('telegram','/test/tg'),('qq','/test/qq'),('weixin','/test/weixin')]:
            result = subprocess.run([NODE, str(ROOT / 'pi-launch.js'), '--describe', platform], env=env, capture_output=True, text=True, check=True)
            spec = json.loads(result.stdout)
            self.assertEqual(spec['executable'],'/test/node')
            self.assertEqual(spec['cwd'],'/test/work')
            self.assertEqual(spec['args'][0],'/test/cli')
            for name,value in [('--session-dir',session),('--agent-dir','/test/agent'),('--provider','test-provider'),('--model','test-model')]:
                self.assertEqual(spec['args'][spec['args'].index(name)+1], value)
            declared = json.loads((ROOT / 'package.json').read_text())['pi']['extensions']
            loaded = [Path(spec['args'][i + 1]).resolve() for i, arg in enumerate(spec['args'][:-1]) if arg == '-e']
            self.assertCountEqual(loaded, [(ROOT / entry).resolve() for entry in declared])
            instruction = spec['args'][spec['args'].index('--append-system-prompt')+1]
            self.assertIn('auth.json', instruction)
            self.assertIn('models.json', instruction)
            self.assertIn('禁止', instruction)
            # The persona line and the researcher style are both part of the launch
            # contract: identity first, then conclusion-first dense answers.
            self.assertIn('你是编码助手', instruction)
            self.assertIn('先给结论', instruction)
            self.assertIn('未验证', instruction)
            self.assertIn('复杂问题按需展开', instruction)
            self.assertIn('不用 Markdown', instruction)

    def test_each_chat_gets_its_own_session_directory(self):
        """--continue on a shared directory resumes whoever wrote last.

        With several accounts on one bot, the session directory has to be per chat;
        only diagnostics without a chat may inspect the base directory.
        """
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            cli = root / 'pi'
            cli.write_text('#!/usr/bin/env node\n', encoding='utf-8')
            cli.chmod(0o755)
            base = root / 'sessions'
            env = dict(os.environ, PI_NODE=NODE, PATH=tmp, HOME=tmp, PI_AGENT_DIR=tmp,
                       PI_DEFAULTS_FILE=str(root / 'missing.json'),
                       PI_MODEL_STATE_FILE=str(root / 'missing-state'),
                       PI_BRIDGE_CONFIG=json.dumps({'telegram': {'session_dir': str(base)}}))

            def describe(extra):
                result = subprocess.run([NODE, str(ROOT / 'pi-launch.js'), '--describe', 'telegram'],
                                        env=dict(env, **extra), capture_output=True, text=True, timeout=10)
                self.assertEqual(result.returncode, 0, result.stderr)
                args = json.loads(result.stdout)['args']
                return args[args.index('--session-dir') + 1]

            self.assertEqual(describe({}), str(base), 'diagnostic base only')
            self.assertEqual(describe({'PI_CHAT_USER': '7'}), str(base / '7'))
            # QQ openids and WeChat ids are not numbers: the token rule has to accept
            # them, or every guest shares the owner's session directory.
            self.assertEqual(describe({'PI_CHAT_USER': 'Ab-9_x'}), str(base / 'Ab-9_x'))
            for token in ('', '../etc', 'a/b', 'x' * 65, None):
                child_env = dict(env)
                child_env.pop('PI_CHAT_USER', None)
                if token is not None:
                    child_env['PI_CHAT_USER'] = token
                result = subprocess.run([NODE, str(ROOT / 'pi-launch.js'), 'telegram'],
                                        env=child_env, capture_output=True, text=True, timeout=10)
                self.assertNotEqual(result.returncode, 0)
                self.assertIn('拒绝使用共享会话目录', result.stderr)
            # 微信一个账号一台机器人：platforms.json 的 weixin 段没有唯一的 session_dir，
            # 目录由桥接按账号传进来（只认 weixin，别的平台传了也不采信）。
            self.assertEqual(describe({'PI_SESSION_DIR': str(root / 'wx-a')}), str(base),
                             'PI_SESSION_DIR is a WeChat bridge signal, not a general override')
            result = subprocess.run([NODE, str(ROOT / 'pi-launch.js'), '--describe', 'weixin'],
                                    env=dict(env, PI_SESSION_DIR=str(root / 'wx-a'), PI_CHAT_USER='wx-owner'), capture_output=True, text=True, timeout=10)
            self.assertEqual(result.returncode, 0, result.stderr)
            args = json.loads(result.stdout)['args']
            self.assertEqual(args[args.index('--session-dir') + 1], str(root / 'wx-a' / 'wx-owner'))

    def test_launch_falls_back_to_the_agent_bin_when_path_has_no_pi(self):
        # systemd services get the default PATH, which lacks the shell profile that
        # puts Pi's launcher on PATH; the agent directory is the second source.
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            agent = root / 'agent'
            (agent / 'bin').mkdir(parents=True)
            cli = agent / 'bin' / 'pi'
            cli.write_text('#!/usr/bin/env node\n', encoding='utf-8')
            cli.chmod(0o755)
            empty = root / 'empty-path'
            empty.mkdir()
            env = dict(os.environ, PI_NODE=NODE, PATH=str(empty), HOME=tmp, PI_AGENT_DIR=str(agent),
                       PI_DEFAULTS_FILE=str(root / 'missing.json'),
                       PI_MODEL_STATE_FILE=str(root / 'missing-state'),
                       PI_BRIDGE_CONFIG=json.dumps({'weixin': {'session_dir': str(root / 'session')}}))
            result = subprocess.run([NODE, str(ROOT / 'pi-launch.js'), '--describe', 'weixin'], env=env, capture_output=True, text=True, timeout=10)
            self.assertEqual(result.returncode, 0, result.stderr)
            self.assertEqual(json.loads(result.stdout)['executable'], str(cli))

    def test_launch_refuses_when_no_pi_is_found(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            empty = root / 'empty-path'
            empty.mkdir()
            env = dict(os.environ, PI_NODE=NODE, PATH=str(empty), HOME=tmp, PI_AGENT_DIR=str(root / 'agent'),
                       PI_DEFAULTS_FILE=str(root / 'missing.json'),
                       PI_MODEL_STATE_FILE=str(root / 'missing-state'),
                       PI_BRIDGE_CONFIG=json.dumps({'qq': {'session_dir': str(root / 'session')}}))
            result = subprocess.run([NODE, str(ROOT / 'pi-launch.js'), '--describe', 'qq'], env=env, capture_output=True, text=True, timeout=10)
            self.assertEqual(result.returncode, 1)
            self.assertIn('找不到 Pi', result.stderr)
            self.assertIn(str(root / 'agent' / 'bin'), result.stderr)

if __name__ == '__main__': unittest.main()
