# 机器人连接 API 审查

本文对照官方文档与当前桥接实现；差异不等于线上故障，真实断线和限流尚未复现。

## QQ

- [WebSocket 官方文档](https://bot.q.qq.com/wiki/develop/api-v2/dev-prepare/event-emit/websocket.html)：Hello 提供心跳周期，心跳携带最近序列号；短暂断线可 Resume，平台补发该序列号之后的事件。当前实现已有心跳、ACK 和 Resume。文档建议处理事件后记录序列号；当前收到包即更新、处理异步进行，因此不能据此保证任务处理完成或断线无丢失。
- 同一文档的关闭码表：4006、4007 不可 Resume、可重新 Identify；4009 可以 Resume；4900–4913 不可 Resume、可 Identify；4914、4915 不可重连。其他列为两者均不可的配置错误也不宜无限重试。桥接按这些关闭码分类：无效会话或序列号时重新鉴权；不可重连的配置或封禁错误停止重试并提示检查。4009 保留恢复会话。
- [访问凭证](https://bot.q.qq.com/wiki/develop/api-v2/dev-prepare/interface-framework/api-use.html)：`expires_in` 单位是秒。当前按其值提前 300 秒刷新；是否需要处理并发刷新或鉴权失败需独立测试，不假设现有故障由此造成。
- [单聊发送](https://bot.q.qq.com/wiki/develop/api-v2/autogen/api/v2_users_user_openid_messages.post.html)：被动消息有效 60 分钟，每条用户消息最多回复 4 次；主动消息有独立频控。当前按 4 段截断，但失败后重试可能遇到结果不明确或回复次数限制，需结合具体失败场景测试，不能简单保证恰好一次送达。

## Telegram

- [getUpdates](https://core.telegram.org/bots/api#getupdates)：正数 timeout 为长轮询；更高 offset 会确认之前的更新，webhook 与轮询不能同时使用。当前 timeout 为 30 秒、HTTP 超时为 45 秒、每次 limit 为 1；接收后立即在内存中推进 offset，处理失败后下一次请求可能确认该消息。要改善确认语义需先定义重试与重复执行边界，特别是审批和副作用，不能简单移动 offset。
- [Bot API](https://core.telegram.org/bots/api#getting-updates)：未接收更新最多保存 24 小时；离线超过该期限不能保证补收。
- [ResponseParameters](https://core.telegram.org/bots/api#responseparameters)：触发频率限制时可能返回 `retry_after` 秒数。轮询收到带有效 `retry_after` 的 HTTP 429 时按平台指定秒数等待；其他异常仍按原策略重试，日志不包含令牌或 URL。

## 范围

已核对连接、收件确认、鉴权和单聊发送涉及的文档；未逐项审查两平台全部消息类型和 API。离线桩不能证明真实网络断线时消息完整性，也不能消除外部网络问题。
