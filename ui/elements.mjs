import { appendText } from "./state.mjs"

export const t = (zh, en) => document.documentElement.lang.startsWith("zh") ? zh : en
export const message = error => t(error.zh || error.message, error.message)

export function el(tag, props = {}, ...children) {
  const node = document.createElement(tag)
  for (const [key, value] of Object.entries(props)) {
    if (value == null) continue
    if (key.startsWith("aria-") || key === "role") node.setAttribute(key, String(value))
    else node[key] = value
  }
  for (const child of children.flat()) {
    if (child == null || child === false) continue
    if (child instanceof Node) node.append(child)
    else appendText(node, child)
  }
  return node
}

export const div = (className, ...children) => el("div", { className }, ...children)
export const span = (className, text) => el("span", { className }, text)

const paths = {
  add: "M5 12h14M12 5v14",
  edit: "M14 5l5 5M4 20l5-1L21 7l-5-5L4 14l-1 6z",
  remove: "M3 6h18M9 6V3h6v3M5 6l1 15h12l1-15M10 10v7M14 10v7",
  search: "M17 10a7 7 0 1 1-14 0 7 7 0 1 1 14 0M15 15l6 6",
  refresh: "M20 10a8 8 0 1 0-1.4 7M20 4v6h-6",
  copy: "M9 9h11v12H9zM15 6V3H4v12h2",
  close: "M6 6l12 12M18 6L6 18",
  up: "M6 12l6-6 6 6M12 6v13",
  down: "M6 12l6 6 6-6M12 18V5",
  next: "M5 12h14M14 7l5 5-5 5",
  chevron: "M6 9l6 6 6-6",
  check: "M4 12l5 5L20 6",
  judge: "M13 2L4 14h7l-1 8 10-13h-8z",
  history: "M3 5v5h5M4 10a8.5 8.5 0 1 1 1 7M12 7v5l3 2",
  route: "M5 6h3c5 0 4 12 9 12h4m-3-3 3 3-3 3M5 18h3c5 0 4-12 9-12h4m-3 3 3-3-3-3",
  settings: "M4 7h6m4 0h6M4 17h10m4 0h2M10 7a2 2 0 1 0 4 0 2 2 0 1 0-4 0M14 17a2 2 0 1 0 4 0 2 2 0 1 0-4 0",
}

export function icon(name) {
  const ns = "http://www.w3.org/2000/svg"
  const svg = document.createElementNS(ns, "svg")
  svg.setAttribute("viewBox", "0 0 24 24")
  svg.setAttribute("aria-hidden", "true")
  const path = document.createElementNS(ns, "path")
  path.setAttribute("d", paths[name])
  svg.append(path)
  return svg
}

export function button(label, onclick, className = "", glyph = "") {
  return el("button", { type: "button", className, onclick }, glyph && icon(glyph), label)
}

export function iconButton(glyph, label, onclick, disabled = false) {
  return el("button", { type: "button", className: "icon " + glyph, title: label, "aria-label": label, onclick, disabled }, icon(glyph))
}

export function toggle(label, enabled, change) {
  const input = el("input", {
    type: "checkbox", role: "switch", checked: enabled, "aria-label": label,
    onchange: () => change(input.checked),
  })
  return el("label", { className: "toggle" }, input, label)
}

export function searchBox(placeholder, value, changed) {
  const field = el("input", {
    type: "search", value, placeholder, "aria-label": placeholder, spellcheck: false,
    oninput: () => changed(field.value),
  })
  return div("search", icon("search"), field)
}
