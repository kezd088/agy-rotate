import { toast } from "sonner"

/** 把字放进剪贴板，没放成就抛。不是 https、也不是本机的地址（局域网里看预览）没有 navigator.clipboard，走老的那条路。
    在点的那一下里直接调：先等了别的，浏览器就不让写了 */
export async function copyText(words: string) {
  if (navigator.clipboard) return navigator.clipboard.writeText(words)
  const put = (e: ClipboardEvent) => {
    e.preventDefault()
    e.stopImmediatePropagation()
    e.clipboardData?.setData("text/plain", words)
  }
  document.addEventListener("copy", put, true)
  const done = document.execCommand("copy")
  document.removeEventListener("copy", put, true)
  if (!done) throw new Error("没复制上")
}

/** 复制，成没成都出轻提示。键上自己会换成对勾的，用上面那个 */
export const copyAndTell = (words: string) =>
  copyText(words).then(
    () => toast.success("已复制"),
    () => toast.error("没复制上")
  )
