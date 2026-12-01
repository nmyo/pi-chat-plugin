# 01: Telegram 单次操作审批闭环

**What to build:** 授权用户在 Telegram 收到具体操作的审批摘要后，可以批准或拒绝；只有获准操作执行。

**Blocked by:** None (can start immediately)

**Status:** ready-for-agent

- [ ] 审批请求展示操作摘要和当前权限，同意后执行，拒绝后阻止。
- [ ] 未授权身份无法审批；确认码使用后不能再次生效。
- [ ] 消息发送失败时操作不执行，平台消息入口测试验证上述行为。
