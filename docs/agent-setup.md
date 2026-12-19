# 自动化配置与验收

本手册定义 CLI 的输入、输出和交付标准。执行前阅读[权限要求](../HARDENING.md)和[部署步骤](deployment.md)。所有示例中，`BRIDGE` 是实际包根目录。

## 契约

| 项 | 值 |
|---|---|
| 入口 | `node "$BRIDGE/bridges/cli.js" <command>`，`$BRIDGE` 是包根目录；把这个目录 `npm link` 后也可用 `pi-chat-bridge <command>` |
| 退出码 | `0` 成功 / `1` 有问题（含用法错误）。只有这两种 |
| 机器可读输出 | 在 `doctor`、`init`、`selftest` 后加 `--json` |
| 交互 | 无。不会提问、不会等输入、不读 stdin |
| 幂等 | 除 `init --force` 外都可重复执行 |

`check` 是例外：在源码检出里它跑测试套件（可能很慢），在安装包里它是 `doctor` 的别名。要稳定的机器输出，用 `doctor` 而不是 `check`。

## 三条命令

```bash
BRIDGE=<包根目录>                       # 源码检出目录
node "$BRIDGE/bridges/cli.js" init --json      # 探测本机、写配置骨架
node "$BRIDGE/bridges/cli.js" doctor --json    # 报告就绪状态
node "$BRIDGE/bridges/cli.js" selftest --json  # 真启动一次，验证不是「文件都在但跑不起来」
```

### init

生成空的启动覆盖配置和仅含 Telegram 示例的平台配置。若只部署 QQ 或微信，不要把 Telegram 占位项当成已启用的平台。输出文件：

- `pi-defaults.json`（`PI_DEFAULTS_FILE`，默认包根）
- `platforms.json`（`PI_PLATFORM_CONFIG`，默认 `/etc/pi-chat-bridge/platforms.json`），权限 `0600`

**不会**覆盖已存在的文件，除非加 `--force`。**不会**生成任何凭据值：`token_file` 只写一个路径，`user_id` 写 `0` 当占位。

返回：

```json
{"ok": true, "files": [{"path": "...", "written": true, "replaced": false}]}
```

`written: false` 表示跳过了（已存在），此时 `ok` 是 `false`——别把它当成功。

### doctor

```json
{
  "ok": false,
  "blocking_ok": false,
  "failed": ["telegram.user_id", "telegram.token_file"],
  "blocking": ["telegram.user_id", "telegram.token_file"],
  "needs_human": ["telegram.user_id", "telegram.token_file"],
  "items": [
    {"id": "telegram.token_file", "ok": false, "detail": "/etc/... 不存在",
     "fix": "把真实的 bot token 写进该文件，权限 600（这一步需要人来做）", "blocking": true}
  ]
}
```

怎么读：

- `ok`：所有检查项都过。为 `false` 时**不要**向用户报告「配置好了」。
- `blocking_ok`：未发现阻断项，不代表进程一定能启动或完成任务。
- `failed`：失败的项 id，逐条修。
- `needs_human`：**必须由人处理的项**。见到非空就停下来找用户，不要自己猜、不要自己造值。
- `items[].fix`：每项失败都带下一步。没有 `fix` 的失败项是 bug。

用 `--platform telegram` 只看一个平台（可重复）。

### selftest

启动每个已配置的桥接，等 `--timeout` 秒（默认 8）。几秒内就退出 = 失败，`stderr` 字段里是桥接自己给出的原因。

```json
{"ok": false, "platforms": [
  {"platform": "telegram", "started": false, "reason": "启动后立即退出，退出码 1",
   "stderr": "[telegram] 读不了 bot token：..."}
]}
```

`started: true` 只代表「活过了这几秒」，不代表收发正常。真正的端到端要人在平台上发一条消息。

**这会真的启动桥接**，所以只在配置完成后跑。跑完不留进程（先 SIGTERM，3 秒后 SIGKILL）。

## 从接手到交付

1. 向用户确认平台、已有服务和维护窗口。记录配置路径、当前版本和可回滚版本。不要把凭据值复制进记录。
2. 新安装用 `init --json` 检查 `files[].written`；已有安装先运行 `doctor --json`。用 `--platform telegram` 等选项限制诊断范围，可重复指定。按 `failed` 和 `fix` 排查，不把 `needs_human` 当成完整权限审计。
3. 配置独立 worker 和目录。请用户在主机的 Pi 终端进行凭据设置、管理员确认或扫码，保存后检查是否已经自动启动服务。再次诊断；若 `ok` 为 false，列出剩余问题，不宣称完成。
4. 在获准的维护窗口内，仅对已停止的实例运行 `selftest --json --platform telegram` 等检查。目标服务在线时跳过此项，直接核验现有实例，避免重复轮询。
5. 核对单元和实际任务身份后，再启用所需服务。交付时逐平台记录下面三项结果；没有真实回执的项标为“待验证”。

| 检查 | 通过条件 | 失败时先查 |
| --- | --- | --- |
| G1 离线 | 同版本源码的 `./check.sh` 成功 | 依赖版本、源码与测试是否完整 |
| G2 状态 | 授权用户私聊发送 `/status` 并收到系统指标 | 平台连接、授权、是否重复轮询 |
| G3 模型 | 用户另发普通问题，收到与问题相关的回答 | worker 权限、模型访问和网络 |

交付清单包括版本、服务名、配置与备份路径、回滚步骤、各项结果及未完成原因。服务 `active` 不能替代 G2；G2 不调用模型，不能替代 G3。不要用模拟回复代替用户确认。

## 你修得了的

- `pi-defaults.json` / `platforms.json` 的路径、字段、JSON 语法
- 目录不存在、不可写（`mkdir -p`、`chmod`）
- 解释器路径错（`command -v node`、`readlink -f $(command -v pi)`）
- 写 systemd unit、`daemon-reload`、`enable --now`
- 读 `journalctl` 判断服务状态

## 你修不了、必须找人的

- **申请凭据**：Telegram 的 @BotFather、QQ 开放平台；微信由用户在 Pi 本机终端通过 `/wx` 扫码绑定。涉及账号登录和审核。
- **填写凭据**：由用户在本机 Pi 终端用 `/tg`、`/qq` 或 `/wx` 操作，不能通过聊天转述。
- **授权白名单**：QQ 私聊仅管理员；核实并绑定群后所有成员均可 @ 机器人提问；Telegram 凭据中的主用户决定是否批准新账号。让申请人私聊机器人，主用户核实 ID 后按提示批准；获准用户共享平台专用低权限执行账号。部署前必须按 `HARDENING.md` 配置 worker。微信仍为一账号一机器人。见 `docs/features.md` 第 14 节。
- **`sudo`**：没有免密 sudo 时，`/etc` 与 systemd 那步会失败。要人给权限。

## 环境变量

| 变量 | 作用 | 默认 |
|---|---|---|
| `PI_DEFAULTS_FILE` | `pi-defaults.json` 路径 | 包根 |
| `PI_PLATFORM_CONFIG` | `platforms.json` 路径 | `/etc/pi-chat-bridge/platforms.json` |
| `PI_BRIDGE_STATE_DIR` | 会话与状态目录 | `/var/lib/pi-chat-bridge` |
| `PI_BRIDGE_CONFIG` | 直接传 platforms JSON（容器用） | 无 |
| `PI_AGENT_DIR` | Pi 的 agent 目录 | `/root/.pi/agent` |
| `PI_NODE` / `PI_PYTHON` | 指定解释器 | `node` / `/usr/bin/python3` |

命令行选项 `--defaults`、`--config`、`--state` 分别对应 `PI_DEFAULTS_FILE`、`PI_PLATFORM_CONFIG`、`PI_BRIDGE_STATE_DIR`。

## 别做的事

- 别把 `ok: false` 说成「已就绪」。
- 别在看到 `needs_human` 时自己编一个 `user_id` 或 token 占位值当配置完成。
- 别把凭据内容打印出来或写进日志。`doctor` 只检查凭据文件非空，从不回显内容。
- 别在 `selftest` 通过后就断言「端到端可用」——它只证明进程能起来。
