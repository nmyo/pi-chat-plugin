#!/usr/bin/python3
"""Unused prototype: run the two adapters from one process.

Deployment runs each adapter under its own systemd unit; this supervisor is kept
only as a reference for a single-process alternative and is not started by any
unit. Each adapter still owns its own Pi session.
"""
import logging
import os
import signal
import subprocess
import time

logging.basicConfig(level=logging.INFO, format='%(asctime)s %(message)s')
ROOT = os.path.join(os.path.dirname(os.path.abspath(__file__)), '..')
ADAPTERS = {
    'telegram': ['/usr/bin/python3', '-u', os.path.join(ROOT, 'bridges', 'telegram.py')],
    'qq': [os.environ.get('PI_NODE', 'node'), os.path.join(ROOT, 'bridges', 'qq.js')],
}
children = {}
stopping = False

def stop(signum, frame):
    global stopping
    stopping = True
    for child in children.values():
        if child.poll() is None:
            child.terminate()

signal.signal(signal.SIGTERM, stop)
signal.signal(signal.SIGINT, stop)
last_start = {}
while not stopping:
    for name, command in ADAPTERS.items():
        child = children.get(name)
        if (child is None or child.poll() is not None) and time.monotonic() - last_start.get(name, 0) >= 5:
            if child is not None:
                logging.warning('%s adapter exited (%s); restarting', name, child.returncode)
            children[name] = subprocess.Popen(command)
            last_start[name] = time.monotonic()
    time.sleep(1)
for child in children.values():
    try:
        child.wait(timeout=5)
    except subprocess.TimeoutExpired:
        child.kill()
        child.wait()
