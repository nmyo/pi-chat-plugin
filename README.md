# Pi 多平台桥接包

Pi package 安装、桥接部署和分支工作流见 [docs/deployment.md](docs/deployment.md)。Pi package 安装不会配置或启动桥接进程。

统一配置：`/etc/pi-telegram/platforms.json`；凭据和授权身份保留在受限文件中。平台代码集中在本目录，独立服务运行：

- Telegram：`telegram.py`，服务 `pi-telegram.service`，会话 `/var/lib/pi-telegram/sessions`。
- QQ 官方机器人：`qq.js`，服务 `pi-qq.service`，会话 `/var/lib/pi-telegram/qq-sessions`。
- `extensions/session-manager.ts`：两个平台共用的会话管理扩展，各自只操作自己的会话目录。

两个平台均支持 `/start`、`/status`、`/sessions help` 和 `/restart`；重启命令只重启所在平台服务，会中断该平台正在执行的任务。会话清理确认目前已禁用，尚未接入统一审批。

## 组件与边界

- `extensions/approval-gate.ts` 是 Pi 工具调用的统一审查入口；桥接器验证平台身份并转发审批。`approval.py` 为 Telegram 保存一次性审批状态，QQ 维护独立状态。
- `policy.py` 和 `executor.py` 是未接入运行链路的原型，不是当前生效的审批策略。其他扩展交互式对话自动取消。
- Pi 运行时位于 `/opt/pi-telegram/runtime`，Node 位于 `/opt/pi-telegram/node`；服务单元在 `/etc/systemd/system/`，工作目录为 `/home/pi`。配置与凭据在仓库外；检查时不要输出凭据。
- 两个 Pi 均以 root 运行。审批是防误操作的应用层控制，不是系统级隔离；批准的命令及其子进程不受进一步限制。

## 检查与部署

- `./check.sh`：不调用模型或平台 API 的本地语法和单元测试；不覆盖 TypeScript 类型检查、平台入口或真实 RPC。
- `python3 -m unittest -v test_rpc_gate`：真实 Pi RPC 模型冒烟测试，需要已配置的模型服务和网络，结果可能受模型行为影响。
- `./status-check.sh`：只读查看两个服务的状态；不证明自动测试或真实平台验证已完成。
- 审批链路完成并通过自动测试和各平台真实验证前，保持两个服务停止、禁用。实测失败时停止相关服务，记录证据；各平台验证成功后才启用其开机自启。
- 新增平台时提供独立服务、身份鉴权和会话，复用统一审查入口。
