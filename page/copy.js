// In Magpie Web the native bridge tries the desktop clipboard endpoint
// before the browser. Copy the selected ID directly when the frame permits
// it, then fall back to Magpie's text.copy on desktop and other browsers.
window.copyRouteId = async function (node) {
  const selection = getSelection()
  const range = document.createRange()
  range.selectNodeContents(node)
  selection.removeAllRanges()
  selection.addRange(range)
  if (location.protocol === "http:" || location.protocol === "https:") {
    try {
      if (document.execCommand("copy")) {
        selection.removeAllRanges()
        return
      }
    } catch {
      // The host may be the only window allowed to access the clipboard.
    }
  }
  await magpie.copy(node.textContent)
  selection.removeAllRanges()
}
