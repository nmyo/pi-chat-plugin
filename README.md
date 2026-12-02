# Pi 通信桥接包

把 Telegram 和 QQ 两个聊天平台接到各自独立的 Pi 会话：共用的扩展、审批入口和命令目录，各自独立的服务、会话和凭据。

Pi package 安装、桥接部署和分支工作流见 [docs/deployment.md](docs/deployment.md)。Pi package 安装不会配置或启动桥接进程。

统一配置：`/etc/pi-telegram/platforms.json`；凭据和授权身份保留在受限文件中。平台入口集中在 `bridges/`，独立服务运行：

- Telegram：`bridges/telegram.py`，服务 `pi-telegram.service`，会话 `/var/lib/pi-telegram/sessions`。
- QQ 官方机器人：`bridges/qq.js`，服务 `pi-qq.service`，会话 `/var/lib/pi-telegram/qq-sessions`。

## 目录

```
extensions/       两个平台共用的 Pi 扩展（会话、模型、记忆、定时、审批）
bridges/          平台入口：telegram.py、qq.js、notify.py（定时发送）
shared/           共用模块：命令目录外的状态、Telegram API、审批状态
pi-launch.js      两个平台共用的 Pi 进程启动器
commands.json     命令清单的唯一来源
prototypes/       未接入运行链路的原型（policy、executor、supervisor）
tests/            离线单元测试与平台入口回归测试
```

## 命令

两个平台均支持 `/start`、`/help`、`/status`、`/aimodel`、`/sessions`、`/new`、`/remember`、`/memory`、`/forget`、`/schedule`、`/restart`。命令清单、`/help` 文案和 Telegram 机器人菜单都从 `commands.json` 派生，两个平台不会各自漂移。

- `/status` 由 `shared/status.py` 生成，两端输出一致。
- `/new` 开始新会话但保留模型和记忆。
- `/remember`、`/memory`、`/forget` 维护 `memory.json`（默认 `/var/lib/pi-telegram/memory.json`，权限 0600），跨会话和 `/new` 生效；每轮注入当前列表，因此 `/forget` 立即生效。
- `/restart` 只重启所在平台服务，会中断该平台正在执行的任务。
- 模型选择记录在 `model-state.json`，Pi 内切换与桥接切换写同一份记录，启动时据此选择模型。
- `/sessions` 仅列出会话；清理尚未接入统一审批，因此不可用。
- 以 `/` 开头且为单个词的未知命令回复“无此命令。”；路径（如 `/var/log`）按普通消息处理。

## 消息与附件

图片、视频、文档和语音消息**先询问**：回复“处理 <确认码>”才下载到 `/home/pi/uploads/<平台>/` 并交给模型，回复“忽略”则不保存；确认码 5 分钟内有效。单文件上限 5G；磁盘剩余空间低于 2G 时拒绝接收；超过平台下载上限时提示失败。Pi 的 RPC 只接受图片内容，视频不会直接进入模型上下文。

## 组件与边界

- `extensions/approval-gate.ts` 是 Pi 工具调用的统一审查入口；桥接器验证平台身份并转发审批。审批摘要超长时直接拒绝，不截断后放行。当前只审查删除类命令，其他工具调用直接执行——这是为便利性做的取舍，不是系统级隔离。
- `shared/approval.py` 为两个平台保存一次性审批状态；`bridges/telegram.py` 与 `bridges/qq.js` 各自维护等待中的交互。
- 受保护的代理配置：`/root/.pi/agent/auth.json`、`models.json`、`models-store.json`。读取或执行涉及它们的调用直接拒绝，不进入审批。
- `prototypes/policy.py`、`prototypes/executor.py`、`prototypes/supervisor.py` 是未接入运行链路的原型，不是当前生效的策略或部署方式。
- Pi 运行时位于 `/opt/pi-telegram/runtime`，Node 位于 `/opt/pi-telegram/node`；服务单元在 `/etc/systemd/system/`，工作目录为 `/home/pi`。配置与凭据在仓库外；检查时不要输出凭据。
- 两个 Pi 均以 root 运行。审批是防误操作的应用层控制，不是系统级隔离；批准的命令及其子进程不受进一步限制。

## 检查与部署

- `./check.sh`：不调用模型或平台 API 的本地语法和单元测试；不覆盖 TypeScript 类型检查、平台入口或真实 RPC。
- `python3 -m unittest tests.test_rpc_gate`：真实 Pi RPC 审批冒烟测试，需要已配置的模型服务和网络，结果可能受模型行为影响。
- `./status-check.sh`：只读查看两个服务的状态；不证明自动测试或真实平台验证已完成。
- 当前两个服务已启用开机自启并在运行。实测失败时按平台停止对应服务并记录证据；涉及共享审查入口的故障停止两者。真实平台验证记录见 `.scratch/`。
- 新增平台时提供独立服务、身份鉴权和会话，复用统一审查入口。
