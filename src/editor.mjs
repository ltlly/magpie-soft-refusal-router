import { POLICY_FIELDS, PROVIDER_ID, fail, isSelfProviderRef, modelId, normalizeRoutes, validateRouteId } from "./groups.mjs"

export const fullId = id => `${PROVIDER_ID}/${id}`

export function draftOf(state, id = "") {
  const source = id ? state.routes[id] : { enabled: true, primary: "", name: "", fallbacks: [] }
  return {
    ...state.defaults, ...source,
    id, fallbacks: [...source.fallbacks],
  }
}

export function moveItem(items, index, delta) {
  const copy = items.slice()
  const next = index + delta
  if (index >= 0 && index < copy.length && next >= 0 && next < copy.length) {
    copy.splice(next, 0, ...copy.splice(index, 1))
  }
  return copy
}

export function commitDraft(state, previousId, draft) {
  const { id, ...route } = draft
  validateRouteId(id)
  if (id !== previousId && Object.hasOwn(state.routes, id)) {
    fail("This route ID is already in use.", "此路由组 ID 已被占用。")
  }
  modelId(route.primary, "primary")
  modelId(route.judgeModel, "judgeModel")
  const old = previousId && state.routes[previousId]
  // Keep inherited settings inherited, including a judge chosen in an old file.
  for (const key of ["judgeModel", ...POLICY_FIELDS]) {
    if (route[key] === state.defaults[key] && !Object.hasOwn(old || {}, key)) delete route[key]
  }
  const entries = Object.entries(state.routes)
  if (!previousId) entries.push([id, route])
  else {
    const index = entries.findIndex(([key]) => key === previousId)
    if (index < 0) fail("This group no longer exists.", "此路由组已被删除。")
    entries[index] = [id, route]
  }
  return normalizeRoutes(Object.fromEntries(entries), state.defaults.judgeModel)
}

export function groupModels(models, names, search = "") {
  const exact = search.trim().toLowerCase()
  const words = exact.split(/\s+/)
  const byProvider = new Map()
  for (const model of models) {
    if (isSelfProviderRef(model.id) || isSelfProviderRef(model.provider)) continue
    const label = names.get(model.provider) || model.provider
    const keywords = [label, model.provider, model.id, model.name].join(" ").toLowerCase()
    if (!words.every(w => keywords.includes(w))) continue
    if (!byProvider.has(model.provider)) {
      byProvider.set(model.provider, { id: model.provider, label, models: [] })
    }
    byProvider.get(model.provider).models.push(model)
  }
  // A linked gateway can expose another provider's full ID as a suffix.
  // Selecting the first search result must prefer the exact, local ID.
  const matches = m => m.id.toLowerCase() === exact
  const groups = [...byProvider.values()]
  for (const group of groups) {
    group.models.sort((a, b) => Number(matches(b)) - Number(matches(a)) || a.name.localeCompare(b.name))
  }
  return groups.sort((a, b) =>
    Number(matches(b.models[0])) - Number(matches(a.models[0])) || a.label.localeCompare(b.label))
}

export function filterGroups(state, search) {
  const keyword = search.trim().toLowerCase()
  return Object.entries(state.routes).filter(([id, r]) =>
    [fullId(id), r.name, r.primary, ...r.fallbacks, r.judgeModel || state.defaults.judgeModel]
      .some(s => s.toLowerCase().includes(keyword)))
}

export function catalogMatches(routes, exposed) {
  const ids = Object.entries(routes).filter(([, r]) => r.enabled).map(([id]) => fullId(id))
  return ids.length === exposed.length && ids.every(id => exposed.includes(id))
}

export function nextOptions(original, routes) {
  const options = { ...original, routes }
  // Magpie caps the entire request at 64 KiB, including spec and envelope.
  if (new TextEncoder().encode(JSON.stringify(options)).length > 63 * 1024) {
    fail("Groups exceed Magpie’s 64 KiB limit. Shorten the list and try again.",
      "配置超过 Magpie 的 64 KiB 限制，请精简路由组后重试。")
  }
  return options
}

// Dynamic values only become text nodes, never markup or event attributes.
export function appendText(node, value) {
  node.append(node.ownerDocument.createTextNode(String(value)))
}
