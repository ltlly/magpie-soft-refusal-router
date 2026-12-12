// The native entry has connect-src 'none'. Navigate only this frame to
// Magpie's service proxy on the web, or the local plugin service on desktop.
;(async () => {
  const message = document.querySelector("#message")
  const retry = document.querySelector("#retry")
  const theme = await window.magpie.ready
  const zh = theme.lang?.startsWith("zh")
  message.textContent = zh ? "正在连接软拒答路由组…" : "Connecting to Soft Refusal Groups…"
  retry.textContent = zh ? "重试" : "Retry"
  retry.onclick = () => location.reload()
  function unavailable() {
    message.textContent = zh
      ? "无法连接路由组服务。请检查插件状态和 uiPort 端口。"
      : "Cannot reach the group editor. Check the plugin and its uiPort setting."
    retry.hidden = false
  }
  setTimeout(unavailable, 7000)
  try {
    if (magpie.service) {
      location.replace(magpie.service)
      return
    }
    if (!["", "localhost", "wails.localhost", "127.0.0.1", "[::1]"].includes(location.hostname)) {
      unavailable()
      return
    }
    const { uiPort = 3489 } = await magpie.options.get()
    const port = Number(uiPort)
    if (!Number.isInteger(port) || port < 1 || port > 65535) return unavailable()
    location.replace(`http://127.0.0.1:${port}/`)
  } catch {
    unavailable()
  }
})()
