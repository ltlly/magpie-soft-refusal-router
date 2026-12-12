// On the web, ../bridge.js is Magpie's own _magpie/bridge.js. A desktop
// service is reached over loopback instead. Reconnect the same sandboxed
// frame using the subset of Magpie's page message protocol it needs.
;(() => {
  if (parent === window) return
  let next = 0
  const requests = new Map()
  const themes = []
  const visibility = []
  function call(method, params) {
    const id = ++next
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        requests.delete(id)
        reject(new Error("Magpie did not answer."))
      }, 15000)
      requests.set(id, { resolve, reject, timer })
      parent.postMessage({ magpie: 1, method, params, id }, "*")
    })
  }
  function apply(theme) {
    const root = document.documentElement
    root.lang = theme.lang || "en"
    root.dataset.theme = theme.dark ? "dark" : "light"
    root.style.colorScheme = theme.dark ? "dark" : "light"
    root.toggleAttribute("data-magpie-wall", !!theme.wall)
    for (const [key, value] of Object.entries(theme.tokens || {})) {
      root.style.setProperty("--magpie-" + key, value)
    }
    api.theme = theme
    return theme
  }
  addEventListener("message", e => {
    const m = e.data
    if (e.source !== parent || m?.magpie !== 1) return
    if (m.event === "theme") {
      apply(m.data)
      for (const fn of themes) fn(m.data)
    } else if (m.event === "visibility") {
      for (const fn of visibility) fn(m.data?.visible)
    } else if (requests.has(m.id)) {
      const pending = requests.get(m.id)
      requests.delete(m.id)
      clearTimeout(pending.timer)
      if (m.error) pending.reject(new Error(m.error))
      else pending.resolve(m.result)
    }
  })
  const api = {
    options: {
      get: () => call("options.get"),
      set: options => call("options.set", { options }),
    },
    read: name => call("read", { name }),
    copy: text => call("text.copy", { text }),
    onTheme: fn => themes.push(fn),
    onVisibility: fn => visibility.push(fn),
  }
  window.magpie = api
  api.ready = call("hello").then(apply)
})()
