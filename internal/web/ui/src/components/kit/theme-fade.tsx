import { flushSync } from "react-dom"

const CALM = window.matchMedia("(prefers-reduced-motion: reduce)")

let last: ViewTransition | undefined

/** 换明暗：flip 里把明暗换掉，换之后的整页画面盖在换之前的上面，从左往右揭开。
 *  产品的明暗键、快捷键、跟随系统都从这里换。浏览器没有视图过渡、系统开了减少动效时直接换 */
export function fadeTheme(flip: () => void) {
  if (!document.startViewTransition || CALM.matches) {
    flip()
    return
  }
  const root = document.documentElement
  const now = document.startViewTransition(() => {
    root.dataset.theming = ""
    flushSync(flip)
  })
  last = now
  // 连着点时前一次会被浏览器跳过，那不是错；标记等最后一次揭完才摘
  now.ready.catch(() => {})
  void now.finished.finally(() => {
    if (last === now) delete root.dataset.theming
  })
}
