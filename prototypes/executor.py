#!/usr/bin/python3
"""Privileged approval broker; not enabled until platform integration is verified.

Not in the runtime path: nothing imports this file, it ships with no package and
no systemd unit starts it. The approval decision that does run lives in
extensions/approval-gate.ts; change that one when behaviour has to change.

The socket is root-only. Clients must be trusted platform bridges that authenticate
users independently. This does not authenticate Telegram or QQ itself.
"""
import json
import logging
import os
import socketserver
import struct
import subprocess
import sys
import threading
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT))

from shared.approval import Approvals
from prototypes.policy import classify

SOCKET = '/run/pi-approval/executor.sock'
MAX_LINE = 16384
approvals = Approvals()
log = logging.getLogger('pi-approval')


def dispatch(req):
    if not isinstance(req, dict):
        raise ValueError('invalid request')
    action = req.get('action')
    platform, user = req.get('platform'), req.get('user')
    if action == 'create':
        operation = req.get('operation')
        if classify(operation) != 'approval':
            raise ValueError('unsupported operation')
        item = approvals.create(platform, user, operation)
        log.info('created platform=%s digest=%s', platform, item.digest)
        return {'code': item.code, 'digest': item.digest, 'operation': json.loads(item.operation), 'expires_in': 300}
    if action == 'decide':
        if not isinstance(req.get('approve'), bool) or not isinstance(req.get('code'), str):
            raise ValueError('invalid decision')
        payload = approvals.decide(platform, user, req['code'], req['approve'])
        if payload is None:
            return {'executed': False}
        operation = json.loads(payload)
        if classify(operation) != 'approval':
            raise ValueError('operation policy changed')
        log.info('approved platform=%s', platform)
        try:
            result = subprocess.run(['/bin/bash', '-c', operation['command']], cwd=os.environ.get('PI_WORK_DIR', '/home/you'),
                                    env={'HOME':'/root','PATH':'/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin','LANG':'C.UTF-8'},
                                    stdout=subprocess.PIPE, stderr=subprocess.STDOUT, timeout=120, start_new_session=True)
            output = result.stdout[:65536].decode('utf-8', errors='replace')
            return {'executed': True, 'exit_code': result.returncode, 'output': output, 'truncated': len(result.stdout) > 65536}
        except subprocess.TimeoutExpired:
            return {'executed': True, 'timeout': True, 'output': '执行超时；子进程可能仍在运行。'}
    raise ValueError('unsupported action')


class Handler(socketserver.StreamRequestHandler):
    def handle(self):
        _, uid, _ = struct.unpack('3i', self.request.getsockopt(1, 17, struct.calcsize('3i')))
        if uid != 0:
            return
        self.request.settimeout(10)
        try:
            line = self.rfile.readline(MAX_LINE + 1)
            if len(line) > MAX_LINE or not line.endswith(b'\n'):
                raise ValueError('request too large or incomplete')
            response = {'ok': True, 'result': dispatch(json.loads(line))}
        except (ValueError, TypeError, json.JSONDecodeError):
            response = {'ok': False, 'error': 'invalid request'}
        except Exception:
            log.exception('request failed')
            response = {'ok': False, 'error': 'execution failed'}
        self.wfile.write(json.dumps(response, ensure_ascii=False).encode() + b'\n')


class Server(socketserver.ThreadingUnixStreamServer):
    daemon_threads = True


def main():
    logging.basicConfig(level=logging.INFO)
    os.umask(0o077)
    os.makedirs(os.path.dirname(SOCKET), mode=0o700, exist_ok=True)
    if os.path.lexists(SOCKET):
        raise RuntimeError('socket path already exists; refusing to replace it')
    with Server(SOCKET, Handler) as server:
        try:
            server.serve_forever()
        finally:
            os.unlink(SOCKET)


if __name__ == '__main__':
    main()
