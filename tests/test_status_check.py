"""status-check reports all bridge services without changing them."""
import os
from pathlib import Path
import subprocess
import tempfile
import unittest

ROOT = Path(__file__).resolve().parent.parent


class StatusCheckTests(unittest.TestCase):
    def test_reports_each_service_using_only_read_only_systemctl_queries(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            log = root / 'calls'
            systemctl = root / 'systemctl'
            systemctl.write_text('#!/bin/sh\nprintf "%s\\n" "$*" >> "$STATUS_TEST_LOG"\ncase "$1" in is-active) echo active;; is-enabled) echo enabled;; *) exit 1;; esac\n')
            systemctl.chmod(0o755)
            env = {**os.environ, 'PATH': directory + os.pathsep + os.environ.get('PATH', ''), 'STATUS_TEST_LOG': str(log)}
            result = subprocess.run(['sh', str(ROOT / 'status-check.sh')], env=env, text=True, capture_output=True, timeout=10, check=True)
            services = ['pi-telegram.service', 'pi-qq.service', 'pi-weixin.service']
            for service in services:
                self.assertIn(f'{service}: active=active enabled=enabled', result.stdout)
            self.assertEqual(log.read_text().splitlines(), [f'{action} {service}' for service in services for action in ('is-active', 'is-enabled')])
            self.assertIn('未验证', result.stdout)


if __name__ == '__main__':
    unittest.main()
