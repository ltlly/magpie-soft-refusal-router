import { button, div, el, icon, iconButton, message, searchBox, span, t, toggle } from "./elements.mjs"
import { commitDraft, draftOf, fullId, groupModels, moveItem } from "./state.mjs"

const editor = document.querySelector("#editor")
const picker = document.querySelector("#picker")
const confirm = document.querySelector("#confirm")

const redraw = new Map()

function openDialog(dialog, render) {
  redraw.set(dialog, render)
  dialog.onclose = () => {
    if (dialog.open) return
    redraw.delete(dialog)
    dialog.replaceChildren()
  }
  render()
  dialog.showModal()
}

export function localizeDialogs() {
  for (const [dialog, render] of redraw) {
    if (dialog.open) render()
  }
}

function modelLabel(role) {
  if (role === "primary") return t("主模型", "Primary model")
  if (role === "judge") return t("裁判模型", "Judge model")
  if (role === "add") return t("添加兜底模型", "Add fallback")
  return t("兜底模型 ", "Fallback model ") + role
}

function header(dialog, title) {
  return el("header", {}, el("h2", { id: dialog.id + "-title" }, title),
    iconButton("close", t("关闭", "Close"), () => dialog.close()))
}

function footer(dialog, label, action, danger = false) {
  const alert = el("div", { role: "alert", className: "error" })
  const submit = button(label, async () => {
    alert.textContent = ""
    try {
      await action()
    } catch (error) {
      alert.textContent = message(error)
    }
  }, danger ? "danger" : "primary")
  return el("footer", {}, alert,
    button(t("取消", "Cancel"), () => dialog.close()), submit)
}

export function confirmDelete(id, state, save) {
  const { [id]: removed, ...rest } = state.routes
  openDialog(confirm, () => confirm.replaceChildren(header(confirm, t("删除路由组", "Delete group")),
    div("content confirm", el("strong", {}, removed.name),
      el("p", {}, t("删除后，使用此模型 ID 的客户端将无法继续调用。", "Clients using this model ID will no longer be able to call it.")),
      el("code", {}, fullId(id))),
    footer(confirm, t("删除", "Delete"), () => save(rest), true)))
}

function chooseModel(role, data, current, excluded, choose) {
  const results = div("results")
  const search = searchBox("", "", draw)
  const field = search.querySelector("input")
  function draw(query) {
    const choices = groupModels(data.catalog.models.filter(m => !excluded.includes(m.id)), data.names, query)
    results.replaceChildren()
    for (const group of choices) {
      results.append(el("h3", {}, group.label, group.label !== group.id && span("provider-id", group.id)))
      for (const model of group.models) {
        const row = el("button", {
          type: "button", className: "choice", title: model.id, "aria-pressed": current === model.id,
          onclick: () => { picker.close(); choose(model.id) },
        }, div("choice-label", el("b", {}, model.name), el("code", {}, model.id)),
        current === model.id && icon("check"))
        results.append(row)
      }
    }
    if (!choices.length) results.append(div("empty", data.catalog.ok
      ? t("没有匹配的模型", "No matching models")
      : t("无法读取模型目录，请检查网关后刷新。", "Catalog unavailable. Check the gateway and refresh.")))
    results.scrollTop = 0
  }
  picker.onkeydown = event => {
    const items = [...results.querySelectorAll("button")]
    const index = items.indexOf(document.activeElement)
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault()
      if (event.key === "ArrowDown") items[Math.min(index + 1, items.length - 1)]?.focus()
      else if (index <= 0) field.focus()
      else items[index - 1].focus()
    }
    if (event.key === "Enter" && event.target === field && items.length) {
      event.preventDefault()
      items[0].click()
    }
  }
  openDialog(picker, () => {
    field.placeholder = t("搜索供应商、模型名称或 ID", "Search providers, model names or IDs")
    field.setAttribute("aria-label", field.placeholder)
    picker.replaceChildren(header(picker, modelLabel(role)), search, results)
    draw(field.value)
    field.focus()
  })
  field.focus()
}

function policies(draft, open) {
  const fields = [
    ["historyWindow", t("历史正文条数", "Reply history"), 1],
    ["primaryStallTimeoutMs", t("卡顿超时 (ms)", "Stall timeout (ms)"), 1000],
    ["judgeTimeoutMs", t("裁判超时 (ms)", "Judge timeout (ms)"), 1000],
  ]
  const numbers = fields.map(([key, label, min]) => {
    const input = el("input", { type: "number", name: key, min, step: 1, value: draft[key], required: true })
    input.oninput = () => { draft[key] = input.valueAsNumber }
    return el("label", { className: "field" }, label, input)
  })
  const switches = [
    ["fallbackOnEmptyReply", t("空回复时切换", "On empty replies")],
    ["fallbackOnStall", t("卡顿时切换", "On stalls")],
    ["logging", t("记录路由决策", "Log decisions")],
  ].map(([key, label]) => toggle(label, draft[key], value => { draft[key] = value }))
  return el("details", { open, className: "policies" },
    el("summary", {}, icon("settings"), t("检测与容错策略", "Detection and fallback"), icon("chevron")),
    div("number-fields", numbers), div("switches", switches))
}

export function editGroup(id, data, save) {
  const { state } = data
  const draft = draftOf(state, id)
  const chain = div("chain")
  const modelSelector = (role, value, excluded, choose) => {
    const unavailable = value && data.catalog.ok && !data.catalog.models.some(m => m.id === value)
    const select = button(null, () => chooseModel(role, data, value, excluded, choose), "model-select")
    select.setAttribute("aria-label", modelLabel(role))
    select.title = value
    select.append(span(value ? "model-value" : "placeholder", value || t("选择模型", "Select model")))
    if (unavailable) select.append(span("warning", t("目录中未找到", "Not in catalog")))
    select.append(icon("chevron"))
    return select
  }
  function redrawChain() {
    const pickPrimary = modelSelector("primary", draft.primary, [], next => {
      const previous = draft.primary
      const at = draft.fallbacks.indexOf(next)
      if (at >= 0) draft.fallbacks.splice(at, 1, ...(previous ? [previous] : []))
      draft.primary = next
      redrawChain()
    })
    const transfers = draft.fallbacks.map((m, index) => {
      const label = modelLabel(index + 1)
      const others = [draft.primary, ...draft.fallbacks.filter((_, i) => i !== index)]
      function move(delta) {
        draft.fallbacks = moveItem(draft.fallbacks, index, delta)
        redrawChain()
        chain.querySelectorAll(".member .model-select")[index + delta]?.focus()
      }
      return div("member", span("order", index + 1),
        modelSelector(index + 1, m, others, next => { draft.fallbacks[index] = next; redrawChain() }),
        iconButton("up", t("上移", "Move up") + " " + label, () => move(-1), index === 0),
        iconButton("down", t("下移", "Move down") + " " + label, () => move(1), index === draft.fallbacks.length - 1),
        iconButton("remove", t("移除", "Remove") + " " + label, () => {
          draft.fallbacks.splice(index, 1)
          redrawChain()
        }))
    })
    const addButton = button(modelLabel("add"), () => chooseModel("add", data, "", [draft.primary, ...draft.fallbacks], next => {
      draft.fallbacks.push(next)
      redrawChain()
    }), "small", "add")
    chain.replaceChildren(
      div("field", modelLabel("primary"), pickPrimary),
      div("fallbacks", div("spread", span("label", t("兜底顺序", "Fallback order")), addButton),
        ...(transfers.length ? transfers : [span("note", t("未设置兜底模型时，仅调用主模型。", "With no fallbacks, only the primary is called."))])),
      div("field", div("judge-label", icon("judge"), modelLabel("judge"), span("note", t("推荐使用 Flash 等快速模型", "Use a fast model such as Flash"))),
        modelSelector("judge", draft.judgeModel, [], next => { draft.judgeModel = next; redrawChain() })))
  }
  function draw() {
    const policyOpen = editor.querySelector(".policies")?.open || false
    const preview = el("code", {}, fullId(draft.id || "…"))
    const field = (key, label, placeholder) => {
      const input = el("input", { type: "text", name: key, placeholder, value: draft[key], spellcheck: false })
      input.oninput = () => {
        draft[key] = input.value
        if (key === "id") preview.textContent = fullId(input.value || "…")
      }
      return el("label", { className: "field" }, label, input)
    }
    redrawChain()
    editor.replaceChildren(
      header(editor, id ? t("编辑路由组", "Edit group") : t("新建路由组", "New group")),
      div("content form",
        div("identity", field("id", t("路由组 ID", "Group ID"), "my-group"),
          field("name", t("显示名称", "Display name"), t("默认使用 ID", "Defaults to the ID"))),
        div("spread", preview, toggle(t("启用", "Enabled"), draft.enabled, on => { draft.enabled = on })),
        chain, policies(draft, policyOpen)),
      footer(editor, t("保存", "Save"), () => save(commitDraft(state, id, draft))))
  }
  openDialog(editor, draw)
  editor.querySelector(id ? '[name="name"]' : '[name="id"]').focus()
}
