from pathlib import Path
import json
import os
import shutil
import subprocess
import sys
import unittest

ROOT = Path(__file__).resolve().parent.parent
# Resolve the interpreter instead of pinning one host's path.
NODE = os.environ.get('NODE') or shutil.which('node') or 'node'
sys.path.insert(0, str(ROOT))



class ModelSwitchTests(unittest.TestCase):
    def test_describe_reports_the_shared_model_without_secrets(self):
        with open(ROOT / "pi-defaults.json", encoding="utf-8") as f:
            defaults = json.load(f)
        for platform in ("telegram", "qq"):
            out = subprocess.run([NODE, str(ROOT / "pi-launch.js"), "--describe", platform], capture_output=True, text=True, check=True).stdout
            spec = json.loads(out)
            self.assertEqual(spec["model_switch"]["provider"], defaults["provider"])
            self.assertEqual(spec["model_switch"]["model"], defaults["model"])
            self.assertNotIn("apiKey", json.dumps(spec))
            self.assertNotIn("secret", json.dumps(spec).lower())

    def test_a_switch_request_file_is_no_longer_read(self):
        """The seam had no writer; /aimodel covers the same need."""
        source = (ROOT / "extensions" / "session-manager.ts").read_text(encoding="utf-8")
        launcher = (ROOT / "pi-launch.js").read_text(encoding="utf-8")
        bridges = [(ROOT / "bridges" / name).read_text(encoding="utf-8") for name in ("qq.js", "telegram.py")]
        for text in [source, launcher, *bridges]:
            self.assertNotIn("PI_MODEL_SWITCH_REQUEST", text)

    def test_unreachable_provider_endpoint_blocks_the_switch(self):
        # The bridge reports a configured endpoint; an unreachable host must stop
        # the switch instead of claiming the model is active.
        env = dict(os.environ, PI_MODEL_ENDPOINTS='{"api":"https://127.0.0.1:1/v1"}')
        out = subprocess.run([NODE, str(ROOT / "pi-launch.js"), "--describe", "telegram"], env=env, capture_output=True, text=True, check=True).stdout
        self.assertEqual(json.loads(out)["model_switch"]["endpoints"].get("api"), "https://127.0.0.1:1/v1")
        source = (ROOT / "extensions" / "session-manager.ts").read_text(encoding="utf-8")
        self.assertIn('(await probeProvider(selected.provider)) === "unreachable"', source)
        self.assertIn("当前不可用：无法连接服务，未切换", source)

    def test_endpoints_are_not_merged_twice(self):
        """The launcher merges; the extension only reads the merged value."""
        source = (ROOT / "extensions" / "session-manager.ts").read_text(encoding="utf-8")
        self.assertNotIn("getProviderAuth", source)
        self.assertIn("configuredEndpoints()[providerId]", source)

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
