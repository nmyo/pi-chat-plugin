"""How long a platform's Pi child may sit with nothing to answer, in milliseconds.

The value lives in shared/child-lifecycle.json; this module is the one place that
turns it (plus the PI_CHILD_IDLE_MS override) into a number. The JavaScript twin is
shared/child-lifecycle.js, and both are checked against the same table in
tests/child_idle_cases.json.
"""
import json
import os
from pathlib import Path

TIMING = json.loads((Path(__file__).resolve().parent / 'child-lifecycle.json').read_text(encoding='utf-8'))


def idle_ms():
    """The idle limit in milliseconds.

    A broken override must not mean "stop the child at once": only a positive number
    is taken, anything else falls back to the shared value.
    """
    try:
        milliseconds = float(os.environ.get('PI_CHILD_IDLE_MS', ''))
    except ValueError:
        milliseconds = 0.0
    if milliseconds <= 0:
        return float(TIMING['idle_ms'])
    return milliseconds
