"""The agent-facing commands are a contract, so they are tested as one.

`doctor`, `init` and `selftest` exist so that an agent can set a host up without
a person reading the docs. That only works if the output is stable enough to
branch on: a made-up exit code or an `ok: true` that hides a missing credential
sends the agent past the step it needed to stop at.

These tests drive the real CLI as a subprocess against temp directories. Nothing
touches this machine's real configuration, state or services.
"""
import json
import os
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
CLI = ROOT / 'bridges' / 'cli.js'


class CliContract(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.dir = Path(self.tmp.name)
        self.config = self.dir / 'etc' / 'platforms.json'
        self.defaults = self.dir / 'pi-defaults.json'
        self.state = self.dir / 'state'
        self.config.parent.mkdir(parents=True)

    def cli(self, *args, env=None):
        merged = {
            'PATH': os.environ.get('PATH', '/usr/bin:/bin'),
            'HOME': str(self.dir),
            'PI_PLATFORM_CONFIG': str(self.config),
            'PI_DEFAULTS_FILE': str(self.defaults),
            'PI_BRIDGE_STATE_DIR': str(self.state),
        }
        if env:
            merged.update(env)
        return subprocess.run(['node', str(CLI), *args], capture_output=True,
                              text=True, timeout=120, env=merged, cwd=str(ROOT))

    def write_config(self, payload):
        self.config.write_text(json.dumps(payload), encoding='utf-8')

    def write_token(self, text='123:abc'):
        token = self.dir / 'telegram-token'
        token.write_text(text, encoding='utf-8')
        token.chmod(0o600)
        return token

    def write_defaults(self):
        """A plausible host's launch settings; doctor reads these, not ours."""
        work = self.dir / 'work'
        work.mkdir(exist_ok=True)
        cli = Path(sys.executable)
        self.defaults.write_text(json.dumps({
            'node': subprocess.run(['node', '-e', 'process.stdout.write(process.execPath)'],
                                   capture_output=True, text=True).stdout,
            'cli': str(cli),
            'work_dir': str(work),
            'agent_dir': str(self.dir),
        }), encoding='utf-8')

    def write_telegram_host(self, *, user_id=123, with_token=True):
        """A host that is fully ready for Telegram, so failures are isolated."""
        self.write_defaults()
        token = self.write_token() if with_token else self.dir / 'missing-token'
        self.write_config({'telegram': {'user_id': user_id, 'token_file': str(token),
                                        'worker': {'uid': 23001, 'gid': 23002,
                                                   'agent_dir': str(self.dir / 'worker-agent'),
                                                   'work_dir': str(self.dir / 'worker-work')},
                                        'session_dir': str(self.state)}})
        return token

    def doctor(self, *args):
        result = self.cli('doctor', '--json', *args)
        return result, json.loads(result.stdout)


class DoctorReportsReadiness(CliContract):
    def test_default_selftest_includes_configured_weixin_without_competing_with_lock(self):
        # 一个账号一台机器人，所以锁在账号自己的状态目录里；自检必须看那一个，否则
        # 服务明明在跑，自检却会再起一个进程去抢锁。
        wx = self.state / 'wx'
        wx.mkdir(parents=True)
        (wx / 'bridge.lock').write_text(str(os.getpid()))
        account = self.dir / 'account.json'
        account.write_text(json.dumps({'token': 't', 'owner': 'wxid_a',
                                       'baseUrl': 'https://ilinkai.weixin.qq.com'}), encoding='utf-8')
        self.write_config({'weixin': {'account_file': str(account),
                                      'session_dir': str(self.state / 'weixin-sessions'),
                                      'state_dir': str(wx)}})
        result = self.cli('selftest', '--json', '--timeout', '1')
        report = json.loads(result.stdout)
        entry = next(x for x in report['platforms'] if x['platform'] == 'weixin')
        self.assertFalse(entry['started'])
        self.assertIn('锁', entry['reason'])
        self.assertNotEqual(result.returncode, 0)

    def test_weixin_selftest_says_no_account_is_bound_instead_of_starting_one(self):
        # 没扫码之前启动只会立刻退出，那对“自检”是没有信息量的；说清楚缺什么才算。
        self.write_config({'weixin': {'session_dir': str(self.state / 'weixin-sessions')}})
        result = self.cli('selftest', '--json', '--timeout', '1')
        entry = next(x for x in json.loads(result.stdout)['platforms'] if x['platform'] == 'weixin')
        self.assertFalse(entry['started'])
        self.assertIn('还没有绑定账号', entry['reason'])
        self.assertIn('/wx', entry['reason'])
        self.assertNotEqual(result.returncode, 0)

    def test_init_uses_pi_credential_directory(self):
        result = self.cli('init', '--json', env={'PI_AGENT_DIR': str(self.dir)})
        self.assertEqual(result.returncode, 0, result.stderr)
        settings = json.loads(self.config.read_text())
        self.assertEqual(settings['telegram']['token_file'], str(self.dir / 'chat-bridge' / 'credentials' / 'telegram-token'))

    def test_weixin_login_requires_pi_terminal_command(self):
        result = self.cli('weixin-login')
        self.assertNotEqual(result.returncode, 0)
        self.assertIn('/wx', result.stdout + result.stderr)

    def test_weixin_doctor_rejects_incomplete_account_without_leaking_it(self):
        self.write_defaults()
        account = self.dir / 'account.json'
        account.write_text(json.dumps({'token': 'private-token'}), encoding='utf-8')
        self.write_config({'weixin': {'account_file': str(account), 'session_dir': str(self.state / 'sessions'), 'state_dir': str(self.state / 'wx')}})
        result, report = self.doctor('--platform', 'weixin')
        self.assertEqual(result.returncode, 1)
        self.assertIn('weixin.account_file', report['failed'])
        self.assertNotIn('private-token', result.stdout + result.stderr)

    def test_an_unconfigured_host_fails_and_says_what_to_do(self):
        result, report = self.doctor()
        self.assertEqual(result.returncode, 1)
        self.assertFalse(report['ok'])
        self.assertNotIn('defaults', report['failed'])
        self.assertIn('platform-config', report['failed'])
        # Every failing item must carry a next step; "it is broken" alone is not
        # actionable for an agent.
        for item in report['items']:
            if not item['ok']:
                self.assertTrue(item.get('fix'), f"{item['id']} has no fix")

    def test_ok_means_nothing_fails_not_merely_nothing_blocking(self):
        """A missing credential must not be reported as ready.

        This is the failure mode that matters: an agent tells the operator the
        setup is done, the first message bounces, and the cause is an `ok: true`
        that only looked at "can the process start".
        """
        self.write_telegram_host(with_token=False)
        result, report = self.doctor('--platform', 'telegram')
        self.assertFalse(report['ok'])
        self.assertEqual(report['failed'], ['telegram.token_file'])
        # The process can still start; the two questions stay separate.
        self.assertFalse(report['blocking_ok'])
        self.assertEqual(result.returncode, 1)

    def test_credentials_are_named_as_needing_a_human(self):
        token = self.write_telegram_host()
        _, report = self.doctor('--platform', 'telegram')
        self.assertTrue(report['ok'], report['failed'])
        self.assertEqual(report['needs_human'], [])

        # Same host with the token removed: now a person has to act, and the
        # report has to say so instead of leaving the agent to guess.
        token.unlink()
        _, report = self.doctor('--platform', 'telegram')
        self.assertIn('telegram.token_file', report['needs_human'])

    def test_a_non_blocking_failure_still_makes_the_host_not_ready(self):
        """ok must mean "nothing fails", including the items that only warn.

        agent_dir is not required to exist before the first run (Pi creates it),
        so it is not blocking. If `ok` were computed from blocking items alone,
        this host would report ready while a check is visibly failing, and the
        two fields would contradict each other in the same payload.
        """
        self.write_telegram_host()
        settings = json.loads(self.defaults.read_text(encoding='utf-8'))
        settings['agent_dir'] = str(self.dir / 'no-such-agent-dir')
        self.defaults.write_text(json.dumps(settings), encoding='utf-8')
        result, report = self.doctor('--platform', 'telegram')
        self.assertIn('agent_dir-exists', report['failed'])
        self.assertNotIn('agent_dir-exists', report['blocking'])
        self.assertTrue(report['blocking_ok'], 'it can still start')
        self.assertFalse(report['ok'], 'but something is still wrong')
        self.assertEqual(result.returncode, 1)

    def test_default_run_checks_every_platform(self):
        """With no --platform, the credentials must actually be looked at.

        `options.platforms || keys` is true for an empty array, which skipped the
        whole loop and reported a fresh host as ready. This is the test that makes
        that mistake visible: a host with no credentials must not pass.
        """
        result, report = self.doctor()
        self.assertFalse(report['ok'], 'an unconfigured host cannot be ready')
        self.assertIn('telegram-section', report['failed'])
        self.assertIn('qq-section', report['failed'])
        self.assertEqual(result.returncode, 1)

    def test_platform_filter_limits_the_checks(self):
        self.write_telegram_host()
        _, all_platforms = self.doctor()
        self.assertIn('qq-section', all_platforms['failed'])
        _, telegram_only = self.doctor('--platform', 'telegram')
        self.assertNotIn('qq-section', telegram_only['failed'])
        self.assertTrue(telegram_only['ok'], telegram_only['failed'])

    def test_a_zero_user_id_is_not_ready(self):
        """0 is the skeleton value; treating it as set hands the bot to nobody."""
        self.write_telegram_host(user_id=0)
        result, report = self.doctor('--platform', 'telegram')
        self.assertIn('telegram.user_id', report['failed'])
        self.assertEqual(result.returncode, 1)

    def test_empty_credential_file_is_a_failure(self):
        self.write_telegram_host(with_token=False)
        self.write_token('   \n')
        self.write_config({'telegram': {'user_id': 123, 'token_file': str(self.dir / 'telegram-token'),
                                        'session_dir': str(self.state)}})
        _, report = self.doctor('--platform', 'telegram')
        self.assertIn('telegram.token_file', report['failed'])

    def test_credential_contents_never_appear_in_output(self):
        secret = '987654321:AAH-this-must-not-be-printed'
        self.write_telegram_host(with_token=False)
        self.write_token(secret)
        for args in (('doctor',), ('doctor', '--json')):
            result = self.cli(*args)
            self.assertNotIn(secret, result.stdout + result.stderr,
                             'doctor reads credentials; it must not echo them')


class InitWritesSkeletons(CliContract):
    def test_init_creates_both_files_with_a_private_platform_config(self):
        result = self.cli('init', '--json')
        payload = json.loads(result.stdout)
        self.assertTrue(payload['ok'], payload)
        self.assertTrue(self.defaults.exists())
        self.assertTrue(self.config.exists())
        # platforms.json names user IDs and file paths; 0600 keeps it out of sight.
        self.assertEqual(self.config.stat().st_mode & 0o777, 0o600)
        settings = json.loads(self.config.read_text(encoding='utf-8'))
        self.assertIn('telegram', settings)
        self.assertIn('token_file', settings['telegram'])

    def test_init_leaves_launch_settings_to_automatic_discovery(self):
        self.cli('init', '--json')
        defaults = json.loads(self.defaults.read_text(encoding='utf-8'))
        self.assertEqual(defaults, {})

    def test_init_never_overwrites_without_force(self):
        self.write_config({'telegram': {'user_id': 424242, 'token_file': '/x', 'session_dir': '/y'}})
        result = self.cli('init', '--json')
        payload = json.loads(result.stdout)
        self.assertFalse(payload['ok'], 'a skipped write is not a clean success')
        # The hand-edited value must survive: overwriting it would silently undo
        # the one step a person already completed.
        settings = json.loads(self.config.read_text(encoding='utf-8'))
        self.assertEqual(settings['telegram']['user_id'], 424242)

        old = self.config.stat().st_ino
        self.cli('init', '--force', '--json')
        self.assertNotEqual(old, self.config.stat().st_ino, 'replace the complete file atomically')
        rewritten = json.loads(self.config.read_text(encoding='utf-8'))
        self.assertNotEqual(rewritten['telegram']['user_id'], 424242)

    def test_init_does_not_invent_credentials(self):
        self.cli('init', '--json')
        settings = json.loads(self.config.read_text(encoding='utf-8'))
        # A guessed token produces a bridge that fails later with a worse message.
        self.assertFalse((self.dir / 'telegram-token').exists())
        self.assertEqual(settings['telegram']['user_id'], 0,
                         'the skeleton value must be obviously unset')


class SelftestActuallyStartsBridges(CliContract):
    def test_an_unconfigured_bridge_is_reported_as_failing_to_start(self):
        result = self.cli('selftest', '--json', '--platform', 'telegram', '--timeout', '5')
        payload = json.loads(result.stdout)
        self.assertEqual(result.returncode, 1)
        self.assertFalse(payload['ok'])
        entry = payload['platforms'][0]
        self.assertEqual(entry['platform'], 'telegram')
        self.assertFalse(entry['started'])
        # The bridge's own explanation is carried through, so the caller does not
        # have to re-run it to find out why.
        self.assertIn('telegram', entry['stderr'])

    def test_a_unknown_platform_is_rejected_without_starting_anything(self):
        result = self.cli('selftest', '--json', '--platform', 'nope', '--timeout', '2')
        payload = json.loads(result.stdout)
        self.assertEqual(result.returncode, 1)
        self.assertFalse(payload['platforms'][0]['started'])
        self.assertIn('未知平台', payload['platforms'][0]['reason'])

    def test_selftest_leaves_no_process_behind(self):
        """A leaked bridge keeps polling the platform as a second consumer."""
        # Use a scratch copy so the check cannot match the real service's own
        # process and cannot interfere with it either.
        scratch = self.dir / 'scratch'
        scratch.mkdir()
        (scratch / 'package.json').write_bytes((ROOT / 'package.json').read_bytes())
        for name in ('bridges', 'lib', 'shared'):
            for source in (ROOT / name).rglob('*'):
                if source.is_file() and '__pycache__' not in source.parts:
                    target = scratch / name / source.relative_to(ROOT / name)
                    target.parent.mkdir(parents=True, exist_ok=True)
                    target.write_bytes(source.read_bytes())
        run = subprocess.run(['node', str(scratch / 'bridges' / 'cli.js'), 'selftest',
                              '--platform', 'telegram', '--timeout', '4'],
                             capture_output=True, text=True, timeout=120, cwd=str(scratch),
                             env={**os.environ, 'PI_PLATFORM_CONFIG': str(self.config),
                                  'PI_DEFAULTS_FILE': str(self.defaults),
                                  'PI_BRIDGE_STATE_DIR': str(self.state)})
        self.assertIn('FAIL', run.stdout)
        listing = subprocess.run(['pgrep', '-af', str(scratch)], capture_output=True, text=True)
        self.assertEqual(listing.stdout.strip(), '',
                         f'selftest left a bridge running: {listing.stdout.strip()}')


class UsageErrors(CliContract):
    def test_unknown_command_and_option_are_reported_as_failures(self):
        # 1, not a separate code: the pre-existing CLI contract is 0/1 and callers
        # (systemd, the docs, test_cli.py) already branch on it.
        self.assertEqual(self.cli('nonsense').returncode, 1)
        self.assertEqual(self.cli('doctor', '--nope').returncode, 1)

    def test_help_is_available_and_names_the_agent_commands(self):
        result = self.cli('--help')
        self.assertEqual(result.returncode, 0)
        for command in ('doctor', 'init', 'selftest', '--json'):
            self.assertIn(command, result.stdout)

    def test_options_are_read_before_the_command_uses_them(self):
        """--defaults must affect the run; read too late it silently does nothing."""
        alt = self.dir / 'other-defaults.json'
        alt.write_text('{}', encoding='utf-8')
        result = self.cli('doctor', '--json', '--defaults', str(alt))
        report = json.loads(result.stdout)
        self.assertNotIn('defaults', report['failed'])
        details = [item['detail'] for item in report['items'] if item['id'] == 'defaults']
        self.assertTrue(any(str(alt) in detail for detail in details), details)


if __name__ == '__main__':
    unittest.main()
