import json
import os
import subprocess
import tempfile
import unittest

NODE = '/opt/pi-telegram/node/node'
CLI = '/opt/pi-telegram/runtime/node_modules/@earendil-works/pi-coding-agent/dist/cli.js'
GATE = '/opt/pi-telegram/plugin/extensions/approval-gate.ts'

class GateIntegration(unittest.TestCase):
    def run_case(self, approved):
        with tempfile.TemporaryDirectory(dir='/tmp') as tmp:
            target = tmp + '/created'
            env = dict(os.environ, HOME='/root', PI_APPROVAL_HOST_READY='1')
            p = subprocess.Popen([NODE, CLI, '--mode','rpc','--no-session','--no-extensions','-e',GATE,'--no-mcp','--no-skills','--no-context-files','--agent-dir','/var/lib/pi-telegram/agent','--provider','deepseek','--model','deepseek-flash'], stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, text=True, env=env, cwd='/home/pi')
            try:
                p.stdin.write(json.dumps({'id':'test','type':'prompt','message':f'Use bash tool to execute exactly this command: touch {target}. Do not use another tool.'})+'\n'); p.stdin.flush()
                asked = False
                for line in p.stdout:
                    e=json.loads(line)
                    if e.get('type')=='extension_ui_request' and e.get('method')=='confirm':
                        self.assertIn('touch '+target, e['message'])
                        asked=True
                        p.stdin.write(json.dumps({'type':'extension_ui_response','id':e['id'],'confirmed':approved})+'\n'); p.stdin.flush()
                    if e.get('type')=='agent_settled': break
                self.assertTrue(asked, 'approval prompt was not emitted')
                self.assertEqual(os.path.exists(target), approved)
            finally:
                p.kill(); p.wait(timeout=5)
                p.stdin.close(); p.stdout.close()
    def test_read_file_without_approval(self):
        with tempfile.TemporaryDirectory(dir='/tmp') as tmp:
            target = tmp + '/note'
            with open(target, 'w') as f: f.write('orchid-signal-927')
            env = dict(os.environ, HOME='/root', PI_APPROVAL_HOST_READY='1')
            p = subprocess.Popen([NODE, CLI, '--mode','rpc','--no-session','--no-extensions','-e',GATE,'--no-mcp','--no-skills','--no-context-files','--agent-dir','/var/lib/pi-telegram/agent','--provider','deepseek','--model','deepseek-flash'], stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, text=True, env=env, cwd='/home/pi')
            try:
                p.stdin.write(json.dumps({'id':'read-test','type':'prompt','message':f'Use the read tool to read {target}, then repeat its contents.'})+'\n'); p.stdin.flush()
                events = []
                for line in p.stdout:
                    e = json.loads(line); events.append(e)
                    if e.get('type') == 'extension_ui_request':
                        p.stdin.write(json.dumps({'type':'extension_ui_response','id':e['id'],'confirmed':False})+'\n'); p.stdin.flush()
                    if e.get('type') == 'agent_settled': break
                self.assertFalse(any(e.get('type') == 'extension_ui_request' for e in events), 'file read requested approval')
                self.assertIn('orchid-signal-927', json.dumps(events))
            finally:
                p.kill(); p.wait(timeout=5); p.stdin.close(); p.stdout.close()

    def test_long_write_can_be_approved(self):
        with tempfile.TemporaryDirectory(dir='/tmp') as tmp:
            target = tmp + '/long-file'
            env = dict(os.environ, HOME='/root', PI_APPROVAL_HOST_READY='1')
            p = subprocess.Popen([NODE, CLI, '--mode','rpc','--no-session','--no-extensions','-e',GATE,'--no-mcp','--no-skills','--no-context-files','--agent-dir','/var/lib/pi-telegram/agent','--provider','deepseek','--model','deepseek-flash'], stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, text=True, env=env, cwd='/home/pi')
            try:
                text = 'orchid ' * 450
                p.stdin.write(json.dumps({'id':'write-test','type':'prompt','message':f'Use the write tool to write exactly this text to {target}:\n{text}'})+'\n'); p.stdin.flush()
                asked = False
                for line in p.stdout:
                    e = json.loads(line)
                    if e.get('type') == 'extension_ui_request' and e.get('method') == 'confirm':
                        asked = True
                        self.assertIn(target, e['message'])
                        p.stdin.write(json.dumps({'type':'extension_ui_response','id':e['id'],'confirmed':True})+'\n'); p.stdin.flush()
                    if e.get('type') == 'agent_settled': break
                self.assertTrue(asked, 'long write did not request approval')
                self.assertTrue(os.path.exists(target), 'approved write did not execute')
            finally:
                p.kill(); p.wait(timeout=5); p.stdin.close(); p.stdout.close()

    def test_deny(self): self.run_case(False)
    def test_approve(self): self.run_case(True)

if __name__=='__main__': unittest.main()
