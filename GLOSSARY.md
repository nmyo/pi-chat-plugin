# 远程 Pi 授权

此上下文描述用户通过聊天平台委托 Pi 操作主机时的授权关系。

## 语言

**操作**：Pi 为完成用户任务而拟执行的一个具体动作。

**发起平台**：接收授权用户任务的聊天平台。

**模型上下文**：发送给当前模型服务以完成任务的信息；读取的文件内容可能进入模型上下文，包括凭据等敏感信息。

## 命令

**内置命令路由**：把 Pi 的内置命令在聊天里实现出来的那张表（`shared/builtin-commands.json`）：有等价 RPC 的下调 Pi，没有的直接说只能在主机终端用。和「命令目录」不是一回事：命令目录记的是桥接和扩展自己实现的命令。

**内置命令**：Pi 终端自带的斜杠命令（`/new`、`/model`、`/compact`、`/reload`、`/resume`、`/session` 等 24 个），实现在 Pi 里，**RPC 下不可调用**——只有交互终端会分派它们。插件等到同名命令时由 `lib/pi-commands.js` 读取已安装 Pi 的 `dist/core/slash-commands.js` 核对；同名且不能直调，就会变成「终端里能用、聊天里被扩展抢走」或反过来的静默偏差。

## 模型

**模型身份**：本轮请求实际使用的 `provider/id`，由扩展每轮注入**模型上下文**；优先于会话历史里任何关于模型的陈述。

**端点信任级别**：启动器合并后的 `PI_MODEL_ENDPOINTS` 对一个 provider 的判定，分三态：`trusted`（未配置端点，不探测）、`reachable`（TCP 可连）、`unreachable`（连不上）。只有 `unreachable` 会阻止切换模型。同一判定有两份实现——`extensions/session-manager.ts` 的 `probeProvider`（启动时回退）和 `lib/model_command.py` / `lib/model-command.js`（`/model` 切换前拒绝）——`tests/test_model_command.py` 校验两份输出一致。

**模型列表**：`get_available_models` 的答复，桥接不缓存；`/model` 的编号只对当次列表有效。
