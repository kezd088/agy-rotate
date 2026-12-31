import { useEffect, useId, useRef, useState, type KeyboardEvent, type MouseEvent } from "react"

import { ChevronDownIcon, type LucideIcon } from "@/components/kit/icons"
import {
  SidebarMenuButton,
  SidebarMenuItem,
  SidebarMenuSub,
  SidebarMenuSubButton,
  SidebarMenuSubItem,
  useSidebar,
} from "@/components/ui/sidebar"

export type NavChild = {
  name: string
  href: string
  actionId: string
  /** 眼下进去是空的（搜索没命中）：变淡、点不了 */
  off?: boolean
}

/** 侧栏刚展开这么久以内的点击，仍算点在窄条上：人是冲着图标点的，还没看到子项 */
const JUST_WIDENED = 500

/** 侧栏里带子项的一项，放在官方 SidebarMenu 里，和一层的项并排（design/布局.md「侧栏导航」）。
    点它只展开、收起，不换页，人在不在这一项里都一样；整行和箭头是同一个键，要去哪一页点子项。
    收成窄条时子项不露：点它把侧栏展开、这一项打开。
    焦点在它上面时，→ 展开、← 收起；回车和点它一样 */
export function NavBranch({
  name,
  icon: Icon,
  actionId,
  off,
  items,
  here,
  onFollow,
}: {
  name: string
  /** 目录里的项不带图标；会收成窄条的侧栏一定要给，窄条里只剩它 */
  icon?: LucideIcon
  actionId: string
  /** 眼下子项全是空的（搜索没命中）：变淡、点不了 */
  off?: boolean
  /** 至少一个 */
  items: [NavChild, ...NavChild[]]
  /** 现在这一页的地址，和子项的 href 同一种写法 */
  here: string
  /** 换页；带着修饰键点的也会传过来，照浏览器自己的来 */
  onFollow: (e: MouseEvent<HTMLAnchorElement>) => void
}) {
  const { state, isMobile, setOpen: setSide, setOpenMobile } = useSidebar()
  const list = useId()
  const inside = items.some(({ href }) => href === here)
  const [open, setOpen] = useState(inside)
  // 从别处进到子项里（后退、页面里的链接）也展开；离开时留着人摆的样子
  const [was, setWas] = useState(inside)
  if (was !== inside) {
    setWas(inside)
    if (inside) setOpen(true)
  }
  // 窄条里子项不露，当前的白块留在父项的图标上
  const narrow = state === "collapsed" && !isMobile
  const shown = open && !narrow
  const lit = inside && !shown
  const widened = useRef(-Infinity)
  useEffect(() => {
    if (!narrow) return
    return () => {
      widened.current = performance.now()
    }
  }, [narrow])

  function go(e: MouseEvent<HTMLAnchorElement>) {
    onFollow(e)
    setOpenMobile(false)
  }
  function press() {
    // 窄条里子项不露：先把侧栏展开，这一项打开
    if (narrow) {
      setSide(true)
      setOpen(true)
      return
    }
    setOpen(!open || performance.now() - widened.current < JUST_WIDENED)
  }
  function key(e: KeyboardEvent) {
    if (e.key !== "ArrowRight" && e.key !== "ArrowLeft") return
    if (narrow || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return
    e.preventDefault()
    setOpen(e.key === "ArrowRight")
  }

  return (
    <SidebarMenuItem data-expanded={shown || undefined}>
      <SidebarMenuButton
        data-action-id={actionId}
        isActive={lit}
        aria-current={lit || undefined}
        aria-expanded={shown}
        aria-controls={list}
        aria-disabled={off || undefined}
        disabled={off}
        type="button"
        onClick={press}
        onKeyDown={key}
      >
        {Icon && <Icon />}
        <span className="min-w-0 flex-1 truncate">{name}</span>
        <span data-slot="nav-turn">
          <ChevronDownIcon />
        </span>
      </SidebarMenuButton>
      <div data-slot="nav-fold" data-open={shown || undefined} inert={!shown}>
        <SidebarMenuSub id={list}>
          {items.map((one) => (
            <SidebarMenuSubItem key={one.href}>
              <SidebarMenuSubButton
                href={one.href}
                data-action-id={one.actionId}
                isActive={one.href === here}
                aria-current={one.href === here ? "page" : undefined}
                aria-disabled={one.off || undefined}
                tabIndex={one.off ? -1 : undefined}
                onClick={go}
              >
                <span>{one.name}</span>
              </SidebarMenuSubButton>
            </SidebarMenuSubItem>
          ))}
        </SidebarMenuSub>
      </div>
    </SidebarMenuItem>
  )
}
