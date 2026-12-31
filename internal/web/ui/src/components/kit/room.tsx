import { useEffect } from "react"

/* 抽屉和主区、轻提示互相让位：抽屉在就把主区推窄，轻提示让到抽屉左边；窗口窄、让不开时抽屉头往下让出轻提示的高。
   谁在、是不是正在进退场，从页面上读出来，写在要让的那一块自己身上，样子在主题里。直接用官方 Sheet、官方 Sonner 的也照写，
   只要页面上有一个 KIT 的抽屉或轻提示在订着；一个都没有的页不让位。
   主题里不写 body:has(…)：那样页面上每插一个节点、每动一次焦点，整页的样式都要重算，表有几百行时点一下菜单要等几秒 */

const DRAWER = '[data-slot="sheet-content"][data-side="right"]'
const STAYED = `${DRAWER}:not([data-starting-style], [data-ending-style])`
const TOAST = "[data-sonner-toast]"
const STAGE = "[data-sonner-toaster]"
const MAIN = '[data-slot="sidebar-inset"]'
const OURS = `${DRAWER}, ${TOAST}, ${STAGE}`

/** 抽屉拖过的宽。写在抽屉、主区、轻提示那一层各自身上，主题里登记过不往下传：拖一下只重算这几块，不牵动整张表 */
export const WIDTH = "--drawer-width"
/** 抽屉加宽时左边多出来的一列多宽。主区不看它，只有轻提示跟着让 */
export const ASIDE = "--drawer-aside"

/** drawer：开着、没在进退场的抽屉，data-beside 是和主区并排，不然盖在上面；toast：有没有轻提示，正在收的不算 */
function mark(drawer: HTMLElement | null, toast: boolean) {
  const beside = !!drawer?.hasAttribute("data-beside")
  const width = drawer?.style.getPropertyValue(WIDTH) ?? ""
  const aside = drawer?.style.getPropertyValue(ASIDE) ?? ""
  for (const one of document.querySelectorAll<HTMLElement>(MAIN)) {
    if (drawer) one.style.setProperty(WIDTH, width)
    one.toggleAttribute("data-pushed", beside)
  }
  for (const one of document.querySelectorAll(DRAWER))
    one.toggleAttribute("data-toast", toast)
  for (const one of document.querySelectorAll<HTMLElement>(STAGE)) {
    if (drawer) {
      one.style.setProperty(WIDTH, width)
      one.style.setProperty(ASIDE, aside)
      one.setAttribute("data-drawer", beside ? "beside" : "over")
    } else one.removeAttribute("data-drawer")
    // 抽屉拖宽了，左边留不出一条轻提示的宽
    one.toggleAttribute("data-tight", !!drawer?.hasAttribute("data-tight"))
  }
}

/** 照页面上此刻的样子重写一遍。抽屉换边以后要当场量动画的，自己调它，不等下一拍 */
export function settleRoom() {
  const find = (what: string) => document.querySelector<HTMLElement>(what)
  mark(
    find(`${STAYED}[data-beside]`) ?? find(STAYED),
    find(`${TOAST}[data-removed="false"]`) !== null
  )
}

const holds = (node: Node) =>
  node instanceof Element &&
  (node.matches(OURS) || node.querySelector(OURS) !== null)

let users = 0
let eye: MutationObserver | null = null

/** 订着：进退场是改属性，一打开就在的、整块卸掉的是节点进出，两样都看。最后一个走了就停，标记清掉，不留脏的 */
export function useRoom() {
  useEffect(() => {
    users++
    if (!eye) {
      eye = new MutationObserver((all) => {
        const ours = all.some((one) =>
          one.type === "attributes"
            ? (one.target as Element).matches(`${DRAWER}, ${TOAST}`)
            : [...one.addedNodes, ...one.removedNodes].some(holds)
        )
        if (ours) settleRoom()
      })
      eye.observe(document.body, {
        subtree: true,
        childList: true,
        attributeFilter: [
          "data-starting-style",
          "data-ending-style",
          "data-beside",
          "data-mounted",
          "data-removed",
        ],
      })
    }
    settleRoom()
    return () => {
      if (--users) return
      eye?.disconnect()
      eye = null
      mark(null, false)
    }
  }, [])
}
