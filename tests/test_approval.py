import sys

from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT))

import json
import threading
import unittest
from shared.approval import Approvals


class ApprovalTests(unittest.TestCase):
    def setUp(self):
        self.now = 100
        self.approvals = Approvals(ttl=10, clock=lambda: self.now)

    def test_identity_platform_and_one_time(self):
        req = self.approvals.create('qq', 'owner', {'command': 'id'})
        self.assertIsNone(self.approvals.decide('telegram', 'owner', req.code, True))
        self.assertIsNone(self.approvals.decide('qq', 'other', req.code, True))
        self.assertEqual(json.loads(self.approvals.decide('qq', 'owner', req.code, True)), {'command': 'id'})
        self.assertIsNone(self.approvals.decide('qq', 'owner', req.code, True))

    def test_denial_expiry_and_restart(self):
        a = self.approvals.create('qq', 'owner', {'command': 'id'})
        self.assertIsNone(self.approvals.decide('qq', 'owner', a.code, False))
        self.assertIsNone(self.approvals.decide('qq', 'owner', a.code, True))
        b = self.approvals.create('qq', 'owner', {'command': 'id'})
        self.now += 10
        self.assertIsNone(self.approvals.decide('qq', 'owner', b.code, True))
        c = self.approvals.create('qq', 'owner', {'command': 'id'})
        self.approvals.invalidate_all()
        self.assertIsNone(self.approvals.decide('qq', 'owner', c.code, True))

    def test_operation_immutable(self):
        op = {'command': 'id', 'args': ['a']}
        req = self.approvals.create('qq', 'owner', op)
        op['args'].append('changed')
        self.assertEqual(json.loads(self.approvals.decide('qq', 'owner', req.code, True)), {'command': 'id', 'args': ['a']})

    def test_concurrent_decision_only_once(self):
        req = self.approvals.create('qq', 'owner', {'command': 'id'})
        results = []
        threads = [threading.Thread(target=lambda: results.append(self.approvals.decide('qq', 'owner', req.code, True))) for _ in range(20)]
        for t in threads: t.start()
        for t in threads: t.join()
        self.assertEqual(sum(x is not None for x in results), 1)

    def test_decision_requires_boolean(self):
        req = self.approvals.create('qq', 'owner', {'command': 'id'})
        with self.assertRaises(ValueError): self.approvals.decide('qq', 'owner', req.code, 'false')


if __name__ == '__main__': unittest.main()
