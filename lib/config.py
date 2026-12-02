"""One place where every deployment-specific location is resolved.

Mirrors lib/config.js so the Python and Node sides of the bridge never disagree
about where state lives. Each value can be overridden with an environment
variable; the defaults are a conventional install, not one particular host.
"""
import json
import os
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent


LEGACY_CONFIG_DIR = "/etc/pi-telegram"
LEGACY_STATE_DIR = "/var/lib/pi-telegram"


def _env_path(name, fallback):
    value = os.environ.get(name, "").strip()
    return Path(value) if value else Path(fallback)


def _prefer_legacy(legacy, current, leaf=""):
    """Keep a host that ran the pre-rename layout working."""
    candidate = Path(legacy) / leaf if leaf else Path(legacy)
    return candidate if candidate.exists() else Path(current)


class Config:
    def __init__(self):
        self.platform_config = _env_path("PI_PLATFORM_CONFIG",
                                         _prefer_legacy(LEGACY_CONFIG_DIR, "/etc/pi-chat-bridge", "platforms.json"))
        self.state_dir = _env_path("PI_BRIDGE_STATE_DIR",
                                   _prefer_legacy(LEGACY_STATE_DIR, "/var/lib/pi-chat-bridge"))
        # Derived from state_dir, so an overridden state directory never leaves
        # uploads behind in the legacy location.
        self.uploads_dir = _env_path("PI_BRIDGE_UPLOADS_DIR", self.state_dir / "uploads")
        self.agent_dir = _env_path("PI_AGENT_DIR", "/root/.pi/agent")
        self.node = os.environ.get("PI_NODE", "node")
        self.python = os.environ.get("PI_PYTHON", "/usr/bin/python3")
        self.model_state_file = _env_path("PI_MODEL_STATE_FILE", self.state_dir / "model-state.json")
        self.memory_file = _env_path("PI_MEMORY_FILE", self.state_dir / "memory.json")
        self.schedule_dir = _env_path("PI_SCHEDULE_DIR", self.state_dir / "schedule")

    def uploads_for(self, platform):
        return self.uploads_dir / platform


config = Config()


def read_settings():
    """Return the platform records.

    PI_BRIDGE_CONFIG carries the JSON itself so a container can inject the
    configuration without writing a file.
    """
    inline = os.environ.get("PI_BRIDGE_CONFIG")
    if inline:
        return json.loads(inline)
    with open(config.platform_config, encoding="utf-8") as handle:
        return json.load(handle)
