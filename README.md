# magpie-soft-refusal-router

Magpie provider plugin for **zero-leakage soft-refusal detection** and **single-turn automatic fallback routing** across Linux, macOS, and Windows.

提供「软拒答检测 + 网关内部零泄漏兜底切换 + 单轮兜底自动复位」能力的跨平台 Magpie Provider 插件。

---

## 安装与激活 / Installation

```bash
magpie plugin add github:ltlly/magpie-soft-refusal-router
magpie plugin login soft-refusal
```

随后在 Magpie 数据目录创建 `soft-refusal-router.json` 并执行同步：

```bash
magpie sync
```

通过 `magpie data` 可查看当前设备的 Magpie 数据目录（`files` 字段）：

- **Linux**: `~/.config/magpie/soft-refusal-router.json`（若设置了绝对路径的 `XDG_CONFIG_HOME`，则为 `$XDG_CONFIG_HOME/magpie/soft-refusal-router.json`）
- **macOS**: `~/.config/magpie/soft-refusal-router.json`（兼容 `~/Library/Application Support/magpie/soft-refusal-router.json`）
- **Windows**: `%USERPROFILE%\.config\magpie\soft-refusal-router.json`（兼容 `%APPDATA%\magpie\soft-refusal-router.json`）

也可通过环境变量指定配置文件或数据目录：

- `SOFT_REFUSAL_CONFIG`: 直接指定配置文件路径
- `SOFT_REFUSAL_MAGPIE_DIR`: 指定 Magpie 数据目录
- `MAGPIE_GATEWAY` / `MAGPIE_ADDR`: 覆盖本地 Magpie 网关地址（默认自动读取 `<magpie-data-dir>/gateway.json`）

---

## 配置示例 / Configuration

使用 `magpie models` 查看本机可用的真实模型标识后，写入 `<magpie-data-dir>/soft-refusal-router.json`（支持按文件修改时间热加载；新增或变更路由名称后执行 `magpie sync` 刷新暴露模型列表）：

```json
{
  "judgeModel": "deepseek/deepseek-chat",
  "judgeReasoningEffort": "none",
  "judgeTimeoutMs": 15000,
  "historyWindow": 3,
  "maxCharsPerReply": 4000,
  "upstreamTimeoutMs": 300000,
  "primaryStallTimeoutMs": 90000,
  "fallbackOnEmptyReply": true,
  "fallbackOnStall": true,
  "checkLastFallback": false,
  "logging": true,
  "logFile": "",
  "routes": {
    "my-guarded-model": {
      "name": "My Model · Soft-Refusal Guard",
      "primary": "openai/gpt-4o",
      "fallbacks": [
        "openrouter/qwen/qwen-2.5-72b-instruct"
      ],
      "contextWindow": 128000,
      "maxOutputTokens": 16384,
      "reasoning": true,
      "variants": ["low", "medium", "high"],
      "inputModalities": ["text", "image"],
      "outputModalities": ["text"]
    }
  }
}
```

配置完成后，Magpie 将对外暴露 `soft-refusal/<route-id>`（上例中为 `soft-refusal/my-guarded-model`），支持以下原生端点（流式 SSE 与非流式 JSON 均支持）：

- `/v1/responses`
- `/v1/chat/completions`
- `/v1/messages`

### 配置字段说明 / Options Reference

| Field | Type | Default | Description |
| --- | --- | --- | --- |
| `gatewayUrl` | `string` | `""` (auto) | Local Magpie gateway URL. Automatically read from `<magpie-data-dir>/gateway.json` when empty. |
| `gatewayApiKey` | `string` | `"magpie"` | Bearer / API key used for internal loopback requests to the local Magpie gateway. |
| `judgeModel` | `string` | `"deepseek/deepseek-chat"` | Fast classification model ID (must exist in `magpie models`). |
| `judgeReasoningEffort` | `string` | `"none"` | `reasoning_effort` passed to `judgeModel` to keep latency low. |
| `judgeTimeoutMs` | `number` | `15000` | Timeout in milliseconds for the refusal judge call. |
| `judgeMaxTokens` | `number` | `256` | Maximum output tokens for the refusal judge JSON verdict. |
| `historyWindow` | `number` | `3` | Number of recent visible assistant replies (including the current one) sent to the judge. |
| `maxCharsPerReply` | `number` | `4000` | Character limit per assistant reply passed to the judge. |
| `upstreamTimeoutMs` | `number` | `300000` | Overall upstream attempt timeout in milliseconds. |
| `primaryStallTimeoutMs` | `number` | `90000` | Maximum wait time for non-keepalive payload from a non-final upstream model before falling back. |
| `fallbackOnEmptyReply` | `boolean` | `true` | Fall back when an upstream model returns empty visible text with no tool calls. |
| `fallbackOnStall` | `boolean` | `true` | Fall back when an upstream model stalls with no payload or keepalive comments only. |
| `checkLastFallback` | `boolean` | `false` | When `false`, the final fallback model streams directly to the client with minimal latency. |
| `logging` | `boolean` | `true` | Enable structured JSONL trace logging. |
| `logFile` | `string` | `""` (`<magpie-data-dir>/soft-refusal-router.jsonl`) | Path to JSONL trace log. Relative paths resolve against `<magpie-data-dir>`. |
| `routes` | `object` | `{ "default": ... }` | Map of exposed route IDs to `{ name, primary, fallbacks, ... }` definitions. |

---

## 工作原理 / How It Works

1. **无状态单轮复位 / Stateless Single-Turn Reset**：每次新请求均从 `routes.<id>.primary` 开始尝试，触发兜底后仅作用于当前轮次，下一轮自动恢复主模型。
2. **零泄漏完整缓冲 / Zero-Leakage Buffering**：主模型响应在插件内部完整缓冲并判定完成后才向客户端回放；判定为拒答时彻底丢弃主模型输出，不向客户端发送任何响应头或正文分片。
3. **协议级硬拒答与异常检测 / Hard Refusal, Empty Reply & Stall Guards**：
   - 自动识别 HTTP `400/403/422/451` 安全拦截、`finish_reason: "content_filter"`、`stop_reason: "refusal"`、`incomplete_details.reason: "content_filter"` 以及 `refusal` 内容块；
   - 自动识别无工具调用的静默空回复（`fallbackOnEmptyReply`）与仅输出 keepalive 的上游卡顿超时（`fallbackOnStall`）。
4. **纯工具调用零开销直通 / Pure Tool-Call Fast Path**：提取可见正文时自动剔除 `thinking`、`reasoning`、`reasoning_content`、`<think>...</think>` 与全部工具调用及结果；若当前轮次仅为工具调用且无可见正文，直接原样回放，跳过裁判调用。
5. **轻量裁判二分类 / Lightweight Judge Classification**：对包含可见正文的候选回复，调用 `judgeModel` 输出严格 JSON 判定（`{"refusal": true|false, "reason": "..."}`）。判定为未拒答时原样回放主模型完整响应（保留思考块、正文、工具调用与 usage）；判定为拒答时立即改用下一个兜底模型流式返回。
6. **防循环保护 / Recursion Guard**：禁止在 `routes` 或 `judgeModel` 中引用 `soft-refusal/*`，并在内部转发请求中携带 `x-soft-refusal-hop` 请求头拦截递归调用（返回 HTTP `508`）。

---

## 日志与排障 / Logging & Troubleshooting

每次请求会在 `<magpie-data-dir>/soft-refusal-router.jsonl` 追加一行结构化 JSON 记录，包含：

- `requestId`、`route`、`protocol`、`stream`、`totalMs`
- `fallbackTriggered`（是否触发兜底）、`servedModel`（最终提供响应的模型）
- `attempts`（每次尝试的模型、HTTP 状态码、判定结果 `decision`、来源 `source`、裁判耗时 `judgeLatencyMs` 与判定原因 `reason`）

响应头同时附带调试信息：

- `x-soft-refusal-served-model`：实际提供响应的上游模型 ID
- `x-soft-refusal-fallback`：`true` 或 `false`

常见问题排查：

- **找不到模型 `soft-refusal/<route-id>`**：确认已执行 `magpie plugin login soft-refusal`，确认配置文件位于 `magpie data` 输出的 `files` 目录下且 JSON 语法合法，随后执行 `magpie sync`。
- **裁判调用失败**：确认 `judgeModel` 在本机 `magpie models` 列表中存在且可正常响应 `/v1/chat/completions`。
- **网关端口与默认端口不一致**：确保 `gatewayUrl` 留空以自动读取 `<magpie-data-dir>/gateway.json`，或显式设置 `gatewayUrl`。

---

## 单元测试 / Tests

```bash
npm test
```

兼容 Node.js 原生测试运行器（`node --test test/*.test.mjs`）与 Bun 测试运行器（`bun test test/`）。

## License

[MIT](./LICENSE)
