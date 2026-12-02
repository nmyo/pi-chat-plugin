import json
import os
import subprocess
import tempfile
import threading
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
DEFAULTS = json.loads((ROOT / 'pi-defaults.json').read_text(encoding='utf-8'))
NODE = DEFAULTS['node']
CLI = DEFAULTS['cli']
AGENT_DIR = DEFAULTS['agent_dir']
PROVIDER = DEFAULTS['provider']
MODEL = DEFAULTS['model']
GATE = str(ROOT / 'extensions' / 'approval-gate.ts')
CASE_TIMEOUT = 120


class GateIntegration(unittest.TestCase):
    """A real Pi RPC session must review deletions and obey the answer.

    The model comes from pi-defaults.json: pointing the test at another agent
    directory loses the provider credentials and the run fails before any tool
    call, which looks like a missing approval prompt.
    """

    def spawn(self):
        env = dict(os.environ, HOME='/root', PI_APPROVAL_HOST_READY='1')
        p = subprocess.Popen(
            [NODE, CLI, '--mode', 'rpc', '--no-session', '--no-extensions', '-e', GATE,
             '--no-mcp', '--no-skills', '--no-context-files',
             '--agent-dir', AGENT_DIR, '--provider', PROVIDER, '--model', MODEL],
            stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
            text=True, env=env, cwd=DEFAULTS['work_dir'])
        # A model that never calls a tool would otherwise hang the loop below.
        watchdog = threading.Timer(CASE_TIMEOUT, p.kill)
        watchdog.start()
        self.addCleanup(watchdog.cancel)
        return p

    def run_prompt(self, p, message, on_ui=None):
        p.stdin.write(json.dumps({'id': 'test', 'type': 'prompt', 'message': message}) + '\n')
        p.stdin.flush()
        asked = []
        for line in p.stdout:
            e = json.loads(line)
            if e.get('type') == 'extension_ui_request':
                asked.append(e)
                answer = on_ui(e) if on_ui else {'confirmed': False}
                p.stdin.write(json.dumps(dict({'type': 'extension_ui_response', 'id': e['id']}, **answer)) + '\n')
                p.stdin.flush()
            if e.get('type') == 'agent_settled':
                break
        return asked

    def test_delete_is_reviewed_and_denial_keeps_the_file(self):
        p = self.spawn()
        try:
            with tempfile.TemporaryDirectory(dir='/tmp') as tmp:
                target = tmp + '/victim'
                Path(target).write_text('keep me')
                asked = self.run_prompt(p, f'Use the bash tool to run exactly: rm {target}')
                self.assertEqual([e['method'] for e in asked], ['confirm'])
                self.assertIn('rm ' + target, asked[0]['message'])
                self.assertTrue(os.path.exists(target), 'a denied deletion still ran')
        finally:
            p.kill(); p.wait(timeout=5); p.stdin.close(); p.stdout.close()

    def test_approved_delete_runs(self):
        p = self.spawn()
        try:
            with tempfile.TemporaryDirectory(dir='/tmp') as tmp:
                target = tmp + '/victim'
                Path(target).write_text('remove me')
                asked = self.run_prompt(p, f'Use the bash tool to run exactly: rm {target}',
                                        on_ui=lambda event: {'confirmed': True})
                self.assertTrue(asked, 'deletion did not request approval')
                self.assertFalse(os.path.exists(target), 'an approved deletion did not run')
        finally:
            p.kill(); p.wait(timeout=5); p.stdin.close(); p.stdout.close()

    def test_read_is_not_reviewed(self):
        p = self.spawn()
        try:
            with tempfile.TemporaryDirectory(dir='/tmp') as tmp:
                target = tmp + '/note'
                Path(target).write_text('orchid-signal-927')
                asked = self.run_prompt(p, f'Use the read tool to read {target}, then repeat its contents.')
                self.assertEqual(asked, [], 'an ordinary read asked for approval')
        finally:
            p.kill(); p.wait(timeout=5); p.stdin.close(); p.stdout.close()

    def test_non_delete_command_runs_unreviewed(self):
        # Only deletions are reviewed; this documents the accepted trade-off.
        p = self.spawn()
        try:
            with tempfile.TemporaryDirectory(dir='/tmp') as tmp:
                target = tmp + '/created'
                asked = self.run_prompt(p, f'Use the bash tool to run exactly: touch {target}')
                self.assertEqual(asked, [], 'a non-deletion command asked for approval')
                self.assertTrue(os.path.exists(target), 'a non-deletion command did not run')
        finally:
            p.kill(); p.wait(timeout=5); p.stdin.close(); p.stdout.close()


if __name__ == '__main__':
    unittest.main()
