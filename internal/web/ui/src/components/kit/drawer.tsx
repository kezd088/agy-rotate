import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type CSSProperties,
  type PointerEvent,
  type ReactNode,
  type RefObject,
} from "react"
import { createPortal } from "react-dom"

import {
  ChevronDownIcon,
  ChevronLeftIcon,
  ChevronRightIcon,
  ChevronUpIcon,
  LoadingIcon,
  WidenIcon,
  XIcon,
  type LucideIcon,
} from "@/components/kit/icons"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import {
  Empty,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
} from "@/components/ui/empty"
import { ScrollArea } from "@/components/ui/scroll-area"
import { useSidebar } from "@/components/ui/sidebar"
import {
  Sheet,
  SheetClose,
  SheetContent,
  SheetHeader,
  SheetTitle,
} from "@/components/ui/sheet"
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table"
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs"
import { IconKey, IconTip } from "@/components/kit/icon-key"
import { ASIDE, WIDTH, settleRoom, useRoom } from "@/components/kit/room"
import {
  ColumnName,
  ariaSort,
  inOrder,
  type Sorting,
} from "@/components/kit/sort-key"
import {
  Bone,
  Clip,
  Figure,
  Hint,
  None,
  Num,
  Tag,
  cut,
  NumOf,
  shown as textOf,
  type Tone,
} from "@/components/kit/values"

/** 抽屉头上的一个操作，只放图标，名字悬停出来 */
export type DrawerKey = {
  /** 编号的最后一段，写小写英文，比如 export */
  id: string
  icon: LucideIcon
  name: string
  /** 会删东西的，悬停变红 */
  danger?: boolean
  /** 眼下不能用：置灰，位置留着 */
  disabled?: boolean
  /** 正在做：图标换成转圈，点不了 */
  busy?: boolean
  onClick: () => void
}

/** 置灰的图标键：淡一半，悬停不出底 */
const OFF =
  "aria-disabled:opacity-50 aria-disabled:hover:bg-transparent dark:aria-disabled:hover:bg-transparent"

const HeadKey = ({
  icon: Icon,
  name,
  danger,
  disabled,
  busy,
  small,
  onClick,
  "data-action-id": actionId,
}: Omit<DrawerKey, "id"> & { small?: boolean; "data-action-id": string }) => (
  <IconTip name={name} side="bottom">
    {/* 置灰了也留着悬停，不然看不到它叫什么 */}
    <Button
      variant="ghost"
      size={small ? "icon-xs" : "icon-sm"}
      data-action-id={actionId}
      disabled={disabled || busy}
      focusableWhenDisabled
      className={
        danger
          ? "hover:bg-destructive-soft hover:text-destructive dark:hover:bg-destructive-soft"
          : OFF
      }
      onClick={onClick}
    >
      {busy ? <LoadingIcon className="animate-spin" /> : <Icon />}
    </Button>
  </IconTip>
)

/** 表里开着的那一行滚到看得见，不藏在表头、合计底下 */
function reveal(table: HTMLTableElement | null) {
  const row = table?.querySelector('[data-state="selected"]')
  const view = row?.closest('[data-slot="scroll-area-viewport"]')
  const head = table?.querySelector('[data-slot="table-header"]')
  if (!row || !view || !head) return
  const at = row.getBoundingClientRect()
  const top = head.getBoundingClientRect().bottom
  const totals = table?.querySelector('[data-slot="table-totals"]')
  const bottom =
    totals?.getBoundingClientRect().top ?? view.getBoundingClientRect().bottom
  if (at.top < top) view.scrollTop -= top - at.top
  else if (at.bottom > bottom) view.scrollTop += at.bottom - bottom
}

/** 侧栏开合、抽屉加宽时，正在变宽窄的那条过渡；没在动是 undefined */
const sliding = (el: Element | null) =>
  el
    ?.getAnimations()
    .find(
      (one): one is CSSTransition =>
        one instanceof CSSTransition && one.transitionProperty === "width"
    )

/** 没拖过多宽、最窄拖到多少、最宽时主区左边至少还露多少。和 design/抽屉.md 的 sheet、sheet-min、sheet-rest 是同一组数 */
const BASE = 384
/** 正文里有指标卡的抽屉没拖过时多宽，和 design/抽屉.md 的 sheet-wide 是同一个数 */
const WIDE = 480
const MIN = 320
const REST = 240
/** 拖着越过并排放不下的那条界，要再拖出这么远才换成盖住；往回拖到界上才换回来。停在界上不来回跳 */
const SLACK = 16
/** 焦点在左边那条上时，左右键一下调多少 */
const NUDGE = 24
/** 抽屉左边留得出这么宽，轻提示才让过去。和 design/浮层.md 的 toast-min、toast-gap 是同一组数 */
const TOAST_MIN = 320
const TOAST_GAP = 12

/** 人拖过的宽，并排、盖住、加宽时的左列各记一个，记在这台机器上；null 是没拖过，照默认宽 */
type Side = "beside" | "over" | "aside"
const widths: Record<Side, number | null> = {
  beside: null,
  over: null,
  aside: null,
}
const keptAt = (side: Side) => `kit-drawer:${side}`
try {
  for (const side of ["beside", "over", "aside"] as const)
    widths[side] = Number(localStorage.getItem(keptAt(side))) || null
} catch {
  // 存不了就每次从默认宽开始
}
/** base 是这个抽屉没拖过时的宽：拖回它就当没拖过 */
function keepWidth(side: Side, width: number, base: number) {
  widths[side] = width === base ? null : width
  try {
    if (width === base) localStorage.removeItem(keptAt(side))
    else localStorage.setItem(keptAt(side), String(width))
  } catch {
    // 同上
  }
}

type Sizer = {
  /** 按住左边那条：量一次这会儿能多宽，拖着时不再量。给回现在的宽 */
  grab: () => number
  /** 拖到多宽。松手前不记 */
  pull: (to: number) => void
  drop: () => void
  /** 一下到位并记住 */
  put: (to: (now: number) => number) => void
  /** 加宽或收回：抽屉自己过渡过去，不当帧到位 */
  split: () => void
}

/** 抽屉多宽、推开主区还是盖在上面。宽写在抽屉的 --drawer-width 上，推开写在 data-beside 上，样子在主题里。
    主区被推窄以后，表和顶栏的宽都还够它们自己写在 data-room 上的数，就推开。
    照推开以后的宽算，不看现在推没推开，所以推开了也不会又算成放不下。没有表的页不推，一直盖住。
    加宽时右列还是原来那个宽，左列的宽另写在 --drawer-aside 上：主区只认右列的，一个像素不动 */
function useWidth(
  popup: HTMLElement | null,
  edge: RefObject<HTMLElement | null>,
  table: RefObject<HTMLTableElement | null>,
  /** 没拖过时多宽 */
  base: number,
  /** 加宽着：左边多一列，拖的也是这一列 */
  wide: boolean,
  /** 左边还放不放得下一列 */
  onFits: (fits: boolean) => void
) {
  const { open } = useSidebar()
  const sizer = useRef<Sizer>(null)
  const split = useRef(wide)
  useLayoutEffect(() => {
    split.current = wide
    sizer.current?.split()
  }, [wide])

  useLayoutEffect(() => {
    const inset = '[data-slot="sidebar-inset"]'
    const list = table.current
    const main = list
      ? list.closest<HTMLElement>(inset)
      : document.querySelector<HTMLElement>(inset)
    const page = list?.closest(':has([data-slot="topbar"])') ?? main
    if (!popup || !main || !page) return
    const shell = main.parentElement!
    const gap = shell.querySelector<HTMLElement>('[data-slot="sidebar-gap"]')

    /** most：最宽到多少；room：再宽就并排不下；right：离窗口右边的缝，整框是 0 */
    function measure() {
      const moving = sliding(gap)
      // 侧栏还在动时，照它停下来的宽算
      const side = moving
        ? Number.parseFloat(
            String(
              (moving.effect as KeyframeEffect).getKeyframes().at(-1)!.width
            )
          )
        : (gap?.offsetWidth ?? 0)
      const { marginLeft, marginTop } = getComputedStyle(main!)
      const right = Number.parseFloat(getComputedStyle(popup!).right)
      /** 主区左边到抽屉右边 */
      const free =
        shell.clientWidth - side - Number.parseFloat(marginLeft) - right
      // 推开以后主区和抽屉之间的缝，和主区上面的缝是同一个数，整框是 0
      const change = free - Number.parseFloat(marginTop) - main!.offsetWidth
      const spare = [...page!.querySelectorAll<HTMLElement>("[data-room]")].map(
        (el) => el.clientWidth + change - Number(el.dataset.room)
      )
      return {
        /** 右列、左列加起来最宽到多少 */
        whole: Math.floor(free - REST),
        most: Math.max(base, Math.floor(free - REST)),
        room: list ? Math.floor(Math.min(...spare)) : -Infinity,
        right,
      }
    }
    let span = measure()
    /** 正拖着的宽 */
    let held: number | null = null

    const within = (width: number) =>
      Math.min(span.most, Math.max(MIN, Math.round(width)))
    const kept = (side: Side) => within(widths[side] ?? base)

    /** 并排那个宽放得下就用它，放不下用盖住那个 */
    function widthNow() {
      if (held !== null && !split.current) return within(held)
      const beside = kept("beside")
      return beside <= span.room ? beside : kept("over")
    }

    /** 右列照旧，左边最多还能给左列多宽 */
    const spare = () => span.whole - widthNow()
    const withinAside = (width: number) =>
      Math.min(spare(), Math.max(MIN, Math.round(width)))
    /** 左列多宽；没加宽、放不下是 0 */
    const asideNow = () =>
      split.current && spare() >= MIN
        ? withinAside(held ?? widths.aside ?? WIDE)
        : 0

    /** 照现在的数写到抽屉和被它推的那几块上。没变是 false */
    function show() {
      const width = widthNow()
      const aside = asideNow()
      const beside = width <= span.room
      const tight =
        window.innerWidth <
        span.right + width + aside + TOAST_MIN + 2 * TOAST_GAP
      const px = width === BASE ? "" : `${width}px`
      const more = aside ? `${aside}px` : ""
      onFits(spare() >= MIN)
      edge.current?.setAttribute(
        "aria-valuemax",
        String(aside ? spare() : span.most)
      )
      edge.current?.setAttribute("aria-valuenow", String(aside || width))
      if (aside) {
        // 两列各钉死自己的宽，抽屉变宽的路上里面不重排。收回时左列还在淡，这两个数留着
        const { borderLeftWidth, borderRightWidth } = getComputedStyle(popup!)
        const inner =
          width -
          Number.parseFloat(borderLeftWidth) -
          Number.parseFloat(borderRightWidth)
        popup!.style.setProperty("--drawer-main", `${inner}px`)
        popup!.style.setProperty("--drawer-side", more)
      }
      if (
        popup!.style.getPropertyValue(ASIDE) === more &&
        popup!.style.getPropertyValue(WIDTH) === px &&
        popup!.hasAttribute("data-beside") === beside &&
        popup!.hasAttribute("data-tight") === tight
      )
        return false
      popup!.style.setProperty(WIDTH, px)
      popup!.style.setProperty(ASIDE, more)
      popup!.toggleAttribute("data-beside", beside)
      popup!.toggleAttribute("data-tight", tight)
      settleRoom()
      return true
    }

    function judge() {
      span = measure()
      if (!show()) return
      // 开着时换边：侧栏在动就和它同一个步子，拖窗口就当帧到位。各走各的，中间会窄到藏一下列
      const beat = sliding(gap)?.effect?.getTiming()
      for (const one of [...main!.getAnimations(), sliding(popup)])
        if (!one) continue
        else if (beat)
          one.effect?.updateTiming({
            duration: Number(beat.duration),
            easing: beat.easing,
          })
        else one.finish()
    }

    /** 人在调宽：主区和轻提示贴着抽屉走，不在后面慢慢跟 */
    function follow() {
      if (!show()) return
      const pushed = document.querySelectorAll("[data-sonner-toaster]")
      for (const el of [main!, ...pushed])
        for (const one of el.getAnimations()) one.finish()
      sliding(popup)?.finish()
    }

    function keep(width: number) {
      if (split.current) return keepWidth("aside", withinAside(width), WIDE)
      width = within(width)
      if (width <= span.room) return keepWidth("beside", width, base)
      // 从并排拖过界的，并排那个宽也跟着，不然一松手又弹回并排
      if (kept("beside") <= span.room) keepWidth("beside", width, base)
      keepWidth("over", width, base)
    }

    judge()
    sizer.current = {
      grab() {
        span = measure()
        return asideNow() || widthNow()
      },
      pull(to) {
        if (split.current) {
          held = withinAside(to)
          return follow()
        }
        const width = within(to)
        const stuck =
          popup.hasAttribute("data-beside") &&
          width > span.room &&
          width < span.room + SLACK
        held = stuck ? span.room : width
        follow()
      },
      drop() {
        if (held === null) return
        keep(held)
        held = null
        follow()
      },
      put(to) {
        span = measure()
        keep(to(asideNow() || widthNow()))
        follow()
      },
      split() {
        held = null
        show()
      },
    }
    let frame = 0
    // 等到这一帧画之前再量：侧栏跟着窗口收起、展开的，那时已经换好
    const resized = () => {
      cancelAnimationFrame(frame)
      frame = requestAnimationFrame(judge)
    }
    window.addEventListener("resize", resized)
    const watch = new MutationObserver(judge)
    watch.observe(page, { subtree: true, attributeFilter: ["data-room"] })
    return () => {
      sizer.current = null
      cancelAnimationFrame(frame)
      window.removeEventListener("resize", resized)
      watch.disconnect()
    }
  }, [popup, edge, table, open, base, onFits])

  return sizer
}

/** 抽屉的左边：按住拖宽窄，双击或回车回默认宽，左右键一下调一档。加宽时调的是左列 */
function Edge({
  ref,
  sizer,
  base,
  name,
  "data-action-id": actionId,
}: {
  ref: RefObject<HTMLDivElement | null>
  sizer: RefObject<Sizer | null>
  base: number
  name: string
  "data-action-id": string
}) {
  /** 按下时指针在哪、抽屉多宽；moved 是拖开过了 */
  const from = useRef<{ x: number; width: number; moved: boolean } | null>(null)
  const [held, setHeld] = useState(false)
  const reset = () => sizer.current?.put(() => base)

  function press(e: PointerEvent<HTMLElement>) {
    if (e.button || !sizer.current) return
    e.currentTarget.setPointerCapture(e.pointerId)
    from.current = { x: e.clientX, width: sizer.current.grab(), moved: false }
    setHeld(true)
  }
  function move(e: PointerEvent<HTMLElement>) {
    const at = from.current
    // 还没拖开的不算拖；拖开过再回到起点的照样算，宽跟着回去
    if (!at || (!at.moved && e.clientX === at.x)) return
    at.moved = true
    sizer.current?.pull(at.width + at.x - e.clientX)
  }
  function leave() {
    from.current = null
    setHeld(false)
    sizer.current?.drop()
  }
  function key(e: ReactKeyboardEvent) {
    if (e.metaKey || e.ctrlKey || e.altKey || e.shiftKey) return
    // 边在抽屉左边，往左是变宽
    const by = { ArrowLeft: NUDGE, ArrowRight: -NUDGE }[e.key]
    if (by) sizer.current?.put((now) => now + by)
    else if (e.key === "Enter") reset()
    else return
    e.preventDefault()
  }

  return (
    <div
      ref={ref}
      data-slot="drawer-edge"
      data-action-id={actionId}
      data-resizing={held || undefined}
      role="separator"
      aria-orientation="vertical"
      aria-label={name}
      aria-valuemin={MIN}
      tabIndex={0}
      // 按住时不选中文字，焦点也留在原处
      onMouseDown={(e) => e.preventDefault()}
      onPointerDown={press}
      onPointerMove={move}
      onLostPointerCapture={leave}
      onDoubleClick={reset}
      onKeyDown={key}
    />
  )
}

/** 隔这么久没再按 ↑↓，才算停下来；单位毫秒 */
const SETTLE = 160
/** 上下键归它们自己用的地方：能打字的框、下拉和菜单，连开它们的键 */
const OWN_ARROWS =
  'input, textarea, select, [contenteditable]:not([contenteditable="false"]), [role="combobox"], [role="listbox"], [role="menu"], [aria-haspopup="listbox"], [aria-haspopup="menu"]'
/** 开着的浮层：菜单、下拉、对话框、媒体预览。抽屉自己也是 dialog，用的时候除开 */
const FLOATS = ["menu", "listbox", "dialog", "alertdialog"]
  .map((role) => `[role="${role}"][data-open]`)
  .join()

/** 抽屉开着时按 ↑↓ 换条。hurry：按着不放，或离上一下很近 */
function useArrows(
  popup: HTMLElement | null,
  open: boolean,
  step: (by: 1 | -1, hurry: boolean) => void
) {
  const act = useRef(step)
  useLayoutEffect(() => {
    act.current = step
  })
  useEffect(() => {
    if (!popup || !open) return
    let last = -Infinity
    function press(e: KeyboardEvent) {
      if (e.key !== "ArrowUp" && e.key !== "ArrowDown") return
      if (e.metaKey || e.ctrlKey || e.altKey || e.shiftKey) return
      if (e.defaultPrevented || e.isComposing) return
      if ((e.target as HTMLElement).closest?.(OWN_ARROWS)) return
      if ([...document.querySelectorAll(FLOATS)].some((one) => one !== popup))
        return
      e.preventDefault()
      const hurry = e.repeat || e.timeStamp - last < SETTLE
      last = e.timeStamp
      act.current(e.key === "ArrowUp" ? -1 : 1, hurry)
    }
    window.addEventListener("keydown", press)
    return () => window.removeEventListener("keydown", press)
  }, [popup, open])
}

/** 抽屉里哪些是值。字段名、节名、键和下拉的框不在里面：换一条时它们没变，不许动 */
const VALUES = [
  '[data-slot="drawer-title"]',
  '[data-slot="drawer-head"] > *',
  '[data-slot="drawer-nums"] dd',
  '[data-slot="media-facts"] > *',
  '[data-slot="drawer-section"] > h3 > *',
  '[data-slot="drawer-line"] > dd:not(:has([data-slot="select-trigger"]))',
  '[data-slot="drawer-line"] [data-slot="select-value"]',
  '[data-slot="slices"] > li > *',
  // 节里直接放的一整块，比如播放器
  '[data-slot="drawer-section"] > :not(h3, [data-slot="drawer-line"], [data-slot="drawer-nums"], [data-slot="slices"], [data-slot="table-container"], [data-slot="small-foot"], [data-slot="section-keys"])',
].join()

/** 这一处现在长什么样：看得见的字，加上图、标、色和条的长短 */
const lookOf = (el: Element) =>
  [
    textOf(el),
    ...Array.from(
      el.querySelectorAll("svg, img, video, audio, [data-tone], [style]"),
      (part) =>
        ["class", "src", "data-tone", "style"]
          .map((name) => part.getAttribute(name))
          .join()
    ),
  ].join("\n")

/** 换了一条以后，只有变了的值从下面轻轻移入，和表里「值变了的格子」是同一个动效；没变的一动不动。
    数字自己逐位换，不再整块动 */
function useMoves(
  box: RefObject<HTMLElement | null>,
  values: string,
  /** 第几次换：和上一次画的时候不一样才比 */
  turn: number | string,
  /** 换的时候才冒出来的一块：第一次画就算变了 */
  fresh = false
) {
  const last = useRef<{
    turn: number | string
    looks: Map<Element, string[]>
  }>(null)
  useLayoutEffect(() => {
    // 下拉的值由它自己再画一遍才到位：等这一轮都画完再比，还在同一帧里
    queueMicrotask(() => {
      const before = last.current
      if (!box.current) {
        last.current = null
        return
      }
      const turned = before ? before.turn !== turn : fresh
      const looks = new Map<Element, string[]>()
      const moved: HTMLElement[] = []
      for (const el of box.current.querySelectorAll<HTMLElement>(values)) {
        const look = lookOf(el)
        // 格子照第几行第几列比：换一条、翻一页，行是另一批，位置还是那个位置
        const cell = el instanceof HTMLTableCellElement ? el : null
        const row = cell?.parentElement as HTMLTableRowElement | undefined
        const holder = row?.parentElement ?? el
        const at = cell ? row!.sectionRowIndex * row!.cells.length + cell.cellIndex : 0
        if (!looks.has(holder)) looks.set(holder, [])
        looks.get(holder)![at] = look
        if (!turned || !look || before?.looks.get(holder)?.[at] === look) continue
        if (!el.querySelector("[data-swap], [data-held]")) moved.push(el)
      }
      last.current = { turn, looks }
      if (!moved.length) return
      // 上一次还没动完又换了：拿掉、量一下、再写上，动效才从头走
      moved.forEach((el) => el.removeAttribute("data-moved"))
      void box.current.offsetWidth
      moved.forEach((el) => el.setAttribute("data-moved", ""))
    })
  })
}

/** 焦点现在还得过去：连在页面上、看得见（没被藏、有尺寸）、没被整块停用 */
function canFocus(el: HTMLElement | null): el is HTMLElement {
  if (!el?.isConnected || el.closest("[inert]")) return false
  const { width, height } = el.getBoundingClientRect()
  return (
    width > 0 && height > 0 && el.checkVisibility({ visibilityProperty: true })
  )
}

/** 抽屉开着时换到第几条了；swapped 是刚打开以后换过没有 */
const Turn = createContext({ n: 0, swapped: false })

/** 固定的头上放名字的那一格。undefined 是不在抽屉里 */
const TitleSpot = createContext<HTMLElement | null | undefined>(undefined)

/** 头上写着「页名 / 名字」的抽屉：正文的对象头里名字再写大一号 */
const Trail = createContext(false)

/** 页签的一页 */
export type DrawerTab = {
  /** 编号的最后一段，写小写英文 */
  id: string
  icon: LucideIcon
  name: string
  /** 这一条没有这一页的内容：置灰，位置留着，先看第一页 */
  disabled?: boolean
  body: ReactNode
  /** 写了的，头上多一个「展开」键：抽屉往左加宽一列，这一页挪过去，页签条上不再留它。只给一页写 */
  aside?: {
    /** 一共几条，写在左列的头上 */
    count: number
    /** 左列放什么，比 body 宽。没有内容的（disabled）也照写：表头留着，正中画空状态 */
    body: ReactNode
  }
}

/** 在加宽出来的左列里：一共几条写在列头上，小表的表尾不再写 */
const InAside = createContext(false)

/** 能挪到左列的那一页里的小表照哪一列排：窄的、宽的是同一份记录，加宽、收回时次序不变 */
const SortSpot = createContext<
  [Sorting, (sorting: Sorting) => void] | undefined
>(undefined)

/** 抽屉底上放表尾的那一格，在滚动区外面。null 是不在抽屉里，或还没画出来 */
const FootSpot = createContext<HTMLElement | null>(null)

/** 点行开的抽屉。of 是开着的那一行，null 是关上；关的时候还在滑出，内容留着刚才那行的 */
export function Drawer<Row>({
  of,
  among,
  onStep,
  onClose,
  keys,
  table,
  trail,
  wide,
  tabs,
  actionId = "drawer",
  children,
}: {
  of: Row | null
  /** 前后能翻到哪些行，照表里的次序；of 是里面的一个 */
  among: Row[]
  onStep: (row: Row) => void
  onClose: () => void
  /** 对这一行的操作，放在头上，会删东西的放最后 */
  keys?: (row: Row) => DrawerKey[]
  /** 翻到哪行，这张表就滚到哪行 */
  table: RefObject<HTMLTableElement | null>
  /** 从哪一页点开的：头上写成「页名 / 名字」，正文的对象头里名字再写大一号 */
  trail?: string
  /** 正文里有指标卡的，默认宽一档 */
  wide?: boolean
  /** 内容分几页：对象头下面出一条页签，换到另一条时还停在这一页。写在模块外的函数里也行，引用不用稳定 */
  tabs?: (row: Row) => DrawerTab[]
  /** 头上的键的编号的第一段 */
  actionId?: string
  /** 正文；分了页的，这里只放页签上面的对象头 */
  children: (row: Row) => ReactNode
}) {
  const base = wide ? WIDE : BASE
  const popup = useRef<HTMLDivElement>(null)
  const [shown, setShown] = useState<HTMLDivElement | null>(null)
  const mount = useCallback((el: HTMLDivElement | null) => {
    popup.current = el
    setShown(el)
  }, [])
  const edge = useRef<HTMLDivElement>(null)
  // 订着：抽屉在的时候，让位的标记才有人写
  useRoom()
  const stepped = useRef(false)
  const now = {
    row: of,
    at: of === null ? -1 : among.indexOf(of),
    count: among.length,
  }
  const [last, setLast] = useState(now)
  if (
    of !== null &&
    (of !== last.row || now.at !== last.at || now.count !== last.count)
  )
    setLast(now)
  const { row, at, count } = of === null ? last : now
  const pages = row === null ? undefined : tabs?.(row)
  /** 能挪到左列去的那一页 */
  const extra = pages?.find((one) => one.aside)
  const [want, setWant] = useState(false)
  const [fits, setFits] = useState(true)
  const split = want && fits && !!extra
  /** 左列在不在：in 刚展开，out 正在收回，back 收到一半又展开；null 是没有 */
  const [aside, setAside] = useState<"in" | "out" | "back" | null>(null)
  if (split && (aside === null || aside === "out"))
    setAside(aside ? "back" : "in")
  if (!split && (aside === "in" || aside === "back")) setAside("out")
  const sizer = useWidth(shown, edge, table, base, split, setFits)
  // 收回的过渡走完，左列才拿走
  useLayoutEffect(() => {
    if (aside !== "out") return
    let stale = false
    Promise.allSettled([sliding(shown)?.finished]).then(
      () => stale || setAside(null)
    )
    return () => {
      stale = true
    }
  }, [aside, shown])
  /** 开着时换到另一行，n 加一。刚打开那一下不算，抽屉自己在滑 */
  const open = of !== null
  const [turn, setTurn] = useState({ open, at: now.at, n: 0, swapped: false })
  const [sorting, setSorting] = useState<Sorting>(null)
  if (turn.open !== open || (open && turn.at !== now.at)) {
    const swapped = turn.open && open
    // 关掉再开，从默认的次序开始
    if (open && !turn.open) setSorting(null)
    setTurn({ open, at: now.at, n: turn.n + +swapped, swapped })
  }
  useMoves(popup, VALUES, turn.n)
  const [title, setTitle] = useState<HTMLElement | null>(null)
  const [foot, setFoot] = useState<HTMLElement | null>(null)

  useLayoutEffect(() => {
    if (stepped.current) reveal(table.current)
    stepped.current = false
  }, [of, table])

  /** 看着的这一条在页面上是哪一行、哪张卡：关了以后焦点还给它，不还给最早点开的那一条 */
  const home = useRef<HTMLElement>(null)
  useLayoutEffect(() => {
    if (of === null) return
    const page =
      table.current ?? document.querySelector('[data-slot="sidebar-inset"]')
    home.current =
      page?.querySelector<HTMLElement>('[data-state="selected"][tabindex]') ??
      null
  }, [of, table])
  /** 焦点在不在抽屉里。抽屉里的下拉、菜单也挂在它自己的 sheet-portal 底下，焦点在它们里面也算 */
  const holds = useCallback(
    () =>
      !!shown
        ?.closest('[data-slot="sheet-portal"]')
        ?.contains(document.activeElement),
    [shown]
  )
  // 开着下拉、菜单时抽屉被关掉：先把焦点收回抽屉自己身上。不收的话两边一起拆，
  // 下拉在抽屉后面再还一次焦点，还给的是最早点开的那一条
  useLayoutEffect(() => {
    if (of === null && holds() && !shown?.contains(document.activeElement))
      shown?.focus({ preventScroll: true })
  }, [of, holds, shown])
  function goHome() {
    // 焦点在页面别的控件上的，人自己走过去了，不拉回来
    if (document.activeElement !== document.body && !holds()) return false
    // 要还的那一条已经不在了，交回底层，照它自己的办法还
    return canFocus(home.current) ? home.current : true
  }

  /** 连着按 ↑↓ 时先走到了哪一行：头上的第几条先变，正文和表等停下来再换，只换到最后那一行 */
  const [ahead, setAhead] = useState<{ from: Row; to: Row } | null>(null)
  if (ahead && ahead.from !== of) setAhead(null)
  const aim = ahead ? among.indexOf(ahead.to) : at
  const settle = useRef<number>(undefined)
  useEffect(() => () => window.clearTimeout(settle.current), [of])

  function step(by: 1 | -1, hurry = false) {
    const to = among[aim + by]
    if (of === null || to === undefined) return
    window.clearTimeout(settle.current)
    const land = () => {
      stepped.current = true
      onStep(to)
    }
    if (!hurry) return land()
    setAhead({ from: of, to })
    settle.current = window.setTimeout(land, SETTLE)
  }
  useArrows(shown, open, step)

  return (
    <Sheet
      open={of !== null}
      onOpenChange={(next) => !next && onClose()}
      // 滑出去了才收回一列，下次打开从一列开始
      onOpenChangeComplete={(next) => !next && setWant(false)}
      modal={false}
      disablePointerDismissal
    >
      {/* 焦点先落在抽屉自己身上，不落在头上第一个键：那会一打开就弹出它的名字 */}
      <SheetContent
        ref={mount}
        initialFocus={popup}
        finalFocus={goHome}
        showCloseButton={false}
        data-aside={aside ?? undefined}
      >
        {row !== null && (
          <>
            <SheetHeader className="flex-row items-center gap-1 pr-2!">
              {/* 名字由正文里的 DrawerHead 放进来：正文怎么滚它都在 */}
              <SheetTitle
                className="flex min-w-0 flex-1"
                data-user-content
              >
                {trail && <span data-slot="drawer-trail">{trail} / </span>}
                <span ref={setTitle} data-slot="drawer-title" className="min-w-0" />
              </SheetTitle>
              {extra && (
                <HeadKey
                  icon={WidenIcon}
                  name={split ? "收起" : `展开${extra.name}`}
                  data-action-id={`${actionId}.aside`}
                  // 展开着换到没有内容的人，还得收得起来
                  disabled={!split && (extra.disabled || !fits)}
                  onClick={() => setWant(!split)}
                />
              )}
              {keys?.(row).map(({ id, ...key }) => (
                <HeadKey
                  key={key.name}
                  data-action-id={`${actionId}.key.${id}`}
                  {...key}
                />
              ))}
              <span
                className="px-1 text-right text-sm whitespace-nowrap text-muted-foreground tabular-nums"
                style={{ minWidth: `calc(${String(count).length * 2 + 3}ch)` }}
              >
                {aim < 0 ? "—" : aim + 1} / {count}
              </span>
              <HeadKey
                icon={ChevronUpIcon}
                name="上一条"
                data-action-id={`${actionId}.prev`}
                disabled={aim <= 0}
                onClick={() => step(-1)}
              />
              <HeadKey
                icon={ChevronDownIcon}
                name="下一条"
                data-action-id={`${actionId}.next`}
                disabled={aim === count - 1}
                onClick={() => step(1)}
              />
              <IconTip name="关闭" side="bottom">
                <SheetClose
                  data-slot="sheet-close"
                  data-action-id={`${actionId}.close`}
                  render={<Button variant="ghost" size="icon-sm" />}
                >
                  <XIcon />
                </SheetClose>
              </IconTip>
            </SheetHeader>
            <ScrollArea className="min-h-0 flex-1">
              {/* 换一条不重建：布局、滚到哪都留着，只换值 */}
              <div data-slot="drawer-body" data-user-content>
                <Turn value={turn}>
                  <NumOf value={turn.n}>
                    <TitleSpot value={title}>
                      <FootSpot value={foot}>
                        <Trail value={!!trail}>
                          {children(row)}
                          {pages && (
                            <Pages
                              of={pages}
                              split={split}
                              sorting={[sorting, setSorting]}
                              actionId={actionId}
                            />
                          )}
                        </Trail>
                      </FootSpot>
                    </TitleSpot>
                  </NumOf>
                </Turn>
              </div>
            </ScrollArea>
            {/* 最后一节是小表时，它的表尾由 SmallTable 放进来；不是就空着，不占高、不画线 */}
            <div
              ref={setFoot}
              data-slot="drawer-foot"
              className="shrink-0"
              data-user-content
            />
            {aside && extra && (
              <Turn value={turn}>
                <NumOf value={turn.n}>
                  <SortSpot value={[sorting, setSorting]}>
                    <Aside of={extra} is={aside} />
                  </SortSpot>
                </NumOf>
              </Turn>
            )}
            <Edge
              ref={edge}
              sizer={sizer}
              base={split ? WIDE : base}
              name={split ? `${extra.name}宽度` : "抽屉宽度"}
              data-action-id={`${actionId}.resize`}
            />
          </>
        )}
      </SheetContent>
    </Sheet>
  )
}

/** 加宽出来的左列：和右列一样高的头，下面这一页自己滚，表尾钉在列底 */
function Aside({
  of: { icon: Icon, name, disabled, aside },
  is,
}: {
  of: DrawerTab
  is: "in" | "out" | "back"
}) {
  const turn = useContext(Turn)
  // 展开的那一下不算换了一条：表里的值跟着整列淡入，不各自再移一遍
  const [born] = useState(turn.n)
  const [foot, setFoot] = useState<HTMLElement | null>(null)
  return (
    <section
      data-slot="drawer-aside"
      data-is={is}
      aria-label={name}
      inert={is === "out"}
      data-user-content
    >
      <header data-slot="drawer-aside-head">
        {name}
        <Badge variant="secondary">
          <Num>{aside!.count}</Num>
        </Badge>
      </header>
      <ScrollArea className="min-h-0 flex-1">
        <div data-slot="drawer-body">
          <Turn value={{ ...turn, swapped: turn.swapped && turn.n !== born }}>
            <FootSpot value={foot}>
              <InAside value>{aside!.body}</InAside>
            </FootSpot>
          </Turn>
        </div>
      </ScrollArea>
      <div ref={setFoot} data-slot="drawer-foot" className="shrink-0" />
      {disabled && (
        <Empty data-aside-none>
          <EmptyHeader>
            <EmptyMedia className="text-muted-foreground">
              <Icon />
            </EmptyMedia>
            <EmptyTitle>没有{name}</EmptyTitle>
          </EmptyHeader>
        </Empty>
      )}
    </section>
  )
}

/** 页签和它下面的那一页。记着看的是哪一页，换到另一条时不跳回第一页。
    加宽时挪到左列的那一页不留页签，看的是哪一页另记：收回后还是展开前那一页 */
function Pages({
  of: all,
  split,
  sorting,
  actionId,
}: {
  of: DrawerTab[]
  split: boolean
  sorting: [Sorting, (sorting: Sorting) => void]
  actionId: string
}) {
  const [narrowAt, setNarrowAt] = useState<string | null>(null)
  const [wideAt, setWideAt] = useState<string | null>(null)
  const [was, setWas] = useState(split)
  if (was !== split) {
    setWas(split)
    if (split) setWideAt(narrowAt)
  }
  const of = split ? all.filter((one) => !one.aside) : all
  const chosen = split ? wideAt : narrowAt
  const setChosen = split ? setWideAt : setNarrowAt
  const page = of.find(({ id, disabled }) => id === chosen && !disabled) ?? of[0]
  return (
    <>
      <div data-slot="drawer-tabs">
        <Tabs value={page.id} onValueChange={(id: string) => setChosen(id)}>
          <TabsList variant="line">
            {of.map(({ id, icon: Icon, name, disabled }) => (
              <TabsTrigger
                key={id}
                value={id}
                disabled={disabled}
                data-action-id={`${actionId}.tab.${id}`}
              >
                <Icon />
                {name}
              </TabsTrigger>
            ))}
          </TabsList>
        </Tabs>
      </div>
      <div
        key={page.id}
        data-slot="drawer-panel"
        role="tabpanel"
        aria-label={page.name}
        // 刚打开时抽屉自己在滑，不再淡
        data-turned={narrowAt || wideAt ? "" : undefined}
      >
        <SortSpot value={page.aside && sorting}>{page.body}</SortSpot>
      </div>
    </>
  )
}

/** 只把名字放到抽屉固定的头上。正文最上面是自己的一行时用它（素材的 MediaFacts），别的用 DrawerHead */
export function DrawerTitle({ children }: { children: string }) {
  const spot = useContext(TitleSpot)
  const title = <Clip>{children}</Clip>
  return spot === undefined ? title : spot && createPortal(title, spot)
}

/** 对象头：名字放在抽屉固定的头上，正文这一块是头像或标、一行小字，右边状态签。
    抽屉写了 trail 的，这里把名字再写大一号；keys 是下面一排带框的键，图标加字，放最常做的几件，会删东西的仍放头上 */
export function DrawerHead({
  mark,
  name,
  sub,
  href,
  keys,
  actionId = "drawer",
  children,
}: {
  mark: ReactNode
  name: string
  sub?: string | null
  /** 那行小字能点的，点了去哪 */
  href?: string
  keys?: DrawerKey[]
  /** 键的编号的第一段 */
  actionId?: string
  /** 状态签、一叠头像 */
  children?: ReactNode
}) {
  const again = useContext(Trail)
  return (
    <>
      <div data-slot="drawer-head">
        {mark}
        <div data-slot="drawer-name">
          <DrawerTitle>{name}</DrawerTitle>
          {again && <Clip className="text-foreground">{name}</Clip>}
          {sub && (
            <Clip className="drawer-sub" href={href} actionId={`${actionId}.link`}>
              {sub}
            </Clip>
          )}
        </div>
        {children}
      </div>
      {keys && keys.length > 0 && (
        <div data-slot="drawer-acts">
          {keys.map(({ id, icon: Icon, name: does, disabled, busy, onClick }) => (
            <Button
              key={id}
              variant="outline"
              size="sm"
              data-action-id={`${actionId}.act.${id}`}
              disabled={disabled || busy}
              onClick={onClick}
            >
              {busy ? <LoadingIcon className="animate-spin" /> : <Icon />}
              {does}
            </Button>
          ))}
        </div>
      )}
    </>
  )
}

/** 横排的一个数 */
export type KeyNum = {
  name: string
  /** 写出来的字：照它留宽，放不下时悬停出它。这一条没有值的写 null：格子照留，画「—」 */
  text: string | null
  /** 画成什么样，用值的件；不写就是一个数 */
  value?: ReactNode
  /** 指标卡里数后面的一枚小签：好了还是差了，如「+12%」 */
  tag?: { name: string; tone: Tone } | false
  /** 指标卡里数下面的一行：拿来比的那个数，如「前 7 天 48 次」。不写说明句 */
  note?: string
}

/** 名字的一个字、数里的一个标点，各是几个数字宽 */
const WORD = 1.5
const POINT = 0.5
const roomOf = ({ name, text }: KeyNum) =>
  Math.max(
    name.length * WORD,
    [...(text ?? "—")].reduce((sum, c) => sum + (",./".includes(c) ? POINT : 1), 0)
  )

/** 对象头下面横排的几个主要的数：上面名字，下面数，中间短竖线。只给打开就是来看数的抽屉，来看画面、看正文的不用。最多四个，再多的写成字段行；没有值的也占着格，换一条时竖线不挪。
    平时几个一样宽；有长的，短的让给它；都让完了还放不下才出省略号，悬停看全 */
export function KeyNums({
  of: nums,
  cards,
  loading,
}: {
  of:
    | [KeyNum]
    | [KeyNum, KeyNum]
    | [KeyNum, KeyNum, KeyNum]
    | [KeyNum, KeyNum, KeyNum, KeyNum]
  /** 排成两列指标卡，数大一档，带小签和一行对比。给宽一档的抽屉（Drawer 的 wide），放在节里 */
  cards?: boolean
  /** 还在取：名字照写，数是灰条，小签不画；text 先写 null。会有对比那一行的，note 先写空字符串，那一行也画灰条；
      不写 note 就不占那一行 */
  loading?: boolean
}) {
  if (cards)
    return (
      <dl data-slot="drawer-nums" data-cards="">
        {nums.map(({ name, text, value, tag, note }) => (
          <div key={name}>
            <dt>{name}</dt>
            <dd data-slot="card-num">
              <Hint tip={text ?? ""} when={cut} render={<span />}>
                {loading ? (
                  <None is="loading" className="w-16" />
                ) : text === null ? (
                  <None />
                ) : (
                  (value ?? <Figure>{text}</Figure>)
                )}
              </Hint>
              {!loading && tag && <Tag tone={tag.tone}>{tag.name}</Tag>}
            </dd>
            {loading && note !== undefined && (
              <dd data-slot="card-note">
                <None is="loading" className="w-24" />
              </dd>
            )}
            {!loading && note && (
              <Hint tip={note} when={cut} render={<dd data-slot="card-note" />}>
                {note}
              </Hint>
            )}
          </div>
        ))}
      </dl>
    )
  const rooms = nums.map(roomOf)
  const all = rooms.reduce((sum, n) => sum + n, 0)
  return (
    <dl data-slot="drawer-nums" style={{ "--n": nums.length } as CSSProperties}>
      {nums.map(({ name, text, value }, i) => (
        <div
          key={name}
          style={
            { "--ch": rooms[i], "--part": rooms[i] / all } as CSSProperties
          }
        >
          <Hint tip={name} when={cut} render={<dt />}>
            {name}
          </Hint>
          <Hint tip={text} when={cut} render={<dd />}>
            {loading ? (
              <None is="loading" className="w-10" />
            ) : text === null ? (
              <None />
            ) : (
              (value ?? <Figure>{text}</Figure>)
            )}
          </Hint>
        </div>
      ))}
    </dl>
  )
}

/** 一节。里面放字段行，或一张小表；小表的表头已经写着是什么的，不另写节名 */
export const Section = ({
  name,
  beside,
  keys,
  ruled,
  actionId = "drawer",
  children,
}: {
  name?: string
  /** 节名后面的计数 */
  beside?: ReactNode
  /** 只管这一节的操作，放在节名右边，只放图标 */
  keys?: DrawerKey[]
  /** 上面画一条通栏的线：和上一节是两类东西时才用，如字段和指标卡 */
  ruled?: boolean
  /** 键的编号的第一段 */
  actionId?: string
  children?: ReactNode
}) => (
  <section data-slot="drawer-section" data-ruled={ruled ? "" : undefined}>
    {name && (
      <h3>
        {name}
        {beside}
        {keys && (
          <span data-slot="section-keys">
            {keys.map(({ id, ...key }) => (
              <HeadKey
                key={id}
                small
                data-action-id={`${actionId}.section.${id}`}
                {...key}
              />
            ))}
          </span>
        )}
      </h3>
    )}
    {children}
  </section>
)

/** 字段行。值的左边都在一条线上：带框的件也从这条线起，不许往列外伸 */
export const Line = ({
  name,
  icon: Icon,
  children,
}: {
  name: string
  /** 名字前面的图标。一个抽屉里要写都写，不写都不写 */
  icon?: LucideIcon
  children: ReactNode
}) => (
  <div data-slot="drawer-line" data-icon={Icon ? "" : undefined}>
    <dt>
      {Icon && <Icon aria-hidden />}
      {name}
    </dt>
    <dd className="*:ml-0!">{children}</dd>
  </div>
)

/** 小表一页最少几行。表尾没钉在抽屉底的，一页就是这么多 */
const LEAST = 5
/** 小表一行多高，和 design/表格.md 的 table-row 是同一个数。格子里的东西再高也撑不开它，见 build.mjs 的 small-cell */
const ROW = 40

/** 抽屉正文的最后一样东西是这张小表：在最后一节里，后面除了它自己的表尾没有别的 */
const ENDS =
  ':is([data-slot="drawer-body"], [data-slot="drawer-body"] > [data-slot="drawer-panel"]:last-child) > [data-slot="drawer-section"]:last-child > :nth-last-child(1 of :not([data-slot="small-foot"]))'

/** 表头到钉在底的表尾之间放得下几行。只看表的上面有多高，行高用定好的数，和这一页是哪几行无关：
    拿量到的行高算，翻一页行数就变，行数一变又翻到别的页，停不下来。
    轻提示让抽屉头往下让出的那一截照没让算：它一来一走，行数不跟着变 */
function fitting(table: HTMLTableElement, foot: HTMLElement) {
  const view = table.closest('[data-slot="scroll-area-viewport"]')!
  const popup = table.closest('[data-slot="sheet-content"]')!
  const head = popup.querySelector('[data-slot="sheet-header"]')!
  const rows = table.tBodies[0]
  const pinned = foot.closest('[data-slot="drawer-foot"]')
  const room =
    view.getBoundingClientRect().height +
    Number.parseFloat(getComputedStyle(head).marginBottom) -
    (pinned ? 0 : foot.offsetHeight)
  const above =
    rows.getBoundingClientRect().top -
    view.querySelector('[data-slot="drawer-body"]')!.getBoundingClientRect().top
  return Math.max(LEAST, Math.floor(Math.round(room - above) / ROW))
}

/** 节里的小表：第一列是名字，后面的列靠右，点列名排序。底下左边是一共几条，两页以上右边出翻页；换一条记录回到第一页。
    抽屉正文到这张表为止时，表尾钉在抽屉底，和主区的表尾对成一条线，一页放得下几行就放几行 */
export function SmallTable<Row>({
  columns,
  rows,
  rowId,
  unit = "条",
  actionId = "small-table",
  loading,
}: {
  columns: {
    /** 排序键的编号的最后一段，写小写英文 */
    id: string
    name: string
    /** 按什么排；不写就不能排。没有值的不管升降都在最后 */
    sort?: (row: Row) => number | string | null | undefined
    cell: (row: Row) => ReactNode
    /** 最长的值有几个数字宽。每列都写了，列宽就定死，换一条、没有内容时表头不挪；多出来的宽照比例分 */
    ch?: number
  }[]
  rows: Row[]
  rowId: (row: Row) => string
  /** 计数的量词 */
  unit?: string
  /** 翻页键的编号的第一段；一个抽屉里有两张小表时各写各的 */
  actionId?: string
  /** 还在取：表头照真的画，rows 先给空的。已经知道有几条就写几（主区那一行上有），照几条画，底下的节不挪；
      不知道写 true，放得下几行画几行 */
  loading?: boolean | number
}) {
  const turn = useContext(Turn)
  /** from：翻到从第几行起。记行不记页，拖高窗口、一页变多时还停在看着的那几行 */
  const [at, setAt] = useState({ from: 0, turn: turn.n })
  if (at.turn !== turn.n) setAt({ from: 0, turn: turn.n })
  const [size, setSize] = useState(LEAST)
  const known = typeof loading === "number"
  // 知道是 0 条也算在取
  const waiting = known || !!loading
  const total = known ? loading : rows.length
  const pages = Math.ceil(total / size)
  const page = Math.min(Math.floor(at.from / size), Math.max(0, pages - 1))
  const own = useState<Sorting>(null)
  const [sorting, setSorting] = useContext(SortSpot) ?? own
  // 先排完再分页，不是只排看着的这一页
  const here = inOrder(rows, columns, sorting).slice(
    page * size,
    (page + 1) * size
  )
  const table = useRef<HTMLTableElement>(null)
  const bottom = useRef<HTMLDivElement>(null)
  useMoves(
    table,
    "tbody td",
    `${turn.n}.${at.from}.${sorting?.id}.${sorting?.desc}`,
    turn.swapped
  )
  const spot = useContext(FootSpot)
  const counted = useContext(InAside)
  const [ends, setEnds] = useState(false)
  // 后面还有没有别的节、放得下几行，只有画出来才知道：每次画完看一眼，变了就在同一帧里改
  const settle = useCallback(() => {
    if (!table.current || !bottom.current) return
    const last = !!spot && !!table.current.parentElement?.matches(ENDS)
    setEnds(last)
    setSize(last ? fitting(table.current, bottom.current) : LEAST)
  }, [spot])
  useLayoutEffect(settle)
  // 窗口拖高、表上面的内容变高时，这里自己不会重画
  useLayoutEffect(() => {
    const view = table.current?.closest('[data-slot="scroll-area-viewport"]')
    const body = view?.querySelector('[data-slot="drawer-body"]')
    if (!view || !body) return
    const watch = new ResizeObserver(settle)
    watch.observe(view)
    watch.observe(body)
    return () => watch.disconnect()
  }, [settle])
  const right = (i: number) => (i > 0 ? "" : undefined)
  const fixed = columns.every((c) => c.ch)
  const go = (by: 1 | -1) => setAt({ from: (page + by) * size, turn: turn.n })
  const foot = (
    <div ref={bottom} data-slot="small-foot">
      {!counted && (
        <span>
          {waiting && !known ? (
            <None is="loading" />
          ) : (
            <>
              <Num>{total}</Num> {unit}
            </>
          )}
        </span>
      )}
      {pages > 1 && (
        <div className="ml-auto flex items-center gap-1">
          <IconKey
            icon={ChevronLeftIcon}
            name="上一页"
            data-action-id={`${actionId}.prev`}
            disabled={waiting || page === 0}
            focusableWhenDisabled
            className={OFF}
            onClick={() => go(-1)}
          />
          <span>
            {page + 1} / {pages}
          </span>
          <IconKey
            icon={ChevronRightIcon}
            name="下一页"
            data-action-id={`${actionId}.next`}
            disabled={waiting || page === pages - 1}
            focusableWhenDisabled
            className={OFF}
            onClick={() => go(1)}
          />
        </div>
      )}
    </div>
  )
  return (
    <>
      <Table ref={table} data-fixed={fixed ? "" : undefined}>
        {fixed && (
          <colgroup>
            {columns.map((c, i) => (
              <col
                key={c.id}
                data-edge={i % (columns.length - 1) ? undefined : ""}
                style={{ "--ch": c.ch } as CSSProperties}
              />
            ))}
          </colgroup>
        )}
        <TableHeader>
          <TableRow>
            {columns.map((c, i) => (
              <TableHead
                key={c.id}
                data-right={right(i)}
                aria-sort={ariaSort(sorting, c.id)}
              >
                <ColumnName
                  id={c.id}
                  name={c.name}
                  sortable={!!c.sort}
                  sorting={sorting}
                  onSortingChange={(next) => {
                    setSorting(next)
                    setAt({ from: 0, turn: turn.n })
                  }}
                  actionId={actionId}
                />
              </TableHead>
            ))}
          </TableRow>
        </TableHeader>
        <TableBody data-bones={waiting || undefined} aria-busy={waiting}>
          {waiting &&
            Array.from({ length: known ? Math.min(loading, size) : size }, (_, i) => (
              <TableRow key={`bone:${i}`} aria-hidden>
                {columns.map((c, at) => (
                  <TableCell key={c.id} data-right={right(at)}>
                    <div data-slot="small-cell">
                      <Bone.Text className={at ? "w-9" : "w-14"} />
                    </div>
                  </TableCell>
                ))}
              </TableRow>
            ))}
          {here.map((row) => (
            <TableRow key={rowId(row)} data-user-content>
              {columns.map((c, i) => (
                <TableCell key={c.id} data-right={right(i)}>
                  <div data-slot="small-cell">{c.cell(row)}</div>
                </TableCell>
              ))}
            </TableRow>
          ))}
          {/* 最后一页不满时垫空行：翻页键不跟着表变短往上跑 */}
          {pages > 1 &&
            !waiting &&
            Array.from({ length: size - here.length }, (_, i) => (
              <TableRow
                key={i}
                aria-hidden
                className="pointer-events-none border-transparent"
              >
                {columns.map((c) => (
                  <TableCell key={c.id} />
                ))}
              </TableRow>
            ))}
        </TableBody>
      </Table>
      {spot && ends ? createPortal(foot, spot) : foot}
    </>
  )
}
