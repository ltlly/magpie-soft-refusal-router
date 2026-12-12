;(async () => {
  const guide = document.querySelector("#guide")
  const groups = document.querySelector("#groups")
  const options = await magpie.options.get()
  function draw(theme) {
    const zh = theme.lang?.startsWith("zh")
    guide.textContent = zh
      ? "在侧栏「插件 → 软拒答路由组」中选择模型和调整兜底顺序。"
      : "Choose models and reorder fallbacks in Plugins → Soft Refusal Groups in the sidebar."
    groups.replaceChildren()
    for (const [id, route] of Object.entries(options.routes || {})) {
      if (route?.enabled === false) continue
      const button = document.createElement("button")
      button.type = "button"
      const name = "soft-refusal/" + id
      button.textContent = name
      button.title = zh ? "复制模型 ID" : "Copy model ID"
      button.onclick = async () => {
        try {
          await window.copyRouteId(button)
          button.textContent = zh ? "已复制" : "Copied"
          setTimeout(() => { button.textContent = name }, 1250)
        } catch {
          button.title = zh ? "已选中，请按复制快捷键" : "Selected. Use the copy shortcut."
        }
      }
      groups.append(button)
    }
  }
  draw(await magpie.ready)
  magpie.onTheme(draw)
})()
