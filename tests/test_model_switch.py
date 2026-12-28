from pathlib import Path
import json
import os
import shutil
import subprocess
import sys
import tempfile
import unittest

ROOT = Path(__file__).resolve().parent.parent
# Resolve the interpreter instead of pinning one host's path.
NODE = os.environ.get('NODE') or shutil.which('node') or 'node'
sys.path.insert(0, str(ROOT))


class ModelSwitchTests(unittest.TestCase):
    def setUp(self):
        # The launcher requires a configured host. A checkout has no
        # pi-defaults.json (it is per-host and gitignored), so each test writes a
        # throwaway one instead of reading the developer's own deployment.
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.dir = Path(self.tmp.name)
        self.defaults = self.dir / "pi-defaults.json"
        self.defaults.write_text(json.dumps({
            "node": NODE, "cli": "/test/cli", "work_dir": str(self.dir),
            "agent_dir": str(self.dir), "provider": "test-provider",
            "model": "test-model", "models": {},
        }), encoding="utf-8")
        self.env = dict(os.environ,
                        PI_DEFAULTS_FILE=str(self.defaults),
                        PI_MODEL_STATE_FILE=str(self.dir / "model-state.json"),
                        PI_BRIDGE_CONFIG=json.dumps({
                            "telegram": {"session_dir": str(self.dir / "tg")},
                            "qq": {"session_dir": str(self.dir / "qq")},
                        }))

    def describe(self, platform, env=None):
        merged = dict(self.env, **(env or {}))
        return json.loads(subprocess.run(
            [NODE, str(ROOT / "pi-launch.js"), "--describe", platform],
            env=merged, capture_output=True, text=True, check=True).stdout)

    def test_qq_group_has_no_tools_or_private_extensions(self):
        args = self.describe('qq', {'PI_QQ_GROUP':'1', 'PI_CHAT_USER':'g-test'})['args']
        self.assertIn('--no-tools', args)
        self.assertIn('--no-extensions', args)
        self.assertNotIn('-e', args)
        self.assertIn(str(self.dir / 'qq' / '.groups' / 'g-test'), args)

    def test_group_override_is_not_a_private_model_switch(self):
        env={'PI_QQ_GROUP_MODEL':json.dumps({'provider':'demo','id':'large'}),'PI_CHAT_USER':'g-test'}
        for platform,group in [('qq','1'),('qq','0'),('telegram','1')]:
            args=self.describe(platform,dict(env,PI_QQ_GROUP=group))['args']
            scoped=platform=='qq' and group=='1'
            self.assertEqual(args[args.index('--provider')+1],'demo' if scoped else 'test-provider')
            self.assertEqual(args[args.index('--model')+1],'large' if scoped else 'test-model')

    def test_describe_reports_the_shared_model_without_secrets(self):
        defaults = json.loads(self.defaults.read_text(encoding="utf-8"))
        for platform in ("telegram", "qq"):
            spec = self.describe(platform)
            self.assertEqual(spec["model_switch"]["provider"], defaults["provider"])
            self.assertEqual(spec["model_switch"]["model"], defaults["model"])
            self.assertNotIn("apiKey", json.dumps(spec))
            self.assertNotIn("secret", json.dumps(spec).lower())

    def test_a_switch_request_file_is_no_longer_read(self):
        """The seam had no writer; /model covers the same need."""
        source = (ROOT / "extensions" / "session-manager.mjs").read_text(encoding="utf-8")
        launcher = (ROOT / "pi-launch.js").read_text(encoding="utf-8")
        bridges = [(ROOT / "bridges" / name).read_text(encoding="utf-8") for name in ("qq.js", "telegram.py")]
        for text in [source, launcher, *bridges]:
            self.assertNotIn("PI_MODEL_SWITCH_REQUEST", text)

    def test_unreachable_provider_endpoint_blocks_the_switch(self):
        # The bridge reports a configured endpoint; an unreachable host must stop
        # the switch instead of claiming the model is active.
        spec = self.describe("telegram", {"PI_MODEL_ENDPOINTS": '{"api":"https://127.0.0.1:1/v1"}'})
        self.assertEqual(spec["model_switch"]["endpoints"].get("api"), "https://127.0.0.1:1/v1")
        source = (ROOT / "extensions" / "session-manager.mjs").read_text(encoding="utf-8")
        self.assertIn('(await probeProvider(active.provider)) === "unreachable"', source)
        # The switch itself is the bridge's now, so its refusal lives next to the
        # other /model answers, in both language copies.
        for path in ("lib/model_command.py", "lib/model-command.js"):
            text = (ROOT / path).read_text(encoding="utf-8")
            self.assertIn("model_unreachable", text)

    def test_endpoints_are_not_merged_twice(self):
        """The launcher merges; the extension only reads the merged value."""
        source = (ROOT / "extensions" / "session-manager.mjs").read_text(encoding="utf-8")
        self.assertNotIn("getProviderAuth", source)
        self.assertIn("configuredEndpoints()[providerId]", source)

    def test_unusable_model_is_replaced_on_session_start(self):
        source = (ROOT / "extensions" / "session-manager.mjs").read_text(encoding="utf-8")
        self.assertIn("已切回", source)
        self.assertIn("PI_DEFAULT_PROVIDER", source)
        self.assertIn("PI_DEFAULT_MODEL", source)
        self.assertIn("不可用，已切回", source)

    def test_schedule_command_uses_the_calling_platform(self):
        source = (ROOT / "extensions" / "session-manager.mjs").read_text(encoding="utf-8")
        self.assertIn('pi.registerCommand("schedule"', source)
        self.assertIn("OnActiveSec=", source)
        self.assertIn("OnCalendar=", source)
        self.assertIn("notify.py", source)
        self.assertIn("LoadCredential=", source)


if __name__ == "__main__":
    unittest.main()
