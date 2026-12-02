#!/bin/sh
# Offline checks: no credentials, model API calls, or service changes.
set -eu
cd "$(dirname "$0")"
PYTHON=${PYTHON:-python3}
NODE=${NODE:-/opt/pi-telegram/node/node}
"$PYTHON" -m py_compile bridges/*.py shared/*.py prototypes/*.py
"$NODE" --check bridges/qq.js
"$NODE" --check pi-launch.js
"$NODE" tests/test_qq_gateway.js
"$NODE" tests/test_qq_startup.js
"$PYTHON" -m unittest -v \
  tests.test_approval tests.test_policy tests.test_executor \
  tests.test_telegram_gateway tests.test_telegram_logging tests.test_pi_launch \
  tests.test_model_switch tests.test_credential_guard tests.test_shared_modules
printf '\nOffline checks passed. Pi RPC and real platform tests were not run.\n'
