// 赶在画第一屏之前把明暗写上；CSP 不许行内脚本，所以单独一个文件
;(function () {
  var theme = null
  try {
    theme = localStorage.getItem("agy-rotate.theme")
  } catch (_) {}
  if (theme !== "light" && theme !== "dark")
    theme = matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light"
  document.documentElement.classList.add(theme)
})()
