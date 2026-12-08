"""Exercise both configuration implementations with identical isolated inputs."""
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest

ROOT = Path(__file__).resolve().parent.parent


class ConfigParity(unittest.TestCase):
    def test_paths_and_inline_settings_agree(self):
        with tempfile.TemporaryDirectory() as directory:
            base = Path(directory)
            for overrides in ({}, {'PI_BRIDGE_UPLOADS_DIR': str(base / 'custom'),
                                   'PI_MODEL_STATE_FILE': str(base / 'model.json'),
                                   'PI_SCHEDULE_DIR': str(base / 'timers')}):
                with self.subTest(overrides=overrides):
                    env = {k: v for k, v in os.environ.items() if not k.startswith('PI_')}
                    env.update({'PI_BRIDGE_STATE_DIR': str(base / 'state'),
                                'PI_AGENT_DIR': str(base / 'agent'),
                                'PI_PLATFORM_CONFIG': str(base / 'unused'),
                                'PI_BRIDGE_CONFIG': '{"telegram":{"user_id":42}}', **overrides})
                    js = "const {config:c,readSettings}=require('./lib/config'); console.log(JSON.stringify([c.stateDir,c.uploadsDir,c.agentDir,c.modelStateFile,c.scheduleDir,readSettings()]));"
                    py = "import json; from lib.config import config as c,read_settings; print(json.dumps([str(c.state_dir),str(c.uploads_dir),str(c.agent_dir),str(c.model_state_file),str(c.schedule_dir),read_settings()]))"
                    def run(command):
                        result = subprocess.run(command, cwd=ROOT, env=env, capture_output=True,
                                                text=True, check=True, timeout=10)
                        return json.loads(result.stdout)
                    actual = run(['node', '-e', js])
                    self.assertEqual(actual, run([sys.executable, '-c', py]))
                    self.assertEqual(actual[-1], {'telegram': {'user_id': 42}})
                    self.assertEqual(actual[0], str(base / 'state'))
