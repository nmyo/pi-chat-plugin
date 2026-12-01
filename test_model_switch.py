import json
import os
import subprocess
import tempfile
import time
import unittest


class ModelSwitchRequestTests(unittest.TestCase):
    def test_launch_passes_only_the_request_path_and_shared_model(self):
        with tempfile.TemporaryDirectory() as tmp:
            path = os.path.join(tmp, "switch.json")
            with open(path, "w", encoding="utf-8") as f:
                json.dump({"token": "t" * 32, "provider": "deepseek", "model": "deepseek-flash", "label": "deepseek/deepseek-flash", "expires": time.time() * 1000 + 60_000}, f)
            env = dict(os.environ, PI_MODEL_SWITCH_REQUEST=path)
            for platform in ("telegram", "qq"):
                out = subprocess.run(["/opt/pi-telegram/node/node", "pi-launch.js", "--describe", platform], env=env, capture_output=True, text=True, check=True).stdout
                spec = json.loads(out)
                self.assertEqual(spec["model_switch"]["request"], path)
                self.assertEqual(spec["model_switch"]["provider"], "deepseek")
                self.assertEqual(spec["model_switch"]["model"], "deepseek-flash")
                self.assertNotIn("apiKey", json.dumps(spec))
                self.assertNotIn("secret", json.dumps(spec).lower())


if __name__ == "__main__":
    unittest.main()
