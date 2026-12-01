#!/bin/sh
# Offline checks: no credentials, model API calls, or service changes.
set -eu
cd "$(dirname "$0")"
PYTHON=${PYTHON:-python3}
NODE=${NODE:-/opt/pi-telegram/node/node}
"$PYTHON" -m py_compile ./*.py
"$NODE" --check qq.js
"$NODE" --check pi-launch.js
"$NODE" test_qq_gateway.js
"$NODE" test_qq_startup.js
"$NODE" test_qq_env.js
"$PYTHON" -m unittest -v test_approval test_policy test_executor test_telegram_gateway test_telegram_logging test_pi_launch test_model_switch test_credential_guard
printf '\nOffline checks passed. Pi RPC and real platform tests were not run.\n'
