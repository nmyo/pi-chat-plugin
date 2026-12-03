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
    configuration without writing a file. A missing or malformed file raises one
    sentence naming the next step, because both bridges call this before they can
    do anything and a traceback tells neither a person nor an agent what to fix.
    """
    inline = os.environ.get("PI_BRIDGE_CONFIG")
    source = "PI_BRIDGE_CONFIG" if inline else str(config.platform_config)
    if inline:
        text = inline
    else:
        try:
            text = config.platform_config.read_text(encoding="utf-8")
        except FileNotFoundError:
            raise ValueError(
                f"找不到平台配置文件 {config.platform_config}。"
                "请创建它并填入账号与会话目录，或用 PI_BRIDGE_CONFIG 直接传 JSON。"
                "字段说明见 docs/deployment.md 第 3 节。"
            ) from None
        except OSError as error:
            raise ValueError(
                f"读不了平台配置文件 {config.platform_config}：{error}。"
            ) from None
    try:
        settings = json.loads(text)
    except json.JSONDecodeError as error:
        raise ValueError(f"平台配置 {source} 不是合法 JSON：{error}。") from None
    if not isinstance(settings, dict):
        raise ValueError(
            f"平台配置 {source} 必须是一个 JSON 对象，"
            '例如 {"telegram": {...}, "qq": {...}}。'
        )
    return settings
