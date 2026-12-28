# pi-chat-bridge

通过 Telegram、QQ 或微信与主机上的 Pi 对话。每个平台独立运行，消息按会话处理。可以只启用一个平台。

## 平台私聊

| 功能 | Telegram | QQ | 微信 |
| --- | --- | --- | --- |
| 谁能使用 | 主用户及其批准的用户 | 机器人管理员 | 每个机器人只回复绑定账号 |
| 文字、切换模型、新会话、查看状态 | 支持 | 支持 | 支持 |
| 附件 | 最大 20 MB | 最大 5 GB | 最大 5 GB |
| 定时提醒 | 需验证定时服务 | 另需主动消息权限 | 不支持 |
| 本机配置命令 | `/tg` | `/qq` | `/wx` |

QQ 还支持[绑定群聊](docs/deployment.md#qq-群聊)。绑定后，群成员可 @机器人 进行文字问答；按群和成员分别保留历史，不加载私聊工具和扩展。

## 快速安装

准备隔离的 Linux 主机、systemd、Node.js ≥ 22.19.0、Python ≥ 3.9 和已配置模型的 Pi。先读[安全部署要求](HARDENING.md)：桥接服务以 root 运行，Pi 任务必须使用各平台独立的低权限账号。授权私聊用户可以让该账号执行命令、修改文件，同平台用户之间没有系统级隔离。

在管理员控制、任务账号可读但不可写的安装目录中运行：

```bash
git clone https://github.com/nmyo/pi-chat-plugin.git
cd pi-chat-plugin
pi install .
export BRIDGE="$PWD"
node "$BRIDGE/bridges/cli.js" --help
```

建议把插件主体放在固定目录（例如 `/opt/pi-chat/plugin`），不要使用提交哈希或随机字符串目录；升级时直接覆盖该目录中的版本文件。这一步只注册扩展，不代表机器人已经上线。部署时在管理员终端运行 `scripts/ensure-ffmpeg.sh` 和 `scripts/ensure-ytdlp.sh`，补齐视频抽帧与在线视频下载工具。

1. 按[部署手册](docs/deployment.md)配置任务账号、目录和服务。只准备要启用的平台。
2. 在本机 Pi 终端设置凭据。Telegram 需要机器人令牌和主用户数字 ID；QQ 需要 AppID、AppSecret 和管理员私聊配对；微信扫码绑定。不要把凭据或配对码发给助手。
3. 检查所选平台，例如 `node "$BRIDGE/bridges/cli.js" doctor --platform telegram --json`。确认服务没有重复实例，再按部署手册验证。
4. 在每个平台分别发 `/status` 和一条普通问题。前者验证桥接，后者验证模型。只有两者都收到预期回复，才算完成消息往返验收。

## 交给助手安装

可直接复制以下要求，替换平台名称：

> 请按 docs/deployment.md 和 HARDENING.md 为我部署 Telegram。先检查已有配置和服务，不覆盖数据、不重复轮询。需要凭据或授权决定时停下，由我在本机操作。交付时报告版本、配置路径、任务账号、检查结果和回滚方式，区分已验证与仍需我发消息验证的部分。

## 文档导航

- [使用指南](docs/usage.md)：发送消息、停止任务、切换模型、控制上下文和管理账号。
- [部署手册](docs/deployment.md)：安装、配置、升级、回滚、卸载和排障。
- [安全说明](HARDENING.md)：账号隔离、目录权限、迁移和降权验证。
- [功能清单](docs/features.md)：平台差异、限制、术语和测试依据。
- [自动化接口](docs/agent-setup.md)：部署顺序、CLI 返回值和验收要求。

## 开发与许可

源码目录运行 `./check.sh` 做离线检查，`./status-check.sh` 只查看服务状态。两者都不能证明真实平台收发正常。扩展入口见 `package.json` 的 `pi.extensions`。

[MIT](LICENSE)
