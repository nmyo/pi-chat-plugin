# pi-chat-bridge

把 Pi 接到 Telegram、QQ 和微信。各平台运行独立桥接进程、独立会话和独立凭据；微信当前只支持绑定用户的私聊文本、审批和 `/status`，不支持附件或完整的平台命令。

一个平台的故障不影响另一个；审批和模型切换是两平台共用的能力。

```
Telegram ─┬─> bridges/telegram.py ─┐
          │                        ├─> pi-launch.js ─> Pi (RPC) ─> 模型
QQ ───────┴─> bridges/qq.js ───────┘
```

## 安装

交给 agent 自动完成，见 [docs/agent-setup.md](docs/agent-setup.md)（命令契约）和 [HANDOFF.md](HANDOFF.md)（给人看怎么交）。手动安装见 [docs/deployment.md](docs/deployment.md)。

```bash
pi install npm:pi-chat-bridge
```

或从源码：

```bash
git clone https://github.com/nmyo/pi-chat-plugin.git
cd pi-chat-bridge
pi install .
```

需要 Node.js >= 20、Python 3，以及一个可用的 Pi 安装（`@earendil-works/pi-coding-agent`）。

## 配置

### 1. Pi 启动参数

桥接自动从运行环境的 `PATH` 查找 `pi`，使用当前用户的主目录、Pi agent 目录和 Pi 默认模型；普通用户无需填写 Pi 启动参数。服务环境也必须能在 `PATH` 中找到 `pi`。已有 `pi-defaults.json` 或平台配置的 `common` 仍作为高级覆盖配置使用。

### 2. 平台凭据

平台配置文件 `platforms.json`（默认 `/etc/pi-chat-bridge/platforms.json`，权限 0600）只保存配置和路径，**不是凭据存放目录**：

```json
{
  "telegram": {
    "credentials_file": "/root/.pi/agent/chat-bridge/credentials/telegram-credentials.json",
    "session_dir": "/var/lib/pi-chat-bridge/sessions"
  },
  "qq": {
    "credentials_file": "/root/.pi/agent/chat-bridge/credentials/qq-credentials.json",
    "session_dir": "/var/lib/pi-chat-bridge/qq-sessions"
  },
  "common": {}
}
```

桥接用户凭据由 Pi 本机终端命令写入 Pi agent 目录下的 `chat-bridge/credentials/`；例如 agent 目录为 `/root/.pi/agent` 时，凭据目录是 `/root/.pi/agent/chat-bridge/credentials/`。目录权限为 `700`，文件权限为 `600`。

Telegram 和 QQ 凭据分别保存在该目录的 `telegram-credentials.json` 和 `qq-credentials.json`；微信使用 `weixin-*.json` 扫码账号文件，具体文件名以平台配置为准。

`platforms.json` 只记录路径；首次设置无需手写 `credentials_file`。默认配置文件为 `/etc/pi-chat-bridge/platforms.json`，它不是凭据目录。`common` 可覆盖 `pi-defaults.json` 的同名键。

Pi 模型服务的 API key 不属于桥接用户凭据，通常由 Pi 保存在 agent 目录下的 `auth.json`，也可能由环境变量或其他认证方式提供。不要将凭据或 API key 放入仓库、聊天消息或日志。

### 3. 启动

三端桥接各自运行独立进程。首次设置凭据后自动准备并启动对应 systemd 服务（需要管理员权限）；之后在本机 Pi 终端使用 `/tg start`、`/qq start`、`/wx start` 启动，或将 `start` 改为 `stop` 停止并取消开机启动。服务配置见 [docs/deployment.md](docs/deployment.md)。

### 本机终端设置凭据

使用 Pi 的 `pi install` 安装本包后扩展会自动加载；运行中的 Pi 执行 `/reload`。终端使用 `/tg`、`/qq` 输入凭据（以 `*` 遮蔽显示），或用 `/wx` 扫码绑定。命令拒绝 RPC 与非交互终端；凭据存放在 Pi agent 目录下 `chat-bridge/credentials/`，并在设置时自动创建私有目录。保存后会尝试启动或重启相应桥接服务。QQ 和 Telegram 更新会原子替换各自的凭据文件；首次从旧格式切换后，仅删除统一目录内不再被其他平台引用的旧普通文件。扫码前须停止微信服务，重新扫码可能使旧绑定失效。

### 微信

微信使用独立桥接进程、Pi RPC 和独立会话；当前仅支持绑定用户的私聊文本及审批，不支持附件或 chat 的全部平台命令。在 `platforms.json` 添加 `weixin`：

```json
{"weixin":{"account_file":"/root/.pi/agent/chat-bridge/credentials/weixin-account.json","session_dir":"/var/lib/pi-chat-bridge/weixin-sessions","state_dir":"/var/lib/pi-chat-bridge/weixin"}}
```

未绑定时在 Pi 本机终端使用 `/wx` 扫码；重新绑定前须停止微信服务。扫码完成后自动准备并启动微信桥接服务；也可用 `/wx start` 启动。微信私聊发送 `/status` 可查看系统状态，不经过模型。账号文件含凭据，不要复制到配置或日志。不要同时运行旧微信扩展和新桥接；两者会竞争消息。状态目录中的 `bridge.lock` 防止新桥接重复运行；启动时借助系统 `flock` 串行检查锁，PID 不存在时自动恢复，PID 仍存在或锁内容无效时须人工检查。不要删除 `bridge.lock.guard`。先保存游标再执行消息，崩溃时未处理消息可能丢失。微信暂不支持定时任务，不会改发其他平台。实际部署仍需分别验收 `/status`、普通消息和所需审批流程。

## 路径与覆盖

所有路径都可用环境变量覆盖，默认值面向常规安装：

| 变量 | 默认值 | 用途 |
| --- | --- | --- |
| `PI_PLATFORM_CONFIG` | `/etc/pi-chat-bridge/platforms.json` | 平台凭据与配置 |
| `PI_BRIDGE_CONFIG` | — | 直接以 JSON 注入上述内容，不写文件 |
| `PI_BRIDGE_STATE_DIR` | `/var/lib/pi-chat-bridge` | 模型状态、定时任务 |
| `PI_BRIDGE_UPLOADS_DIR` | `<state>/uploads` | 下载的附件 |
| `PI_AGENT_DIR` | `/root/.pi/agent` | Pi agent 目录 |
| `PI_DEFAULTS_FILE` | `./pi-defaults.json` | Pi 启动参数 |
| `PI_NODE` / `PI_PYTHON` | 当前解释器 / `/usr/bin/python3` | 子进程解释器 |

若检测到旧布局 `/etc/pi-telegram`、`/var/lib/pi-telegram`，会优先使用它们，升级不会中断。

## 命令

### 本机 Pi 终端

| 命令 | 作用 |
| --- | --- |
| `/tg`、`/qq`、`/wx` | 分别设置 Telegram、QQ 凭据或扫码绑定微信 |
| `/tg start`、`/qq start`、`/wx start` | 启动对应 systemd 服务并启用开机启动 |
| `/tg stop`、`/qq stop`、`/wx stop` | 停止对应服务并取消开机启动 |
| `/aimodel`、`/schedule`、`/sessions`、`/new` | 模型、定时任务和会话管理 |

凭据设置和服务管理命令仅限本机交互式 Pi 终端，不接受远程聊天或 RPC 调用。运行中的 Pi 使用 `/reload` 加载更新后的扩展。

### 平台私聊

Telegram 和 QQ 支持以下命令，完整清单来自 `commands.json`：

| 命令 | 作用 |
| --- | --- |
| `/start`、`/help` | 查看连接状态和命令列表 |
| `/status` | 系统与运行状态 |
| `/aimodel` | 切换模型，写入共用的 `model-state.json` |
| `/new` | 开始新会话，保留模型 |
| `/sessions` | 列出会话 |
| `/schedule` | 定时提醒，由 `extensions/session-manager.ts` 执行 |
| `/restart` | 重启当前平台服务 |
| `/update` | 更新 Pi 和插件后重启服务；加 `keep` 只更新 |
| `/reload` | 重建 Pi 子进程并重新读取会话，不重启服务 |

微信支持授权用户的私聊文本、审批回复和 `/status`，不支持上述完整命令或定时任务。平台私聊的 `/reload` 与本机 Pi 终端的扩展重载含义不同。

模型选择双向同步：桥接里切换和 Pi 内切换写同一份 `model-state.json`，启动时据此选模型。

旧版长期记忆文件保留，但不再读取或注入。

## 附件

图片、视频、语音和文件**先询问再下载**：回复「处理」才下载并交给模型，回复「否」则不保存。确认码 5 分钟内有效。

单文件上限：Telegram 20MB（Bot API 限制），QQ 5GB；图片上限 20MB（两个平台相同，超限不送模型）；磁盘剩余低于 2G 时拒绝接收。确认码不显示也不需要输入（`处理` 即可）；确认后可写要求（`处理 提取兑换码`）。多个文件同时待处理时按发送顺序编号，回 `处理 1` / `处理 2` 指定。
超限在下载前就拒绝，不会先发确认码再失败。

**带文字说明的附件**：附言会和文件一起交给模型，不会因为同时有文字就丢掉附件（旧版本只读 `text`，Telegram 的 `caption` 和 QQ 的图文同条消息都会被丢掉）。

**图片能否进入模型取决于当前模型**：`models.json` 里该模型声明了 `"input": ["text", "image"]` 才送图，否则 Pi 会静默丢弃。桥接不读凭据文件，所以能力判断在扩展里做——每轮把「该模型支持/不支持图片输入」写进系统提示词，模型看不到图时会明说，而不是猜内容。

视频、音频没有抽帧和转写能力：文件会保存，提示词明确禁止描述其内容。

**回复某条消息**时，被引用的内容会以 `[回复的消息]` / `[我的消息]` 两行送给模型；引用的是图片时，那张图会被提升为本次附件，走同一套确认下载流程。仅 Telegram 支持。

完整的功能清单、每项的边界和对应测试见 [docs/features.md](docs/features.md)。

## 安全边界

- **凭据**：`agent_dir` 下的 `auth.json`、`models.json`、`models-store.json` 及 `chat-bridge/credentials/` 的直接读取和修改请求由审批门禁拒绝；这是应用层保护，不是系统权限隔离（`extensions/approval-gate.ts`）。
- **审批**：`approval-gate.ts` 是应用层控制，防止误操作，**不是系统级隔离**。批准的命令及其子进程不受进一步限制。只审查会造成不可逆损失的操作：`rm`/`rmdir`/`shred`/`unlink`/`find -delete`/`truncate`/`git clean`/`DROP`，以及**覆盖一个已存在文件**的 `>` 重定向（新建文件不审）。
- **子进程环境**：桥接只向 Pi 转发白名单环境变量，避免把无关凭据带进子进程。
- **权限**：状态与凭据文件建议 0600。桥接通常需要 root（Pi agent 目录在 `/root` 下）。

## 文档

| 文档 | 读者 | 内容 |
| --- | --- | --- |
| [HANDOFF.md](HANDOFF.md) | 人 | 如何把安装交给 agent，以及怎么验收 |
| [AGENTS.md](AGENTS.md) | agent | 安装的执行步骤与完成判据 |
| [docs/features.md](docs/features.md) | 人 / agent | **功能清单**：每项怎么触发、边界、对应测试。增删功能必须同步更新 |
| [docs/usage.md](docs/usage.md) | 人 | 日常用法的完整说明 |
| [docs/agent-setup.md](docs/agent-setup.md) | agent | 给 agent 的命令契约、JSON 字段、必须找人的边界 |
| [docs/deployment.md](docs/deployment.md) | 人 | 手动部署、systemd、排障 |

## 开发

```bash
./check.sh                                   # 离线语法与单元测试，286 个用例
python3 -m unittest tests.test_rpc_gate      # 真实 RPC 审批冒烟测试，需要网络
./status-check.sh                            # 只读查看服务状态
```

测试在 `https` 模块边界打桩，不发起真实网络请求，也不读取主机凭据。

`./check.sh` 不需要 `pi-defaults.json` 和 `platforms.json`：需要这两份配置的用例自己写临时文件，所以一个刚克隆的目录就能跑。

目录约定：

```
bridges/      平台入口（telegram.py、qq.js、weixin.js、notify.py、cli.js）
shared/       共用模块（状态、Telegram API、审批状态）与两平台共用的文案数据
              （replies.json 同一情景的句子、media-prompts.json 附件、approval-protocol.json 审批）
lib/          路径与配置解析
extensions/   Pi 扩展入口：session-manager（会话、模型）、approval-gate（审批）
prototypes/   未接入运行链路的原型（含 purge_stale_model_claims.py 会话清理脚本）
tests/        全部测试
```

Pi 包的扩展入口以 `package.json` 的 `pi.extensions` 为准；桥接启动时加载同一组入口。Pi 宿主依赖由 Pi 提供，安装桥接 CLI 与配置服务仍按部署文档操作。

## License

[MIT](LICENSE)
