#!/usr/bin/python3
"""Unused prototype: run the adapters from one process.

Deployment runs each adapter under its own systemd unit; this supervisor is kept
only as a reference for a single-process alternative, is imported by nothing and
is not started by any unit. Each adapter still owns its own Pi session.
"""
import logging
import os
import signal
import subprocess
import time

ROOT = os.path.join(os.path.dirname(os.path.abspath(__file__)), '..')
ADAPTERS = {
    'telegram': ['/usr/bin/python3', '-u', os.path.join(ROOT, 'bridges', 'telegram.py')],
    'qq': [os.environ.get('PI_NODE', 'node'), os.path.join(ROOT, 'bridges', 'qq.js')],
}
# An adapter that exits immediately is otherwise respawned on every iteration.
RETRY_SECONDS = 5
POLL_SECONDS = 1
STOP_GRACE_SECONDS = 5


def should_restart(child, last_start, now, retry=RETRY_SECONDS):
    """Whether an adapter needs starting: gone, and not retried too recently."""
    if now - last_start < retry:
        return False
    return child is None or child.poll() is not None


def main():
    logging.basicConfig(level=logging.INFO, format='%(asctime)s %(message)s')
    children = {}
    last_start = {}
    stopping = []

    def stop(signum, frame):
        stopping.append(signum)
        for child in children.values():
            if child.poll() is None:
                child.terminate()

    signal.signal(signal.SIGTERM, stop)
    signal.signal(signal.SIGINT, stop)
    while not stopping:
        for name, command in ADAPTERS.items():
            child = children.get(name)
            if should_restart(child, last_start.get(name, 0.0), time.monotonic()):
                if child is not None:
                    logging.warning('%s adapter exited (%s); restarting', name, child.returncode)
                children[name] = subprocess.Popen(command)
                last_start[name] = time.monotonic()
        time.sleep(POLL_SECONDS)
    for child in children.values():
        try:
            child.wait(timeout=STOP_GRACE_SECONDS)
        except subprocess.TimeoutExpired:
            child.kill()
            child.wait()


if __name__ == '__main__':
    main()
