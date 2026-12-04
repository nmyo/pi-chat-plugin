# pi-chat-bridge 安装与配置

本文件是给 agent 执行的操作手册。按顺序做完，每步都有完成判据：**判据不满足就不要进入下一步**，也不要声称安装完成。

面向人类读者的说明见 `README.md`（概览）、`docs/deployment.md`（详细背景）、`docs/usage.md`（日常用法）。三者都是背景材料，本文件是唯一的执行顺序。

## 边界

- 需要 root（`agent_dir` 默认在 `/root` 下）。
- 需要 Linux + systemd、Python 3.9+、Node.js 20+、已配置好模型的 Pi。
- 凭据只能由人提供。**不要**编造、猜测或从别处复制 token。
- 写入或读取凭据时：不回显、不写进日志、不作为命令行参数（会出现在 `ps` 和 shell history 里）。

## 0. 先问人，只问一次

开工前拿到这两组值。一次问清，避免中途反复打断：

1. **平台**：只要 Telegram、只要 QQ、还是两个都要。
2. **凭据**（按所选平台）：
   - Telegram：bot token（`123456789:AA...`）、允许使用的 Telegram user_id（数字）
   - QQ：AppID、AppSecret、允许使用的用户 openid

拿不到就不要继续。停在收集阶段并说明缺什么。

## 1. 安装

```sh
npm install -g pi-chat-bridge
BRIDGE=$(npm root -g)/pi-chat-bridge
```

源码安装时改用 clone 目录，`BRIDGE` 指向它。

**完成判据**

```sh
test -f "$BRIDGE/pi-launch.js" && test -f "$BRIDGE/bridges/cli.js" && echo ok
```

必须输出 `ok`。

## 2. Pi 启动参数

```sh
test -f "$BRIDGE/pi-defaults.json" || cp "$BRIDGE/pi-defaults.example.json" "$BRIDGE/pi-defaults.json"
```

这四个值必须指向本机真实路径，逐个确认存在后再写入：

```sh
command -v node                                   # node
node -p "require.resolve('@earendil-works/pi-coding-agent/dist/cli.js')" || \
  npm root -g                                   # 拼出 cli 路径
ls -d "${PI_CODING_AGENT_DIR:-$HOME/.pi/agent}"   # agent_dir
pwd                                               # work_dir
```

编辑 `$BRIDGE/pi-defaults.json`：`node`、`cli`、`work_dir`、`agent_dir` 填绝对路径；`provider`/`model` 填人指定的模型，未指定则保留示例值。

**完成判据**

```sh
node -e '
const c=require(process.argv[1]);
const fs=require("fs");
const miss=["node","cli","work_dir","agent_dir"].filter(k=>!c[k]||!fs.existsSync(c[k]));
if(miss.length){console.error("missing:",miss.join(","));process.exit(1)}
console.log("ok", c.provider, c.model);
' "$BRIDGE/pi-defaults.json"
```

必须输出 `ok <provider> <model>`，且没有 `missing:`。

## 3. 凭据与平台配置

先建目录和空的凭据文件。**已存在的文件不要覆盖**——重跑时人可能已经填好了：

```sh
install -d -m 700 /etc/pi-chat-bridge
for f in telegram-token qq-appid qq-secret qq-owner; do
  test -e "/etc/pi-chat-bridge/$f" || install -m 600 /dev/null "/etc/pi-chat-bridge/$f"
done
```

逐个写入人给的值。用 `read -r -s` 读取，`printf %s` 写入，不要回显：

```sh
read -r -s -p 'telegram token: ' v; printf %s "$v" > /etc/pi-chat-bridge/telegram-token; unset v
```

`platforms.json`：只填所选平台，未使用的平台整段删除。`user_id` 是**数字**，不要写成字符串。

```json
{
  "telegram": {
    "user_id": 123456789,
    "token_file": "/etc/pi-chat-bridge/telegram-token",
    "session_dir": "/var/lib/pi-chat-bridge/sessions"
  },
  "qq": {
    "appid_file": "/etc/pi-chat-bridge/qq-appid",
    "secret_file": "/etc/pi-chat-bridge/qq-secret",
    "user_openid_file": "/etc/pi-chat-bridge/qq-owner",
    "session_dir": "/var/lib/pi-chat-bridge/qq-sessions"
  },
  "common": {}
}
```

两个平台的 `session_dir` 必须不同。状态目录：

```sh
install -d -m 700 /var/lib/pi-chat-bridge \
  /var/lib/pi-chat-bridge/sessions \
  /var/lib/pi-chat-bridge/qq-sessions
```

**完成判据**

```sh
node -e '
const fs=require("fs"),p="/etc/pi-chat-bridge/platforms.json";
const c=JSON.parse(fs.readFileSync(p,"utf8"));
const bad=[];
for(const [k,v] of Object.entries(c)){
  if(k==="common") continue;
  const userKey = k==="telegram" ? "user_id" : "user_openid_file";
  if(typeof v.user_id==="string") bad.push(k+": user_id 是字符串");
  for(const f of ["token_file","appid_file","secret_file","user_openid_file"]){
    if(!v[f]) continue;
    if(!fs.existsSync(v[f])) bad.push(k+": 缺 "+v[f]);
    else if(!fs.readFileSync(v[f],"utf8").trim()) bad.push(k+": 空 "+v[f]);
  }
  if(!v.session_dir) bad.push(k+": 缺 session_dir");
}
const dirs=Object.values(c).filter(v=>v&&v.session_dir).map(v=>v.session_dir);
if(new Set(dirs).size!==dirs.length) bad.push("session_dir 重复");
if(bad.length){console.error(bad.join("\n"));process.exit(1)}
console.log("ok", Object.keys(c).filter(k=>k!=="common").join(","));
' && stat -c '%a %n' /etc/pi-chat-bridge/*
```

必须输出 `ok <平台名>`，且权限全部是 `600`（目录 `700`）。凭据文件为空说明人没填，回去问，不要继续。

## 4. 前台冒烟

**先确认对应服务没有在跑**。systemd 服务活着时再跑一个前台实例，Telegram 会返回 409，日志刷 `HTTPError; retrying`——那是自己造出来的，不是配置问题。

```sh
systemctl is-active <单元> && die "先 systemctl stop <单元>"
```

首次安装时服务还不存在，这步通常无事可做；重装或改配置时必须做。

```sh
timeout 25 pi-chat-bridge telegram    # 或 qq
```

**完成判据**

- QQ：标准输出出现 `QQ gateway ready`（这是日志行，不是发给用户的消息）。
- Telegram：终端里看不到启动字样，`机器人服务已启动。` 是**发给用户**的 Telegram 消息。判据是服务在跑且没有抛异常：

```sh
# Telegram 用这个：进程存活到 timeout 结束，且日志无 traceback
timeout 25 pi-chat-bridge telegram; echo "exit=$?"
```

`exit=124` 表示被 timeout 正常终止，即进程一直活着——这是期望结果。出现 `exit=1` 或 traceback 就是失败，按「失败处理」排查。

这一步能过，说明凭据、模型配置和出站网络都对。

## 5. systemd

写 `/etc/systemd/system/pi-telegram.service` 和 `pi-qq.service`，模板见 `docs/deployment.md`。`ExecStart` 用 `command -v pi-chat-bridge` 的实际路径。

```sh
systemctl daemon-reload
systemctl enable --now <只选实际部署的单元>
```

**只在第 4 步通过后才 enable**，否则配置错误会变成开机反复重启。

**完成判据**

```sh
systemctl is-active pi-telegram pi-qq    # 只看实际部署的
journalctl -u <单元> -n 20 --no-pager
```

状态必须是 `active`，日志里没有连续出现 `failed` 或 `HTTPError; retrying`。

## 6. 门禁（三道，全部通过才算装好）

每道都要实际执行，不能靠推断。

**G1 离线测试**

```sh
cd "$BRIDGE" && NODE=$(command -v node) ./check.sh
```

必须 `OK`，且 `Ran N tests` 中无 FAILED。

**G2 系统状态往返**

请人在所选平台的私聊里发 `/status`，应收到 CPU/内存/磁盘的真实数字。这条不经过模型，能区分"桥接通了"和"模型通了"。

**G3 模型往返**

请人发一条普通问题（如「一句话说明你在哪个平台」），应收到回复且内容合理。

G2 过、G3 不过 = 桥接正常但模型或凭据有问题，去查 `pi-defaults.json` 和 Pi 自己的 `auth.json`。

## 失败处理

| 现象 | 处理 |
| --- | --- |
| `Missing .../pi-defaults.json` | 回到第 2 步 |
| 启动即退出 | 用前台方式跑（第 4 步）直接看报错 |
| 连续 `HTTPError; retrying` | 同 bot 有第二个进程轮询（409）。`pgrep -af "bridges/telegram.py"` 应只有一个 |
| 服务 active 但没回复 | 发消息的账号必须等于配置的 `user_id`/`openid`，其他账号被静默忽略 |
| `/status` 无反应 | 查 `journalctl`；确认出站到 `api.telegram.org:443` 或 `api.bot.qq.com:443` 可达 |
| 有回复但报模型错 | Pi 侧模型配置问题，与桥接无关 |

## 不要做的事

- 不要跨平台复用 `session_dir`。
- 不要把凭据写进 `platforms.json`、命令行参数、日志或提交记录。
- 不要在 G2/G3 完成前告诉用户"已安装完成"。
- 不要在未通过第 4 步时 enable 服务。
- 不要为了"让检查通过"而放宽判据。

## 给 agent 的接口

配置与自检由 `bridges/cli.js` 暴露，契约写在 `docs/agent-setup.md`：

- `pi-chat-bridge doctor --json`：逐项就绪状态。`ok` 表示没有任何失败，`blocking_ok` 表示能启动，`needs_human` 表示必须找人。
- `pi-chat-bridge init --json`：探测本机路径写配置骨架，不覆盖已有文件，不生成凭据。
- `pi-chat-bridge selftest --json`：真启动一次桥接，几秒内退出即失败。

这三条不提问、可重复执行、退出码只有 0/1。改动它们要同步 `docs/agent-setup.md` 与 `tests/test_cli_agent.py` / `tests/test_agent_setup_doc.py`。

## 开发约定（不用于安装）

布局：`bridges/` 平台入口，`shared/` 共用模块与文案数据（`*.py` 逻辑、`*.json` 用户可见措辞），`lib/` 路径与配置解析，`extensions/` Pi 扩展，`prototypes/` 未接入链路的原型，`tests/` 全部测试。新增文件按角色入目录。

测试要跑真实代码路径。读源码再断言字符串只在**没有行为等价物**时才用：跨语言一致性（`BRIDGE_ENV`）、禁止第二份实现（`assertNotIn`）。这类测试必须先断言提取/捕获结果非空，否则改名或改结构后测试会空转通过。

**功能变更必须同步 `docs/features.md`**，与代码同一个提交。那份文件是「系统能做什么」的唯一真相源，`tests/test_features_doc.py` 会检查：

- 它点名的测试文件与用例真实存在（改测试名而不同步文档 → 红）
- 附件上限与 `bridges/telegram.py` 的常量一致（改上限而不同步 → 红）
- `commands.json` 里每个命令都在文档里有位置（加命令而不同步 → 红）
- 没有文档再把 20MB 写成 5G

所以「更新文档」不是收尾工作，是让测试变绿的一部分。只改措辞时更新对应数据文件（`shared/replies.json`、`shared/media-prompts.json`、`shared/approval-protocol.json`、`commands.json`），并确认文档里的措辞没有抄第二份。

**一句话一个家**：两个平台都会说的句子进 `shared/replies.json`；只有一端会说的留在那一端。`tests/test_reply_wording.py` 会逐条检查共享句子没有在桥接里被重抄，重抄即红。

Issues 与 spec 以 Markdown 存放在 `.scratch/`（已被 git 忽略）。见 `docs/agents/issue-tracker.md`、`docs/agents/triage-labels.md`、`docs/agents/domain.md`。
