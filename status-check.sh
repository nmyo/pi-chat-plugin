#!/bin/sh
# Read-only deployment status; this cannot certify real platform validation.
set -u
for service in pi-telegram.service pi-qq.service; do
  active=$(systemctl is-active "$service" 2>/dev/null || true)
  enabled=$(systemctl is-enabled "$service" 2>/dev/null || true)
  printf '%s: active=%s enabled=%s\n' "$service" "${active:-unknown}" "${enabled:-unknown}"
done
printf '%s\n' '自动测试与真实平台验证结果：本命令未验证，请查看最新测试输出和验证记录。'
printf '%s\n' '审批链路验证完成前应保持服务停止、禁用；本命令不会更改服务。'
