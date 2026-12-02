from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent

import json
import os
import subprocess
import unittest

class LaunchContractTests(unittest.TestCase):
    def test_launch_uses_common_pi_settings_and_platform_session(self):
        # A leftover model-state file from a real session must not leak into this test.
        env = dict(os.environ, PI_MODEL_STATE_FILE='/nonexistent/model-state.json', PI_BRIDGE_CONFIG=json.dumps({'common':{'node':'/test/node','cli':'/test/cli','work_dir':'/test/work','agent_dir':'/test/agent','provider':'test-provider','model':'test-model'},'telegram':{'session_dir':'/test/tg'},'qq':{'session_dir':'/test/qq'}}))
        for platform, session in [('telegram','/test/tg'),('qq','/test/qq')]:
            result = subprocess.run(['/opt/pi-telegram/node/node',str(ROOT / 'pi-launch.js'),'--describe',platform], env=env, capture_output=True, text=True, check=True)
            spec = json.loads(result.stdout)
            self.assertEqual(spec['executable'],'/test/node')
            self.assertEqual(spec['cwd'],'/test/work')
            self.assertEqual(spec['args'][0],'/test/cli')
            for name,value in [('--session-dir',session),('--agent-dir','/test/agent'),('--provider','test-provider'),('--model','test-model')]:
                self.assertEqual(spec['args'][spec['args'].index(name)+1], value)
            self.assertTrue(any(arg.endswith('/extensions/approval-gate.ts') for arg in spec['args']))
            instruction = spec['args'][spec['args'].index('--append-system-prompt')+1]
            self.assertIn('auth.json', instruction)
            self.assertIn('models.json', instruction)
            self.assertIn('禁止', instruction)
            # The reply style is part of the launch contract: a researcher-facing
            # reader gets conclusion first, evidence attached, and a short answer.
            self.assertIn('先给结论', instruction)
            self.assertIn('未验证', instruction)
            self.assertIn('3 句以内', instruction)
            self.assertIn('不用 Markdown', instruction)

if __name__ == '__main__': unittest.main()
