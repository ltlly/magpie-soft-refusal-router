# magpie-soft-refusal-router

**软拒答路由组 · Soft Refusal Groups** 是一个跨平台 Magpie Provider 插件。用 Magpie 侧栏选择主模型、按顺序排列兜底模型，并指定一个快速裁判。每个启用的组对外提供一个 `soft-refusal/<id>` 模型。切换只影响本轮，下一次请求重新从主模型开始。

Manage ordered, single-turn fallback chains in Magpie on Linux, macOS and Windows. Each enabled group becomes a selectable provider model. The editor follows Magpie’s theme, language and wallpaper.

## 安装与升级 / Install and upgrade

首次安装使用以下命令。登录使用插件提供的本地免密激活方式。

```sh
magpie plugin add github:ltlly/magpie-soft-refusal-router
magpie plugin login soft-refusal
magpie sync
```

从 0.1.x 升至 **0.2.0** 时，可在 Magpie「插件」中只更新 `magpie-soft-refusal-router`，然后运行 `magpie sync`。需要一起更新所有已安装插件时，使用以下命令。

```sh
magpie plugin update
magpie sync
magpie plugin list
magpie models
```

For a targeted upgrade, use **Update** on this plugin in Magpie, then run `magpie sync`. The CLI’s `magpie plugin update` updates **all** installed plugins. Verification was performed with Magpie 0.1.6285. Reload an already-open window if its sidebar predates the installation.

## 在 Magpie 中管理 / Visual editor

1. 打开侧栏 **插件 → 软拒答路由组**（**Plugins → Soft Refusal Groups**）。供应商编辑器也有本插件的提示面板。原生「路由组」页面保持原样。首次安装没有预置模型。
2. 选择 **新建路由组**。填写 ID 和显示名称。ID 以英文字母或数字开头，最多 64 位，可包含 `.`、`_`、`-`。显示名称留空时使用 ID。
3. 从本机目录选择主模型，点击 **添加兜底模型** 多次添加。上下箭头调整顺序，删除按钮移除单个成员。选择已有兜底作为主模型会交换位置。只有主模型时，默认直接调用它。
4. 搜索 `flash` 等关键词选择裁判。选择器同时搜索供应商、名称和完整模型 ID。它会排除 `soft-refusal/*` 及其他网关转发的 `供应商/soft-refusal/*`。旧模型在目录中消失时会显示提示，原值保留。
5. 按需展开 **检测与容错策略** 设置历史条数、超时、空回复与卡顿切换、追踪日志。点 **保存** 后，下一次请求读取新配置。点卡片上的模型 ID 即可复制给客户端。
6. **最近路由记录** 显示处理时间、实际模型及各次判定。展开一行查看切换过程，勾选 **只看切换** 筛选记录。工具栏刷新按钮会重新读取组、目录与记录。

**New group** opens the editor. Pick a primary, add and reorder fallbacks, and choose a judge. **Save** applies the change to the next request. Click the model ID to copy it. **Recent decisions** shows the route taken without reply text.

每次保存都会使用 Magpie 的 `options.set`。Magpie 会平滑重载插件宿主并重新列出 Provider 模型，无需重启主程序。目录刷新期间，页面会比对网关提供的 ID 和启用的组。若提示未同步，确认已登录并执行 `magpie sync`。改显示名称不会改变对外 ID。**重命名 ID、停用或删除组** 后，使用旧 ID 的客户端需改选模型。删除最后一组后不再暴露模型。

## 配置与迁移 / Configuration

- 页面与 `magpie plugin options github:ltlly/magpie-soft-refusal-router` 使用同一份原生选项。新用户无需创建 JSON 文件。
- 旧版 `soft-refusal-router.json` 继续生效。插件按 **默认值 → 旧文件 → 原生选项** 读取同名字段。只设置 `uiPort` 等选项不会遮蔽旧路由。
- 首次保存会把编辑器中的全部路由组写入原生 `routes`，保留已有的其他原生选项。此后原生 `routes` 整体优先，连空对象 `{}` 也表示已保存的完整列表。这样，旧文件中的组不会在删除或改名后重新出现。原文件不会被改写。去掉原生 `routes` 字段即可重新使用文件中的组。
- 网关密钥、地址和日志文件路径可继续留在旧文件中。页面服务不会把这些字段复制到路由配置里。高级用户通过 CLI 修改原生选项时请保留需要的其他字段，CLI 传入的 JSON 会替换整份选项。手动调整路由 ID 后执行 `magpie sync`。
- 运行 `magpie data` 查看本机数据目录（`files`）。默认文件位于该目录内。可用 `SOFT_REFUSAL_CONFIG` 指定文件，或用 `SOFT_REFUSAL_MAGPIE_DIR` 指定数据目录。网关地址依次取自 `gatewayUrl`、`MAGPIE_GATEWAY`、`MAGPIE_ADDR`、`gateway.json`，默认回环端口为 3425。

Native options override matching legacy fields. An explicit `routes` map is the entire catalog, including `{}`. Remove that key to use the legacy route map again. Changes are read on the next request. The legacy file remains untouched.

下面是可选的旧文件格式示例。模型 ID 为占位符，使用时请从 `magpie models` 选择真实 ID。

```json
{
  "judgeModel": "vendor/fast-judge",
  "routes": {
    "writing": {
      "name": "Writing",
      "primary": "vendor/main",
      "fallbacks": ["other/second", "other/last"]
    },
    "review": {
      "name": "Review",
      "models": ["other/second", "vendor/main"],
      "judgeModel": "other/fast-judge",
      "historyWindow": 2,
      "enabled": true
    }
  }
}
```

每组使用 `primary` 和 `fallbacks`，或旧版有序 `models` 数组。两种写法选择一种。第一项必须是有效主模型。裁判可在组内设置，也可继承全局 `judgeModel`。组内显式策略优先于全局默认值。

| 字段 / Field | 默认值 | 作用 |
| --- | --- | --- |
| `historyWindow` | 3 | 交给裁判的最近可见回复条数，含本轮，至少 1 |
| `primaryStallTimeoutMs` | 90000 | 非末位候选等待响应头、首个有效载荷的超时，至少 1000 ms |
| `judgeTimeoutMs` | 15000 | 单次裁判请求超时，至少 1000 ms |
| `fallbackOnEmptyReply` | true | 没有正文且没有工具调用时切换 |
| `fallbackOnStall` | true | 卡顿或只有保活消息时切换 |
| `logging` | true | 记录路由决策 |
| `judgeReasoningEffort` | `none` | 裁判推理强度，空字符串时省略 |
| `judgeMaxTokens` | 256 | 裁判输出上限，至少 32 |
| `maxCharsPerReply` | 4000 | 每条裁判输入的长度上限，至少 200 |
| `upstreamTimeoutMs` | 300000 | 每次上游请求超时，至少 5000 ms |
| `checkLastFallback` | false | 也检查最后一项。无后续候选时仍会返回最后响应 |
| `gatewayApiKey` | Magpie 本地默认值 | 内部网关认证，建议仅保存在本机文件 |
| `logFile` | `soft-refusal-router.jsonl` | 绝对路径或相对数据目录的路径 |
| `uiPort` | 3489 | 本地页面服务端口，在原生插件选项中设置 |

每个组还可声明 `contextWindow`、`maxOutputTokens`、`reasoning`、`variants`、`inputModalities`、`outputModalities`。这些对外模型属性在页面编辑时保留。

## 工作原理与隐私 / Behavior and privacy

- 支持 `/v1/responses`、`/v1/chat/completions` 和 `/v1/messages` 的 JSON 与 SSE。需要检查的候选响应先在内存中缓冲，判定后才回放或切换。默认最后一个兜底直接透传。正常的非安全类 HTTP 错误原样返回。
- 检查协议拒答信号、空回复与卡顿。只有工具调用的响应跳过裁判。**裁判会收到近期可见的助手正文**，不含隐藏推理、工具调用或工具结果。请只选择适合处理该内容的裁判服务。接受 JSON 布尔字段 `refusal` 或 `is_refusal`。两者同时出现时必须一致。裁判调用失败或返回无效判定时请求会报错。
- 每次切换会把原请求交给另一候选模型。配置时应确认候选服务均可接收请求内容。内部请求携带 `x-soft-refusal-hop` 防止回环。响应带有 `x-soft-refusal-served-model` 和 `x-soft-refusal-fallback` 调试头，部分客户端或外层网关可能不转发它们。
- 插件使用 `magpie.page` 和 `provider` 面板。Magpie 的 `providers:list` 仅提供供应商名称与 ID。插件通过 `magpie.page.service` 在本机回环地址读取网关 `/v1/models` 与最近日志。浏览器经 Magpie 自带代理访问。请从侧栏进入，无需开放额外网络端口。
- 服务只提供页面、受保护的只读数据与配置校验，不提供文件写入接口。每个页面使用有时限的令牌。签名材料保存在数据目录的 `.soft-refusal-ui.key`。原生 `options.set` 完成最终保存。Magpie 限制每秒写入一次，请求体最多 64 KiB。
- 日志含模型、状态、判定原因和耗时。页面只显示决策元数据，最多读取日志末尾 512 KiB 中的 40 条记录。请勿公开日志、配置文件或签名材料。

The judge receives recent visible assistant replies. Fallbacks receive the original request. Choose trusted services. The editor uses the native options bridge and a loopback-only page service. It does not return gateway credentials or raw log entries.

## 测试 / Tests

```sh
npm test
bun test test/
```

使用 Node.js 测试运行器或 Magpie 安装的 Bun 运行。插件和单元测试均不需要安装第三方依赖。

[MIT + NO CLAUDE License (MITNC-1.0)](./LICENSE)
