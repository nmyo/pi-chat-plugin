# 给 agent 的接入手册

这份文件是给人之外的第二个读者写的：一个要在这台机器上把 pi-chat-bridge 配起来的 agent。整篇是可执行步骤，不需要先读 `docs/deployment.md`。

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

自动探测 `node`、Pi CLI、`work_dir`（家目录）、`agent_dir`，写出：

- `pi-defaults.json`（`PI_DEFAULTS_FILE`，默认包根）
- `platforms.json`（`PI_PLATFORM_CONFIG`，默认 `/etc/pi-chat-bridge/platforms.json`），权限 `0600`

**不会**覆盖已存在的文件，除非加 `--force`。**不会**生成任何凭据值：`token_file` 只写一个路径，`user_id` 写 `0` 当占位。

返回：

```json
{"ok": false, "files": [{"path": "...", "written": true, "replaced": false}]}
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
- `blocking_ok`：所有阻断启动的项都过。`ok` 为 false 但它是 true，说明「能启动，但有次要不满足」。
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

## 标准流程

```
1. init --json                     → 看 files[].written
2. doctor --json                   → 记下 failed
3. 修自己修得了的（路径、目录、JSON 语法、unit 文件、权限）
4. doctor --json                   → 直到 needs_human 只剩凭据类
5. 【停】把 needs_human 交给用户，请人填凭据
6. 人填完后 doctor --json          → 应为 ok: true
7. selftest --json                 → 确认真能跑
8. 装 systemd unit，systemctl enable --now
9. journalctl -u pi-telegram-bridge -n 20  → 确认 active、无 err
10. 交回用户：请他在平台上发一条消息做端到端验证
```

## 你修得了的

- `pi-defaults.json` / `platforms.json` 的路径、字段、JSON 语法
- 目录不存在、不可写（`mkdir -p`、`chmod`）
- 解释器路径错（`command -v node`、`readlink -f $(command -v pi)`）
- 写 systemd unit、`daemon-reload`、`enable --now`
- 读 `journalctl` 判断服务状态

## 你修不了、必须找人的

- **申请凭据**：Telegram 的 @BotFather、QQ 开放平台；微信由用户在 Pi 本机终端通过 `/wx` 扫码绑定。涉及账号登录和审核。
- **填凭据值**：即使拿到了也不该由你转述进对话——聊天记录会留存。让人直接写文件。
- **授权白名单**：`user_id` / owner openid 决定谁能用这个机器人。填错等于开放给陌生人。三个平台都可以再用 `user_ids` 允许几个人一起用（每人一个子进程和一份会话，见 `docs/features.md` 第 14 节）；凭据里那个账号总能用，不用写进列表，加账号直接写进 `user_ids` 再重启服务；本机终端的 `/tg`、`/qq`、`/wx` 可以用 `user` 查看名单、`deluser` 删一项。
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

命令行选项 `--config`、`--defaults`、`--state` 分别等价于前三个变量。

## 别做的事

- 别把 `ok: false` 说成「已就绪」。
- 别在看到 `needs_human` 时自己编一个 `user_id` 或 token 占位值当配置完成。
- 别把凭据内容打印出来或写进日志。`doctor` 只检查凭据文件非空，从不回显内容。
- 别在 `selftest` 通过后就断言「端到端可用」——它只证明进程能起来。
- 别对已经有 `Initial commit` 或内容的远端仓库直接强推。
