# 安装与部署

## Pi package

Pi 1.7.0 的 package 清单（`pi-chat-bridge`）只自动加载会话管理扩展；审批扩展由受信任的桥接宿主显式加载，普通 Pi 会话不会因此启用该审批门。此扩展要求持久化会话；会话清理确认暂时禁用。

从审阅过的本地目录安装：

```sh
pi install /absolute/path/to/pi-chat-bridge
```

或使用可访问的 Git 源：`pi install git:<仓库地址>`。`pi list` 可查看配置。安装 Pi package 不会安装平台桥接进程、创建 systemd 单元或配置凭据。该包目前为 private，未发布 npm。

## 单独部署桥接

当前部署依赖 Linux、systemd、Python 3、带 WebSocket 和 fetch 的 Node.js、已配置模型的 Pi RPC 运行时和工作目录；目前路径固定为 `/opt/pi-telegram/plugin`（入口在 `bridges/`）、`/opt/pi-telegram/node/node`、`/opt/pi-telegram/runtime`、`/home/pi` 和 `/var/lib/pi-telegram/agent`。跨机器部署前需要准备这些路径及模型配置，不能仅靠 Pi package 安装完成。

在 `/etc/pi-telegram/platforms.json` 单独配置两个平台及各自会话目录，令其引用仓库外的受限凭据和授权身份文件。准备独立 systemd 单元，分别运行 `bridges/telegram.py` 和 `bridges/qq.js`；配置文件、密钥、身份和会话不得打包或提交。桥接进程显式加载审批扩展，并通过平台验证用户身份。root 运行的应用层审批不构成系统隔离。

部署前运行 `./check.sh`、模型 RPC 冒烟测试，并分别完成真实平台审批与故障验证。当前尚未完成全部故障验证，不应将此包标记为经过完整生产验收。服务启用及重启应分别验证，避免误中断正在运行的任务。

## 开发与发布

`master` 是本地稳定基准。使用独立工作树和功能分支开发，避免修改正在运行的部署目录：

```sh
git worktree add -b feature/example /path/to/separate-worktree master
```

在工作树测试、审查并提交；合并回 `master` 前确认部署目录无未提交修改，避免覆盖用户工作。合并不会自动重启桥接进程；按平台分别安排部署与重启，部署后验证。若需要真正隔离源码合并与线上目录更新，应使用独立发布目录；当前部署直接指向此工作树，故不能在运行中直接合并或切换。
