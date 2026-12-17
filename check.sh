#!/bin/sh
# Offline checks: no credentials, model API calls, or service changes.
#
# Runs from a plain checkout and from an installed package, so it resolves the
# interpreters from the environment instead of assuming one host layout.
set -eu
cd "$(dirname "$0")"
PYTHON=${PYTHON:-python3}
NODE=${NODE:-$(command -v node || true)}
if [ -z "$NODE" ]; then
  echo "node not found; set NODE=/path/to/node" >&2
  exit 1
fi

# lib/ and bridges/cli.js are part of the published package and must compile too.
"$PYTHON" -m py_compile bridges/*.py shared/*.py lib/*.py prototypes/*.py
"$NODE" --check bridges/qq.js
"$NODE" --check bridges/cli.js
"$NODE" --check pi-launch.js
"$NODE" --check lib/config.js
"$NODE" --check lib/model-command.js
"$NODE" --check lib/pi-commands.js
"$NODE" --check lib/builtin-command.js
"$NODE" --check lib/chat-state.js
"$NODE" --check lib/whitelist.js
"$NODE" --check shared/progress.js
"$NODE" --check shared/child-lifecycle.js
sh -n scripts/package.sh
sh -n scripts/check-release-tag.sh
"$NODE" tests/test_qq_gateway.js
"$NODE" tests/test_qq_startup.js
"$NODE" tests/test_progress.js
"$NODE" tests/test_child_idle.js
"$NODE" --test tests/test_chat_state.js tests/test_whitelist_commands.js tests/test_diagnose.js tests/test_credential_args.mjs tests/test_wx_scan.mjs tests/test_credential_paths.js tests/test_weixin_lock.js tests/test_weixin_accounts.js tests/test_weixin_bridge.js tests/test_weixin_rpc.js tests/test_weixin_login.js tests/test_credentials.js tests/test_credential_commands.js tests/test_credentials_terminal.js tests/test_service_manager.js
"$NODE" tests/test_probe_endpoint.mjs
"$NODE" tests/test_approval_gate.mjs
"$NODE" --test tests/test_review.mjs
"$NODE" tests/test_purge_projection.mjs
"$NODE" tests/test_model_capability.mjs
"$NODE" tests/test_schedule_cleanup.mjs
"$NODE" tests/test_extension_wiring.mjs
"$NODE" tests/test_pi_builtin_commands.mjs
"$NODE" tests/test_session_commands.mjs
"$PYTHON" -m unittest -v \
  tests.test_approval tests.test_policy tests.test_executor \
  tests.test_telegram_gateway tests.test_telegram_multi tests.test_telegram_logging tests.test_pi_launch \
  tests.test_model_switch tests.test_model_command tests.test_builtin_command tests.test_approval_protocol tests.test_shared_modules \
  tests.test_command_catalog tests.test_purge_stale_model_claims \
  tests.test_media tests.test_media_wiring tests.test_retention \
  tests.test_bridge_env tests.test_config_parity tests.test_telegram_api tests.test_notify \
  tests.test_cli tests.test_supervisor tests.test_features_doc tests.test_status_check \
  tests.test_reply_wording tests.test_no_missing_imports tests.test_startup_config tests.test_path_defaults tests.test_cli_agent tests.test_agent_setup_doc \
  tests.test_progress tests.test_package_zip tests.test_update tests.test_pi_package_install
printf '\nOffline checks passed. Pi RPC and real platform tests were not run.\n'
