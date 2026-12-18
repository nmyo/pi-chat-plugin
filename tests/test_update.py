"""`/update` must be the real `pi update`, aimed at the installation the bridge runs.

Three ways this feature can be silently useless, and one test each:

- it updates a different Pi than the bridge launches (then nothing changes);
- it runs `pi update` on a vendored install without the documented override, which
  exits non-zero and leaves the user with "cannot self-update this installation";
- it reports success for a run that failed, or drops the output that says why.

Nothing here runs npm. The command is the boundary, so it is what gets replaced.
"""
import json
import os
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT))

from shared import update as pi_update  # noqa: E402


def defaults_file(root, cli=None, node='/opt/x/node/node'):
    """A pi-defaults.json pointing at a Pi inside an npm prefix."""
    cli = cli or str(Path(root) / 'node_modules' / '@earendil-works'
                     / 'pi-coding-agent' / 'dist' / 'cli.js')
    path = Path(root) / 'pi-defaults.json'
    path.write_text(json.dumps({'node': node, 'cli': cli}), encoding='utf-8')
    return path


class InstallRootTests(unittest.TestCase):
    def test_the_prefix_is_where_npm_would_install(self):
        """`--prefix` is an npm install root, not the package directory."""
        cli = '/opt/pi-telegram/runtime/node_modules/@earendil-works/pi-coding-agent/dist/cli.js'
        self.assertEqual(pi_update.install_root(cli), '/opt/pi-telegram/runtime')

    def test_a_global_install_resolves_to_its_own_prefix(self):
        cli = '/usr/lib/node_modules/@earendil-works/pi-coding-agent/dist/cli.js'
        self.assertEqual(pi_update.install_root(cli), '/usr/lib')

    def test_a_path_outside_node_modules_is_a_configuration_error(self):
        """One sentence naming the next step, not a traceback in the chat."""
        with self.assertRaises(ValueError) as caught:
            pi_update.install_root('/home/pi/src/pi/dist/cli.js')
        self.assertIn('pi-defaults.json', str(caught.exception))
        self.assertIn('docs/deployment.md', str(caught.exception))


class PlanTests(unittest.TestCase):
    def test_the_plan_comes_from_the_launcher_configuration(self):
        """A second copy of the path would drift from what the bridge launches."""
        with tempfile.TemporaryDirectory() as tmp:
            source = defaults_file(tmp)
            values = pi_update.plan(str(source))
            self.assertEqual(values['cli'], str(Path(tmp) / 'node_modules' / '@earendil-works'
                                                / 'pi-coding-agent' / 'dist' / 'cli.js'))
            self.assertEqual(values['node'], '/opt/x/node/node')
            self.assertEqual(values['prefix'], tmp)

    def test_a_missing_defaults_file_says_what_to_create(self):
        with tempfile.TemporaryDirectory() as tmp:
            with self.assertRaises(ValueError) as caught:
                pi_update.plan(str(Path(tmp) / 'pi-defaults.json'))
        self.assertIn('pi-defaults.example.json', str(caught.exception))

    def test_incomplete_defaults_are_named(self):
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / 'pi-defaults.json'
            path.write_text(json.dumps({'node': '/opt/x/node/node'}), encoding='utf-8')
            with self.assertRaises(ValueError) as caught:
                pi_update.plan(str(path))
        self.assertIn('cli', str(caught.exception))


class SelfUpdateOverrideTests(unittest.TestCase):
    def test_the_override_installs_into_this_prefix(self):
        """The bridge's Pi is not a global install, so it cannot replace itself."""
        env = pi_update.self_update_env({'npm': '/usr/bin/npm', 'prefix': '/opt/pi-telegram/runtime'})
        command = env['PI_SELF_UPDATE_COMMAND']
        self.assertIn('--prefix /opt/pi-telegram/runtime', command)
        self.assertIn('{installSpec}', command, 'the version must come from the release feed')

    def test_the_override_reaches_the_child_process(self):
        """An override that is computed but not passed is the same as none."""
        seen = {}

        def runner(argv, **kwargs):
            seen['env'] = kwargs.get('env') or {}
            seen['argv'] = argv
            return subprocess.CompletedProcess(argv, 0, 'Updated pi from 1.7.0 to 1.8.0\n', '')

        with mock.patch.dict(os.environ, {'PI_BRIDGE_CONFIG':'not-for-update', 'NODE_OPTIONS':'not-for-update'}):
            pi_update.update({'node': '/n', 'cli': '/c/cli.js', 'prefix': '/p', 'npm': '/usr/bin/npm'},
                             runner=runner)
        self.assertNotIn('PI_BRIDGE_CONFIG', seen['env'])
        self.assertNotIn('NODE_OPTIONS', seen['env'])
        self.assertIn('--prefix /p', seen['env']['PI_SELF_UPDATE_COMMAND'])
        self.assertEqual(seen['argv'][:3], ['/n', '/c/cli.js', 'update'])
        self.assertIn('--all', seen['argv'], 'packages belong to the update: pi update --all')


class OutcomeTests(unittest.TestCase):
    def run_update(self, returncode=0, stdout='', stderr='', error=None):
        def runner(argv, **kwargs):
            if error:
                raise error
            return subprocess.CompletedProcess(argv, returncode, stdout, stderr)
        return pi_update.update({'node': '/n', 'cli': '/c/cli.js', 'prefix': '/p',
                                 'npm': '/usr/bin/npm'}, runner=runner)

    def test_success_carries_the_line_that_says_what_changed(self):
        outcome = self.run_update(stdout='Packages are already up to date\npi is up to date\n')
        self.assertTrue(outcome['ok'])
        self.assertIn('pi is up to date', outcome['summary'])

    def test_a_non_zero_exit_is_a_failure_with_its_reason(self):
        outcome = self.run_update(returncode=1, stderr='cannot self-update this installation\n')
        self.assertFalse(outcome['ok'])
        self.assertIn('cannot self-update', outcome['summary'])

    def test_a_timeout_is_reported_as_a_timeout(self):
        """A stalled registry and a broken install need different advice."""
        outcome = self.run_update(error=subprocess.TimeoutExpired('pi', 1200,
                                                                  output='still working\n'))
        self.assertFalse(outcome['ok'])
        self.assertTrue(outcome['killed'])
        self.assertIn('still working', outcome['summary'])

    def test_a_missing_executable_is_a_configuration_message(self):
        outcome = self.run_update(error=FileNotFoundError(2, 'No such file or directory'))
        self.assertFalse(outcome['ok'])
        self.assertIn('No such file or directory', outcome['summary'])
        self.assertIn('/n', outcome['summary'], 'the message must name the path that is wrong')

    def test_no_output_is_stated_rather_than_shown_as_blank(self):
        outcome = self.run_update(stdout='', stderr='')
        self.assertTrue(outcome['ok'])
        self.assertEqual(outcome['summary'], pi_update.REPLIES['no_output'])


class CliContractTests(unittest.TestCase):
    """The QQ bridge runs this file, so its stdout is an interface."""

    def run_main(self, *argv):
        out = []
        with mock.patch('sys.stdout') as stdout:
            stdout.write = out.append
            code = pi_update.main(list(argv))
        return code, ''.join(out)

    def test_a_dry_run_prints_the_command_without_running_it(self):
        """How the plan is checked on a host before spending two minutes on npm."""
        with tempfile.TemporaryDirectory() as tmp:
            source = defaults_file(tmp)
            with mock.patch.object(pi_update, 'update') as update:
                code, out = self.run_main('--defaults', str(source), '--dry-run')
            update.assert_not_called()
        self.assertEqual(code, 0)
        payload = json.loads(out.strip())
        self.assertEqual(payload['plan']['prefix'], tmp)
        self.assertIn('--prefix', payload['env']['PI_SELF_UPDATE_COMMAND'])

    def test_a_failed_update_still_exits_zero_and_reports_on_stdout(self):
        """A bad path must not look like a crash: the bridge parses the verdict."""
        with tempfile.TemporaryDirectory() as tmp:
            code, out = self.run_main('--defaults', str(Path(tmp) / 'missing.json'))
        self.assertEqual(code, 0)
        verdict = json.loads(out.strip())
        self.assertFalse(verdict['ok'])
        self.assertIn('pi-defaults.example.json', verdict['summary'])

    def test_arguments_are_validated(self):
        with mock.patch('sys.stderr'):
            self.assertEqual(pi_update.main(['--nonsense']), 2)


if __name__ == '__main__':
    unittest.main()
