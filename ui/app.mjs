import { catalogMatches, filterGroups, fullId, nextOptions } from "./state.mjs"
import { button, div, el, icon, iconButton, message, searchBox, span, t, toggle } from "./elements.mjs"
import { confirmDelete, editGroup, localizeDialogs } from "./dialogs.mjs"

const app = document.querySelector("#app")
const toast = document.querySelector("#toast")
const token = document.querySelector('meta[name="sr-token"]').content
const saved = new URLSearchParams(location.search).has("saved")
const data = {
  state: null,
  catalog: { ok: false, models: [], exposed: [] },
  names: new Map(),
  traces: [], filter: "", onlySwitches: false,
}
let announceSave = saved
let saving = false
let loading = false
let timer

function notify(text) {
  clearTimeout(timer)
  toast.textContent = text
  toast.hidden = false
  timer = setTimeout(() => { toast.hidden = true }, 2600)
}

// All four service operations are read-only, including validation. Retry
// a short handover gap here, never the options.set that commits a change.
async function service(endpoint, body) {
  for (const pause of [0, 350, 950]) {
    if (pause) await delay(pause)
    try {
      return await request(endpoint, body)
    } catch (error) {
      if (error.status && error.status < 500) throw error
      if (error.name === "TimeoutError") break
    }
  }
  throw new Error(t("无法连接插件，请稍后重试。", "Cannot connect to the plugin. Try again shortly."))
}

async function request(endpoint, body) {
  const response = await fetch(`api/${endpoint}`, {
    // Sandboxed pages have opaque origins. A simple POST also works when
    // the web host answers OPTIONS without the custom token header.
    method: "POST",
    credentials: "omit",
    headers: { "content-type": "text/plain;charset=UTF-8" },
    body: JSON.stringify({ ...body, token }),
    signal: AbortSignal.timeout(14000),
  })
  if (response.status >= 500) throw new Error("Page service unavailable")
  const result = await response.json()
  if (!response.ok) {
    const error = new Error(result.error)
    error.zh = result.zh
    error.status = response.status
    throw error
  }
  return result
}

const delay = ms => new Promise(resolve => setTimeout(resolve, ms))
async function save(routes) {
  if (saving) return
  saving = true
  const dialog = document.querySelector("dialog[open]")
  const host = dialog || app
  host.inert = true
  host.setAttribute("aria-busy", "true")
  try {
    // Magpie limits provider page writes to one per second.
    if (saved && performance.now() < 1100) await delay(1100 - performance.now())
    const current = await magpie.options.get()
    const checked = await service("validate", { revision: data.state.revision, routes })
    const updated = await magpie.options.set(nextOptions(current, checked.routes))
    if (!updated?.routes) throw new Error(t("Magpie 未确认保存。", "Magpie did not confirm this save."))
    if (dialog) dialog.close()
    app.replaceChildren(div("empty", t("已保存，正在刷新模型目录…", "Saved. Refreshing the catalog…")))
    // SetPageOptions gracefully retires Bun. A fresh service document obtains
    // the new process's capability. Web requests warm the host automatically.
    if (!magpie.service) {
      await magpie.read("providers:list").catch(() => {})
      await delay(450)
    }
    location.replace("./?saved=1")
  } finally {
    saving = false
    host.inert = false
    host.setAttribute("aria-busy", "false")
  }
}

function copyId(id) {
  const code = el("code", {}, fullId(id))
  const label = t("复制模型 ID", "Copy model ID")
  return el("button", {
    type: "button", className: "copy-id", title: label, "aria-label": label + " " + fullId(id),
    onclick: async () => {
      try {
        await window.copyRouteId(code)
        notify(t("已复制模型 ID", "Model ID copied"))
      } catch {
        notify(t("已选中模型 ID，请按复制快捷键。", "Model ID selected. Use the copy shortcut."))
      }
    },
  }, code, icon("copy"))
}

function routeCard(id, route) {
  const edit = () => editGroup(id, data, save)
  const name = button(route.name, edit, "name")
  name.title = route.name
  const controls = div("controls",
    toggle(route.enabled ? t("已启用", "Enabled") : t("已停用", "Disabled"), route.enabled, async enabled => {
      try {
        await save({ ...data.state.routes, [id]: { ...route, enabled } })
      } catch (error) {
        showGroups()
        showError(error)
      }
    }),
    iconButton("edit", t("编辑", "Edit") + " " + id, edit),
    iconButton("remove", t("删除", "Delete") + " " + id, () => confirmDelete(id, data.state, save)))
  const path = div("members")
  for (const [i, model] of [route.primary, ...route.fallbacks].entries()) {
    const label = i === 0 ? t("主", "Primary") : t("兜底 ", "Fallback ") + i
    const tag = span("model-text", model)
    tag.title = model
    if (i > 0) path.append(icon("next"))
    path.append(div("target", span(i === 0 ? "badge first" : "badge", label), tag))
  }
  const judge = route.judgeModel || data.state.defaults.judgeModel
  const card = el("article", { className: route.enabled ? "group" : "group disabled" },
    div("group-head", div("name-row", name, copyId(id)), controls), path,
    div("judge", icon("judge"), t("裁判", "Judge"), el("span", { title: judge }, judge)))
  card.onclick = event => {
    if (!event.target.closest("button,label,input") && !getSelection().toString()) edit()
  }
  return card
}

function showGroups() {
  const entries = filterGroups(data.state, data.filter)
  const list = document.querySelector("#groups")
  list.replaceChildren(...entries.map(([id, route]) => routeCard(id, route)))
  if (!entries.length) {
    list.append(data.filter ? div("empty", t("没有匹配的路由组", "No matching groups"))
      : div("empty", icon("route"), el("b", {}, t("还没有路由组", "No groups yet")),
        t("新建一个路由组，选择主模型、兜底顺序和裁判模型。", "Create a group to select a primary, ordered fallbacks and a judge.")))
  }
}

function traceRow(record) {
  const time = new Date(record.ts)
  const when = Number.isNaN(time.getTime()) ? "—" : time.toLocaleString(document.documentElement.lang, {
    month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit", hour12: false,
  })
  const labels = {
    llm_judge: t("裁判", "Judge"), upstream_stall: t("卡顿", "Stall"),
    hard_signal: t("上游拦截", "Upstream refusal"), empty_reply: t("空回复", "Empty reply"),
    pure_tool_call: t("工具调用", "Tool call"), final_fallback: t("直通", "Pass-through"),
    http_error: t("上游错误", "Upstream error"), no_visible_text: t("无可见正文", "No visible text"),
  }
  const failed = record.attempts.at(-1)?.status >= 400
  const status = failed ? span("badge bad", t("错误", "Error")) : record.fallbackTriggered
    ? span("badge switched", t("已切换", "Switched")) : span("badge", t("主模型", "Primary"))
  return el("details", { className: "trace" },
    el("summary", {}, span("when", when), span("trace-route", record.route), status,
      el("code", { title: record.servedModel }, record.servedModel), span("duration", record.totalMs + " ms"), icon("chevron")),
    div("attempts", record.attempts.map((a, i) => div("attempt",
      span("order", i + 1), el("code", {}, a.model), span("note", labels[a.source] || a.source),
      a.decision === "refusal" && span("warning", t("已拦截", "Blocked")),
      a.status > 0 && span("note", "HTTP " + a.status)))))
}

function showTraces() {
  const panel = document.querySelector("#traces")
  if (data.traces === null) {
    panel.replaceChildren(div("empty", t("无法读取最近记录。", "Unable to read recent decisions.")))
    return
  }
  const rows = data.traces.filter(r => !data.onlySwitches || r.fallbackTriggered)
  panel.replaceChildren(...rows.map(traceRow))
  if (!rows.length) {
    const logging = Object.values(data.state.routes).some(r => r.logging ?? data.state.defaults.logging)
    panel.append(div("empty", data.onlySwitches ? t("最近没有模型切换。", "No recent switches.")
      : logging ? t("路由组收到请求后，决策记录会显示在这里。", "Decisions appear here after a group receives a request.")
        : t("在检测与容错策略中开启路由记录。", "Enable logging under Detection and fallback.")))
  }
}

function showError(error) {
  const bar = document.querySelector("#notice")
  const reload = button(t("重新加载", "Reload"), () => location.reload(), "small")
  if (bar) {
    bar.hidden = false
    bar.replaceChildren(span("error", message(error)), reload)
  } else {
    app.replaceChildren(div("empty", span("error", message(error)), reload))
  }
}

function catalogStatus() {
  const count = data.catalog.models.length
  const ok = data.catalog.ok && catalogMatches(data.state.routes, data.catalog.exposed)
  const status = document.querySelector("#catalog")
  status.replaceChildren(span("dot" + (ok ? "" : " pending"), ""),
    data.catalog.ok ? t(`${count} 个可选模型`, `${count} available models`) : t("目录不可用", "Catalog unavailable"))
  const bar = document.querySelector("#notice")
  bar.hidden = ok
  if (!ok) {
    bar.textContent = !data.catalog.ok
      ? t("无法读取网关模型目录，请检查 Magpie 后刷新。", "Cannot load the gateway catalog. Check Magpie and refresh.")
      : t("模型目录正在更新。若一直未同步，请确认插件已登录并执行 magpie sync。", "Updating the catalog. If it stays out of sync, check the plugin login and run magpie sync.")
  }
  return ok
}

function draw() {
  const open = document.querySelector("#history")?.open ?? true
  const count = Object.keys(data.state.routes).length
  const search = searchBox(t("搜索路由组或模型", "Search groups or models"), data.filter, value => {
    data.filter = value
    showGroups()
  })
  const only = toggle(t("只看切换", "Switches only"), data.onlySwitches, value => {
    data.onlySwitches = value
    showTraces()
  })
  // Keep the history filter independent of the disclosure control.
  only.onclick = event => event.stopPropagation()
  const history = el("details", { id: "history", open },
    el("summary", {}, icon("history"), t("最近路由记录", "Recent decisions"), span("spacer", ""), only, icon("chevron")),
    el("section", { id: "traces", className: "list" }))
  document.title = t("软拒答路由组", "Soft Refusal Groups")
  app.replaceChildren(
    div("spread heading", el("h1", {}, document.title, span("count", count)),
      button(t("新建路由组", "New group"), () => editGroup("", data, save), "primary", "add")),
    el("p", { className: "intro" }, t("主模型拒答时，按顺序切换到下一个模型。下一轮从主模型重新开始。",
      "When the primary refuses, try the next model in order. Each new turn starts with the primary.")),
    div("toolbar", search, span("spacer", ""), el("span", { id: "catalog" }),
      iconButton("refresh", t("刷新目录和记录", "Refresh catalog and decisions"), () => refresh(true))),
    el("div", { id: "notice", role: "status", hidden: true }),
    el("section", { id: "groups", className: "list", "aria-label": document.title }), history)
  showGroups()
  showTraces()
  catalogStatus()
}

async function refresh(manual = false) {
  if (loading || saving || document.querySelector("dialog[open]")) return
  loading = true
  app.setAttribute("aria-busy", "true")
  try {
    const [state, catalog, traces, providers] = await Promise.all([
      service("state"), service("models"), service("traces"),
      magpie.read("providers:list").catch(() => []),
    ])
    if (document.querySelector("dialog[open]") || saving) return
    Object.assign(data, { state, catalog, traces: traces.traces, names: new Map(providers.map(p => [p.id, p.name])) })
    draw()
    if (manual) notify(t("已刷新", "Refreshed"))
    else if (announceSave) {
      announceSave = false
      notify(t("已保存，下次请求使用新配置", "Saved. The next request uses this configuration."))
    }
    for (const wait of [600, 1200, 2200, 4000]) {
      if (!data.catalog.ok || catalogMatches(state.routes, data.catalog.exposed)) break
      await delay(wait)
      if (saving || document.querySelector("dialog[open]")) break
      data.catalog = await service("models")
      catalogStatus()
    }
  } catch (error) {
    if (error.status === 403 && !document.querySelector("dialog[open]")) location.reload()
    else showError(error)
  } finally {
    loading = false
    app.setAttribute("aria-busy", "false")
  }
}

async function start() {
  if (!window.magpie || parent === window) {
    app.textContent = "请从 Magpie 侧栏打开此页。 Open this page from the Magpie sidebar."
    return
  }
  const theme = await magpie.ready
  let language = theme.lang
  magpie.onTheme(next => {
    if (language !== next.lang && data.state) {
      draw()
      localizeDialogs()
    }
    language = next.lang
  })
  magpie.onVisibility(visible => { if (visible) refresh() })
  await refresh()
}
start().catch(showError)
