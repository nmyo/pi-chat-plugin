# Pi 多平台桥接包

Pi package 安装、桥接部署和分支工作流见 [docs/deployment.md](docs/deployment.md)。Pi package 安装不会配置或启动桥接进程。

统一配置：`/etc/pi-telegram/platforms.json`；凭据和授权身份保留在受限文件中。平台代码集中在本目录，独立服务运行：

- Telegram：`telegram.py`，服务 `pi-telegram.service`，会话 `/var/lib/pi-telegram/sessions`。
- QQ 官方机器人：`qq.js`，服务 `pi-qq.service`，会话 `/var/lib/pi-telegram/qq-sessions`。
- `extensions/session-manager.ts`：两个平台共用的会话管理扩展，各自只操作自己的会话目录。
- `commands.json`：命令清单的唯一来源；两个桥接的已知命令、`/help` 文案和 Telegram 机器人菜单都从它派生。
- `status.py`：`/status` 的唯一实现，两个平台输出一致。`telegram_api.py`：Telegram 凭据、请求和分段发送，`telegram.py` 与 `notify.py` 共用。

两个平台均支持 `/start`、`/help`、`/status`、`/aimodel`、`/sessions`、`/new`、`/remember`、`/memory`、`/forget`、`/restart`；`/restart` 只重启所在平台服务，会中断该平台正在执行的任务。`/new` 开始新会话但保留记忆；`/sessions` 仅列出会话（清理尚未接入统一审批）。以 `/` 开头且为单个词的未知命令回复“无此命令。”；路径（如 `/var/log`）按普通消息处理。

记忆保存在 `memory.json`（默认 `/var/lib/pi-telegram/memory.json`，权限 0600），跨会话和 `/new` 生效；每轮注入当前列表，因此 `/forget` 立即生效。模型选择记录在 `model-state.json`，Pi 内切换与桥接切换写同一份记录，启动时据此选择模型。

图片、视频、文档和语音消息**先询问**：回复“处理 <确认码>”才下载到 `/home/pi/uploads/<平台>/` 并交给模型，回复“忽略”则不保存；确认码 5 分钟内有效。单文件上限 5G；磁盘剩余空间低于 2G 时拒绝接收；超过平台下载上限时提示失败。Pi 的 RPC 只接受图片内容，视频不会直接进入模型上下文。

## 组件与边界

- `extensions/approval-gate.ts` 是 Pi 工具调用的统一审查入口；桥接器验证平台身份并转发审批。审批摘要超长时直接拒绝，不截断后放行。`approval.py` 为 Telegram 保存一次性审批状态，QQ 维护独立状态。
- 受保护的代理配置：`/root/.pi/agent/auth.json`、`models.json`、`models-store.json`。读取或执行涉及它们的调用直接拒绝，不进入审批。
- `policy.py` 和 `executor.py` 是未接入运行链路的原型，不是当前生效的审批策略。其他扩展交互式对话自动取消。
- Pi 运行时位于 `/opt/pi-telegram/runtime`，Node 位于 `/opt/pi-telegram/node`；服务单元在 `/etc/systemd/system/`，工作目录为 `/home/pi`。配置与凭据在仓库外；检查时不要输出凭据。
- 两个 Pi 均以 root 运行。审批是防误操作的应用层控制，不是系统级隔离；批准的命令及其子进程不受进一步限制。

## 检查与部署

- `./check.sh`：不调用模型或平台 API 的本地语法和单元测试；不覆盖 TypeScript 类型检查、平台入口或真实 RPC。命令清单和记忆/会话命令的实测见 `.scratch/`。
- `python3 -m unittest -v test_rpc_gate`：真实 Pi RPC 模型冒烟测试，需要已配置的模型服务和网络，结果可能受模型行为影响。
- `./status-check.sh`：只读查看两个服务的状态；不证明自动测试或真实平台验证已完成。
- 当前两个服务已启用开机自启并在运行。实测失败时按平台停止对应服务并记录证据；涉及共享审查入口的故障停止两者。真实平台验证记录见 `.scratch/`。
- 新增平台时提供独立服务、身份鉴权和会话，复用统一审查入口。
