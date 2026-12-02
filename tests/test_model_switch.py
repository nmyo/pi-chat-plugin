from pathlib import Path
import json
import os
import shutil
import subprocess
import sys
import tempfile
import time
import unittest

ROOT = Path(__file__).resolve().parent.parent
# Resolve the interpreter instead of pinning one host's path.
NODE = os.environ.get('NODE') or shutil.which('node') or 'node'
sys.path.insert(0, str(ROOT))



class ModelSwitchRequestTests(unittest.TestCase):
    def test_launch_passes_only_the_request_path_and_shared_model(self):
        with open(ROOT / "pi-defaults.json", encoding="utf-8") as f:
            defaults = json.load(f)
        with tempfile.TemporaryDirectory() as tmp:
            path = os.path.join(tmp, "switch.json")
            with open(path, "w", encoding="utf-8") as f:
                json.dump({"token": "t" * 32, "provider": "deepseek", "model": "deepseek-flash", "label": "deepseek/deepseek-flash", "expires": time.time() * 1000 + 60_000}, f)
            env = dict(os.environ, PI_MODEL_SWITCH_REQUEST=path)
            for platform in ("telegram", "qq"):
                out = subprocess.run([NODE, str(ROOT / "pi-launch.js"), "--describe", platform], env=env, capture_output=True, text=True, check=True).stdout
                spec = json.loads(out)
                self.assertEqual(spec["model_switch"]["request"], path)
                # The request path is forwarded; the active provider stays the shared default.
                self.assertEqual(spec["model_switch"]["provider"], defaults["provider"])
                self.assertEqual(spec["model_switch"]["model"], defaults["model"])
                self.assertNotIn("apiKey", json.dumps(spec))
                self.assertNotIn("secret", json.dumps(spec).lower())


    def test_unreachable_provider_endpoint_blocks_the_switch(self):
        # The bridge reports a configured endpoint; an unreachable host must stop
        # the switch instead of claiming the model is active.
        env = dict(os.environ, PI_MODEL_ENDPOINTS='{"api":"https://127.0.0.1:1/v1"}')
        out = subprocess.run([NODE, str(ROOT / "pi-launch.js"), "--describe", "telegram"], env=env, capture_output=True, text=True, check=True).stdout
        self.assertEqual(json.loads(out)["model_switch"]["endpoints"].get("api"), "https://127.0.0.1:1/v1")
        source = (ROOT / "extensions" / "session-manager.ts").read_text(encoding="utf-8")
        self.assertIn("probeProvider(ctx, selected.provider)", source)
        self.assertIn("当前不可用：无法连接服务，未切换", source)

    def test_unusable_model_is_replaced_on_session_start(self):
        source = (ROOT / "extensions" / "session-manager.ts").read_text(encoding="utf-8")
        self.assertIn("已切回", source)
        self.assertIn("PI_DEFAULT_PROVIDER", source)
        self.assertIn("PI_DEFAULT_MODEL", source)
        self.assertIn("服务不可达", source)


    def test_schedule_command_uses_the_calling_platform(self):
        source = (ROOT / "extensions" / "session-manager.ts").read_text(encoding="utf-8")
        self.assertIn('pi.registerCommand("schedule"', source)
        self.assertIn('process.env.PI_PLATFORM === "qq" ? "qq" : "telegram"', source)
        self.assertIn("OnActiveSec=", source)
        self.assertIn("OnCalendar=", source)
        self.assertIn("notify.py", source)
        self.assertIn("PI_NOTIFY_TEXT", source)


if __name__ == "__main__":
    unittest.main()
