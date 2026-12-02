import sys

from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT))

import unittest
from unittest.mock import patch
from prototypes import executor
from shared.approval import Approvals

class ExecutorTests(unittest.TestCase):
    def setUp(self):
        executor.approvals = Approvals()

    def test_approval_is_bound_and_single_use(self):
        req = executor.dispatch({'action':'create','platform':'qq','user':'owner','operation':{'type':'root_shell','command':'id'}})
        with patch('prototypes.executor.subprocess.run') as run:
            run.return_value.returncode = 0
            run.return_value.stdout = b'ok'
            wrong = executor.dispatch({'action':'decide','platform':'telegram','user':'owner','code':req['code'],'approve':True})
            self.assertFalse(wrong['executed'])
            run.assert_not_called()
            ok = executor.dispatch({'action':'decide','platform':'qq','user':'owner','code':req['code'],'approve':True})
            self.assertTrue(ok['executed'])
            self.assertEqual(run.call_args.args[0], ['/bin/bash','-c','id'])
            self.assertFalse(executor.dispatch({'action':'decide','platform':'qq','user':'owner','code':req['code'],'approve':True})['executed'])
            self.assertEqual(run.call_count, 1)

    def test_denial_never_executes(self):
        req = executor.dispatch({'action':'create','platform':'qq','user':'owner','operation':{'type':'root_shell','command':'id'}})
        with patch('prototypes.executor.subprocess.run') as run:
            self.assertFalse(executor.dispatch({'action':'decide','platform':'qq','user':'owner','code':req['code'],'approve':False})['executed'])
            self.assertFalse(executor.dispatch({'action':'decide','platform':'qq','user':'owner','code':req['code'],'approve':True})['executed'])
            run.assert_not_called()

    def test_unknown_operations_denied(self):
        with self.assertRaises(ValueError):
            executor.dispatch({'action':'create','platform':'qq','user':'owner','operation':{'type':'root_shell','command':'id','extra':True}})

if __name__ == '__main__': unittest.main()
