"""How long one turn may run before the bridge stops waiting.

The Telegram bridge reads the timeout from here; the QQ and Weixin bridges read the
same JSON file directly.
"""
import json
from pathlib import Path

HERE = Path(__file__).resolve().parent
_TIMING = json.loads((HERE / 'turn-timeout.json').read_text(encoding='utf-8'))


def turn_timeout():
    return _TIMING['timeout_ms'] / 1000
