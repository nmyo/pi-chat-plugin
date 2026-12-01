"""In-memory approval decisions. This module does not execute operations.

An approval is bound to an immutable serialized operation, platform and user.
The caller must enforce authenticated identities and provide durable audit logs.
"""
import hashlib
import json
import secrets
import threading
import time
from dataclasses import dataclass


@dataclass(frozen=True)
class Request:
    code: str
    platform: str
    user: str
    operation: bytes
    digest: str
    expires_at: float


class Approvals:
    def __init__(self, ttl=300, clock=time.monotonic):
        if ttl <= 0:
            raise ValueError('ttl must be positive')
        self._ttl = ttl
        self._clock = clock
        self._items = {}
        self._lock = threading.Lock()

    def create(self, platform, user, operation):
        if not isinstance(platform, str) or not platform or not isinstance(user, str) or not user:
            raise ValueError('authenticated platform and user required')
        if not isinstance(operation, dict) or not operation:
            raise ValueError('operation must be a nonempty object')
        payload = json.dumps(operation, sort_keys=True, separators=(',', ':'), ensure_ascii=False, allow_nan=False).encode('utf-8')
        with self._lock:
            now = self._clock()
            self._items = {code: req for code, req in self._items.items() if req.expires_at > now}
            code = secrets.token_hex(16)
            while code in self._items:
                code = secrets.token_hex(16)
            req = Request(code, platform, user, payload, hashlib.sha256(payload).hexdigest(), now + self._ttl)
            self._items[code] = req
            return req

    def decide(self, platform, user, code, approve):
        """Consume a matching request; returns immutable operation bytes on approval.

        Wrong identities cannot consume another user's request. Expired requests
        and denials never return executable content. Decisions are atomic.
        """
        if not isinstance(approve, bool):
            raise ValueError('approve must be boolean')
        with self._lock:
            req = self._items.get(code)
            if req is None:
                return None
            if req.expires_at <= self._clock():
                del self._items[code]
                return None
            if req.platform != platform or req.user != user:
                return None
            del self._items[code]
            return req.operation if approve else None

    def invalidate_all(self):
        with self._lock:
            self._items.clear()
