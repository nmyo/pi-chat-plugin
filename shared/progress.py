"""A long turn has to say it is still running.

The Python twin of shared/progress.js. QQ has no typing indicator at all, and
neither Telegram's nor WeChat's survives being ignored: a client that hides it, or
a user who looks up after five minutes, sees the same silence as a dead bridge. So
all three platforms send the same two sentences at the same two offsets, and those
live in shared/replies.json and shared/progress.json.
"""
import json
import os
import threading
from pathlib import Path

HERE = Path(__file__).resolve().parent
_TIMING = json.loads((HERE / 'progress.json').read_text(encoding='utf-8'))
REPLIES = json.loads((HERE / 'replies.json').read_text(encoding='utf-8'))


def turn_timeout():
    return _TIMING['timeout_ms'] / 1000


def _milliseconds(value, fallback):
    """An empty or broken override falls back to the shared file.

    A typo in a unit file must not bring back the silence this exists for.
    """
    try:
        parsed = float(value)
    except (TypeError, ValueError):
        return fallback
    return parsed if parsed > 0 else fallback


def _offset(env_key, json_key):
    return _milliseconds(os.environ.get(env_key), _TIMING[json_key])


class ProgressTurn:
    """Send the shared "still running" lines once each, unless asked otherwise.

    `notify` is the platform's own sender and is called from a worker thread, so a
    slow or failing platform cannot hold the turn (Telegram's send blocks on HTTP).
    """

    def __init__(self, notify, texts=None, delays=None):
        self.notify = notify
        self.texts = texts if texts is not None else [REPLIES['progress_notice'], REPLIES['progress_remind']]
        self.delays = delays if delays is not None else [
            _offset('PI_PROGRESS_MS', 'first_ms'), _offset('PI_PROGRESS_REMIND_MS', 'remind_ms')]
        self._stop = threading.Event()
        self._asked = False
        self._threads = []

    def start(self):
        for text, delay in zip(self.texts, self.delays):
            thread = threading.Thread(target=self._wait_then_send, args=(text, delay), daemon=True)
            thread.start()
            self._threads.append(thread)
        return self

    def _wait_then_send(self, text, delay):
        if self._stop.wait(delay / 1000.0) or self._asked or not text:
            return
        try:
            self.notify(text)
        except Exception:  # noqa: BLE001 - a lost notice must not fail the turn
            pass

    def mark_prompted(self):
        self._asked = True
        self.stop()

    def stop(self):
        self._stop.set()
