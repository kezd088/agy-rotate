# 对外模型 API（OpenAI 兼容）

agy-rotate 看板服务的 `/v1/` 提供 OpenAI 兼容模型接口，供 100xMCP 等调用方使用。请求走账号池，复用现有代理的选号、并发槽、换号重试、401 强制刷新和 429 冷却；不走官方 Gemini API。

## 环境变量

| 变量 | 说明 |
|---|---|
| `AGY_ROTATE_API_KEYS` | 服务 Key，逗号分隔，每项写 `key` 或 `名称=key`（名称只在看板上显示）；调用方只带 key：`Authorization: Bearer <key>`；未配置时 `/v1/*` 返回 503 |
| `AGY_ROTATE_MODELS` | `/v1/models` 返回的模型列表，逗号分隔；不配置时用 8 个默认 Gemini 模型 |

调用方 Key 有两个来源：上面的 `AGY_ROTATE_API_KEYS`，和看板「调用方 Key」页新建的。两种都能在看板改名称、分组、复制完整 Key；停用和删除只对看板新建的有效，马上生效。看板新建的 Key 明文存在数据库里，和 refresh_token 一样靠文件权限保护。

看板「接口文档」页有给调用方看的版本，地址取自 `--public-url`。

服务 Key 只用于鉴权，不写日志。`/v1/` 仍经过看板原有的 Host 白名单校验。

## 接口

### `GET /v1/models`

```bash
curl -s http://127.0.0.1:18120/v1/models \
  -H "Authorization: Bearer $AGY_ROTATE_API_KEYS"
```

### `POST /v1/chat/completions`（非流式）

```bash
curl -s http://127.0.0.1:18120/v1/chat/completions \
  -H "Authorization: Bearer $AGY_ROTATE_API_KEYS" \
  -H "Content-Type: application/json" \
  -d '{
    "model": "gemini-helium-high",
    "messages": [
      {"role": "system", "content": "You are a helpful assistant."},
      {"role": "user", "content": "你好"}
    ]
  }'
```

### 流式

请求加 `"stream": true`，响应是 `text/event-stream`，每个事件是一行 `data: <chunk JSON>`，最后是 `data: [DONE]`。每个 chunk 的 `object` 为 `chat.completion.chunk`，首包 `delta` 带 `role: "assistant"`，文本在后续 chunk 的 `delta.content`，结束 chunk 带 `finish_reason`。

```bash
curl -N -s http://127.0.0.1:18120/v1/chat/completions \
  -H "Authorization: Bearer $AGY_ROTATE_API_KEYS" \
  -H "Content-Type: application/json" \
  -d '{
    "model": "gemini-helium-high",
    "messages": [{"role": "user", "content": "你好"}],
    "stream": true
  }'
```

## 请求字段

支持：`model`（必填，非空字符串，透传给上游）、`messages`（必填，非空；role 仅 `system`/`user`/`assistant`）、`stream`、`temperature`、`top_p`、`max_tokens` / `max_completion_tokens`（同时给时取 `max_tokens`）、`stop`（字符串或字符串数组）、`user`（忽略，仅白名单）；`n: 1` 等价于不指定。

`messages[].content` 可以是字符串，或 `[{"type":"text","text":"..."}]` 数组。

## 不支持的字段

以下情况返回 400，错误 `message` 里写出字段名，且不会请求上游：

- 顶层未知字段：`tools`、`tool_choice`、`functions`、`function_call`、`response_format`、`logprobs`、`top_logprobs`、`n`（不为 1 时）、`presence_penalty`、`frequency_penalty`、`stream_options` 等；
- `messages` 为空、role 不支持、message 内有未知字段；
- `content` 数组里出现 `image_url`、`input_audio` 等非 `text` 类型。

模型名决定账号分组：`gemini*` 走 Gemini 组，`claude*`/`gpt*` 走 3p 组。

## 错误格式

所有错误都是 OpenAI 风格：

```json
{"error":{"message":"说明","type":"invalid_request_error","code":400}}
```

| 情况 | HTTP | `type` |
|---|---|---|
| 未配置服务 Key | 503 | `service_unavailable` |
| 缺少或错误 Bearer Key | 401 | `authentication_error` |
| 路径不存在 | 404 | `invalid_request_error` |
| 方法不对 | 405 | `invalid_request_error` |
| 请求体不是合法 JSON / 字段不支持 / 超过 4MB | 400 / 413 | `invalid_request_error` |
| 上游非 2xx、无可用账号、全部冷却 | 沿用上游或代理状态码（如 429、503） | `upstream_error` |

上游错误信息会截断到 500 字以内，并去掉疑似账号邮箱、`Bearer`、`ya29.`、`1//` 等令牌片段，不把上游原始响应透出。

## 测试

```bash
export PATH=/Users/kezd/.homebrew/bin:$PATH
go test ./internal/openapi ./internal/proxy ./internal/web
```

测试使用 `internal/proxy` 的 `Config.UpstreamURL` 注入假上游，不访问真实 Google。
