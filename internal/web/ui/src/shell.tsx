import {
  useEffect,
  useRef,
  useState,
  useSyncExternalStore,
  type PointerEvent,
  type ReactNode,
  type TransitionEvent,
} from "react"
import { cn } from "cn"

import { AUTH, api, whyOf } from "@/api"
import { IconKey, IconTip } from "@/components/kit/icon-key"
import {
  HistoryIcon,
  HomeIcon,
  ActivityIcon,
  KeyIcon,
  MoonIcon,
  SettingsIcon,
  SunIcon,
  ToolboxIcon,
  UsersIcon,
  type LucideIcon,
  FileIcon,
} from "@/components/kit/icons"
import { Clip, Dot, None, Num } from "@/components/kit/values"
import { Button } from "@/components/ui/button"
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover"
import { ScrollArea } from "@/components/ui/scroll-area"
import {
  Sidebar,
  SidebarContent,
  SidebarFooter,
  SidebarGroup,
  SidebarHeader,
  SidebarInset,
  SidebarMenu,
  SidebarMenuBadge,
  SidebarMenuButton,
  SidebarMenuItem,
  SidebarProvider,
  SidebarTrigger,
  useSidebar,
} from "@/components/ui/sidebar"
import { isUsable } from "@/pool"
import { PAGES, PAGE_NAME, hrefOf, type Page } from "@/route"
import { useStore } from "@/store"
import symbolDark from "@/symbol-reverse.svg"
import symbol from "@/symbol.svg"
import { setTheme, useTheme } from "@/theme"
import { toast } from "sonner"

/* 外壳照 100x-KIT 的样张 sample/member/src/shell.tsx，只留管理台用得到的：整框、侧栏开合、探出 */

export const PAGE_ICON: Record<Page, LucideIcon> = {
  overview: HomeIcon,
  accounts: UsersIcon,
  machines: ToolboxIcon,
  keys: KeyIcon,
  requests: ActivityIcon,
  docs: FileIcon,
  events: HistoryIcon,
  settings: SettingsIcon,
}

export const BrandMark = ({ className }: { className?: string }) => (
  <>
    <img src={symbol} alt="" className={cn("dark:hidden", className)} />
    <img src={symbolDark} alt="" className={cn("hidden dark:block", className)} />
  </>
)

/** 侧栏三段一样的左右边：展开时收窄，收起时图标居中。整框的侧栏外面没有内边，主题从 --shell-rail 补上 */
export const EDGE =
  "px-[calc(var(--shell-rail)+--spacing(1))] group-data-[collapsible=icon]:px-[calc(var(--shell-rail)+--spacing(2))]"

const WIDE = window.matchMedia("(width >= 80rem)")
const watchWide = (changed: () => void) => {
  WIDE.addEventListener("change", changed)
  return () => WIDE.removeEventListener("change", changed)
}

/** 盖在页面上的层：菜单、浮层、抽屉、对话框 */
const LAYERS =
  ':is([role="dialog"], [role="alertdialog"], [role="menu"], [data-slot="select-content"])'
const anyLayer = (state: "data-open" | "data-ending-style") =>
  [...document.querySelectorAll(`${LAYERS}[${state}]`)].some((el) =>
    el.checkVisibility(),
  )

/** Esc 一次只关最上面一层：有一层正在退场时这一下归它，不漏给下面；开着的层自己收。
    last 是最底下的那一层，上面都没有了才轮到它 */
function useEsc(last?: () => void) {
  const bottom = useRef(last)
  useEffect(() => {
    bottom.current = last
  })
  useEffect(() => {
    const esc = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return
      if (anyLayer("data-ending-style")) e.stopPropagation()
      else if (bottom.current && !anyLayer("data-open")) {
        e.stopPropagation()
        bottom.current()
      }
    }
    window.addEventListener("keydown", esc, true)
    return () => window.removeEventListener("keydown", esc, true)
  }, [])
}

/** 指针一到窄条就探出，不等（本人 12-31，KIT 原件是停 500）。留一个 0 的定时，给头和明暗键先拦下的机会 */
const PEEK_AFTER = 0

/** 窄条的探出。out 是正在收回，动效和探出一样；平时是 undefined */
function usePeek(collapsed: boolean) {
  const [peek, setPeek] = useState<"in" | "out">()
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined)

  function reset() {
    clearTimeout(timer.current)
    setPeek(undefined)
  }
  function leave() {
    clearTimeout(timer.current)
    // 减少动效时没有过渡，等不到 transitionend，当场清掉，不然一直吞 Esc
    const still = matchMedia("(prefers-reduced-motion: reduce)").matches
    setPeek((now) => (now && !still ? "out" : undefined))
  }
  useEffect(() => () => clearTimeout(timer.current), [])
  // 正在收回时也占着这一下
  useEsc(collapsed && peek ? leave : undefined)

  return {
    peek: collapsed ? peek : undefined,
    reset,
    strip: {
      onPointerEnter(e: PointerEvent) {
        if (!collapsed || e.pointerType !== "mouse") return
        timer.current = setTimeout(() => setPeek("in"), PEEK_AFTER)
      },
      onPointerLeave: leave,
      onTransitionEnd(e: TransitionEvent) {
        if (e.target === e.currentTarget && e.propertyName === "width")
          setPeek((now) => (now === "out" ? undefined : now))
      },
    },
    /** 头和明暗键不触发探出：要点的键就在指针底下，探出会把它移走。从它们上面移到别处才开始算 */
    still: {
      onPointerEnter() {
        clearTimeout(timer.current)
      },
      onPointerLeave(e: PointerEvent<HTMLElement>) {
        if (!collapsed || e.pointerType !== "mouse") return
        const strip = e.currentTarget.closest('[data-slot="sidebar"]')
        if (
          !(e.relatedTarget instanceof Node) ||
          !strip?.contains(e.relatedTarget)
        )
          return
        clearTimeout(timer.current)
        timer.current = setTimeout(() => setPeek("in"), PEEK_AFTER)
      },
    },
  }
}

type Still = ReturnType<typeof usePeek>["still"]

function NavItem({ page, here, count }: { page: Page; here: boolean; count?: ReactNode }) {
  const { setOpenMobile } = useSidebar()
  const Icon = PAGE_ICON[page]
  return (
    <SidebarMenuItem>
      {/* 一碰就探出、名字就在里面，不再另弹提示（本人 12-31） */}
      <SidebarMenuButton
        data-action-id={`nav.${page}`}
        isActive={here}
        aria-current={here ? "page" : undefined}
        render={<a href={hrefOf(page)} onClick={() => setOpenMobile(false)} />}
      >
        <Icon />
        <span>{PAGE_NAME[page]}</span>
      </SidebarMenuButton>
      {count !== undefined && <SidebarMenuBadge>{count}</SidebarMenuBadge>}
    </SidebarMenuItem>
  )
}

function ThemeKey({ still }: { still: Still }) {
  const dark = useTheme() === "dark"
  return (
    <IconKey
      icon={dark ? SunIcon : MoonIcon}
      name={dark ? "浅色" : "深色"}
      size="icon-sm"
      side="right"
      data-action-id="sidebar.theme"
      onClick={() => setTheme(dark ? "light" : "dark")}
      className="ml-auto group-data-[collapsible=icon]:absolute group-data-[collapsible=icon]:bottom-full group-data-[collapsible=icon]:mb-4 group-data-[collapsible=icon]:ml-0"
      {...still}
    />
  )
}

const two = (n: number) => String(n).padStart(2, "0")
const clockText = (at: number) => {
  const d = new Date(at)
  return `${two(d.getHours())}:${two(d.getMinutes())}`
}

async function logout() {
  try {
    await api("POST", "/api/auth/logout")
    location.href = "/login"
  } catch (error) {
    toast.error(`退出失败：${whyOf(error)}`)
  }
}

/** 侧栏最下面：网关连没连上、什么时候取的数，点开退出登录 */
function Foot({ still }: { still: Still }) {
  const { load, why, updatedAt } = useStore()
  const tone = load === "ready" ? "success" : load === "error" ? "destructive" : "neutral"
  const says = load === "ready" ? "服务正常" : load === "error" ? "连接失败" : "连接中"
  return (
    <div className="relative flex items-center gap-1.5 whitespace-nowrap group-data-[collapsible=icon]:justify-center">
      <Popover>
        <PopoverTrigger
          render={
            <Button
              variant="ghost"
              size="sm"
              aria-label={`网关状态：${says}`}
              data-action-id="sidebar.status"
              className="min-w-0 shrink justify-start gap-2 px-2 group-data-[collapsible=icon]:px-1.5"
            />
          }
        >
          <span className="grid size-4 place-content-center">
            <Dot tone={tone} />
          </span>
          <span role="status" className="group-data-[collapsible=icon]:hidden">
            {says}
          </span>
          {updatedAt !== null && (
            <span className="text-muted-foreground tabular-nums group-data-[collapsible=icon]:hidden">
              {clockText(updatedAt)}
            </span>
          )}
        </PopoverTrigger>
        <PopoverContent side="top" align="start" className="w-56">
          <dl className="flex flex-col gap-2">
            <div className="flex items-center justify-between gap-4">
              <dt className="text-muted-foreground">服务</dt>
              <dd className="min-w-0" data-content>
                <Clip>{why ?? says}</Clip>
              </dd>
            </div>
            <div className="flex items-center justify-between gap-4">
              <dt className="text-muted-foreground">更新于</dt>
              <dd className="tabular-nums">
                {updatedAt === null ? <None /> : clockText(updatedAt)}
              </dd>
            </div>
          </dl>
          {AUTH && (
            <div className="-mx-1 mt-2 flex flex-col border-t pt-2">
              <Button
                variant="ghost"
                size="sm"
                className="justify-start px-1"
                data-action-id="sidebar.logout"
                onClick={logout}
              >
                退出登录
              </Button>
            </div>
          )}
        </PopoverContent>
      </Popover>
      <ThemeKey still={still} />
    </div>
  )
}

/** 常驻的外壳：换页只换 children，侧栏不重挂 */
export function Shell({ page, children }: { page: Page; children: ReactNode }) {
  const { pool, load } = useStore()
  // 侧栏跟着窗口宽窄开合；人点成和窗口不一样的，就照人点的，点回来又跟窗口
  const roomy = useSyncExternalStore(watchWide, () => WIDE.matches)
  const [chosen, setChosen] = useState<boolean | null>(null)
  const pinned = chosen ?? roomy
  const { peek, reset, strip, still } = usePeek(!pinned)

  function toggle() {
    reset()
    setChosen(!pinned === roomy ? null : !pinned)
  }

  return (
    <SidebarProvider
      open={pinned || peek === "in"}
      // 探出时点开合键也是切换，切成真的展开
      onOpenChange={toggle}
      data-peek={peek}
      className="h-svh overflow-hidden"
    >
      <Sidebar variant="inset" collapsible="icon" {...strip}>
        <SidebarHeader className={EDGE} {...still}>
          <div className="flex h-7 items-center gap-2 pl-2 group-data-[collapsible=icon]:justify-center group-data-[collapsible=icon]:pl-0">
            <span
              data-slot="sidebar-brand"
              className="grid size-5 shrink-0 place-content-center"
            >
              <BrandMark className="size-4" />
            </span>
            <a
              href={hrefOf("overview")}
              data-action-id="sidebar.home"
              className="truncate text-base text-foreground group-data-[collapsible=icon]:hidden"
            >
              agy-rotate
            </a>
            <IconTip name={pinned ? "收起侧栏" : "展开侧栏"} side="right">
              <SidebarTrigger
                data-slot="sidebar-trigger"
                data-action-id="sidebar.toggle"
                className="ml-auto transition-colors"
              />
            </IconTip>
          </div>
        </SidebarHeader>
        <SidebarContent className="overflow-hidden">
          <ScrollArea className="min-h-0 flex-1">
            <SidebarGroup className={cn("py-1 in-data-[shell=flush]:py-2", EDGE)}>
              <SidebarMenu>
                {PAGES.map((name) => (
                  <NavItem
                    key={name}
                    page={name}
                    here={name === page}
                    count={
                      name !== "accounts" ? undefined : pool ? (
                        <Num>{pool.accounts.filter(isUsable).length}</Num>
                      ) : load === "loading" ? (
                        <None is="loading" className="w-3" />
                      ) : (
                        "—"
                      )
                    }
                  />
                ))}
              </SidebarMenu>
            </SidebarGroup>
          </ScrollArea>
        </SidebarContent>
        <SidebarFooter className={cn("py-1.5", EDGE)}>
          <Foot still={still} />
        </SidebarFooter>
      </Sidebar>
      <SidebarInset className="min-w-0 overflow-hidden md:border">
        {children}
      </SidebarInset>
    </SidebarProvider>
  )
}
