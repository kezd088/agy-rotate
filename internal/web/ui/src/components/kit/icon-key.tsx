import {
  useCallback,
  useRef,
  useState,
  type ComponentProps,
  type ReactElement,
} from "react"

import type { LucideIcon } from "@/components/kit/icons"
import { Button } from "@/components/ui/button"
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@/components/ui/tooltip"

/** 挪焦点的键 */
const WALKS = new Set([
  "Tab",
  "ArrowUp",
  "ArrowDown",
  "ArrowLeft",
  "ArrowRight",
  "Home",
  "End",
])
/** 正在处理的那一下挪焦点的键。只管到下一帧画完：焦点最晚在这一帧里挪，再往后的是程序还回来的。
    不按毫秒算，页面忙的时候键和聚焦能隔很久 */
let walking: KeyboardEvent | null = null
/** 刚进这个窗口，还没有东西聚焦过。从地址栏 Tab 进来，页面收不到那一下按键 */
let entering = true
/** 离开窗口时焦点在哪：切回来浏览器会再聚焦它一次，不算走到的 */
let left: Element | null = null
/** 键盘走到的那一次聚焦 */
let reached: Event | null = null
if (typeof window !== "undefined") {
  window.addEventListener(
    "keydown",
    (e) => {
      walking = WALKS.has(e.key) ? e : null
      entering = false
      if (walking)
        requestAnimationFrame(() =>
          setTimeout(() => {
            if (walking === e) walking = null
          })
        )
    },
    true
  )
  window.addEventListener(
    "pointerdown",
    () => {
      walking = null
      entering = false
    },
    true
  )
  window.addEventListener(
    "focusin",
    (e) => {
      reached = walking || (entering && e.target !== left) ? e : null
      entering = false
    },
    true
  )
  window.addEventListener("blur", () => {
    walking = null
    entering = true
    left = document.activeElement
  })
}

/** 官方 Tooltip，只多一条：聚焦带出来的，得是键盘走到的才出。
    程序还回来的焦点也弹的话，下一下 Esc 先被提示吃掉，关不了下面那层 */
export const Tip = ({
  onOpenChange,
  ...props
}: ComponentProps<typeof Tooltip>) => (
  <Tooltip
    {...props}
    onOpenChange={(next, by) => {
      if (next && by.reason === "trigger-focus" && by.event !== reached)
        by.cancel()
      else onOpenChange?.(next, by)
    }}
  />
)

type Side = "top" | "right" | "bottom" | "left"
type Box = { left: number; top: number; right: number; bottom: number }
/** 想放的那边放不下、会盖住东西时，依次再试哪几边 */
const SIDES: Record<Side, Side[]> = {
  top: ["top", "bottom", "right", "left"],
  bottom: ["bottom", "top", "right", "left"],
  right: ["right", "left", "top", "bottom"],
  left: ["left", "right", "top", "bottom"],
}
/** 离触发的那个件多远：上下、左右 */
const TIP_GAP = 4
const TIP_SIDE = 8
/** 离窗口边至少多远 */
const TIP_EDGE = 5
/** 露没露出来一截一截地看，一截最多多宽 */
const SLICE = 40
/** 不比它厚的是分隔条、拖动条，提示可以越过去放 */
const THIN = 12
/** 提示不能盖住的：能点的、能聚焦的；另外指针变成手形的也算。滚动区能聚焦但不是用来点的，不算 */
const CLICKABLE =
  'a[href], button, input:not([type="hidden"]), select, textarea, summary, [role="button"], [role="tab"], [role="link"], [role="menuitem"], [role="option"], [role="checkbox"], [role="radio"], [role="switch"], [role="combobox"], [tabindex]:not([tabindex^="-"], [data-slot="scroll-area-viewport"])'

const overlap = (a: Box, b: Box) =>
  Math.max(0, Math.min(a.right, b.right) - Math.max(a.left, b.left)) *
  Math.max(0, Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top))

const handed = (el: Element | null) =>
  !!el && getComputedStyle(el).cursor === "pointer"

/** 露在外面的那一截：窗口外的、被外层裁掉的不算 */
function seenPart(el: Element): Box {
  const { left, top, right, bottom } = el.getBoundingClientRect()
  const seen = {
    left: Math.max(left, 0),
    top: Math.max(top, 0),
    right: Math.min(right, innerWidth),
    bottom: Math.min(bottom, innerHeight),
  }
  for (let up = el.parentElement; up && up !== document.body; up = up.parentElement) {
    const { overflowX, overflowY } = getComputedStyle(up)
    if (overflowX === "visible" && overflowY === "visible") continue
    const box = up.getBoundingClientRect()
    if (overflowX !== "visible") {
      seen.left = Math.max(seen.left, box.left)
      seen.right = Math.min(seen.right, box.right)
    }
    if (overflowY !== "visible") {
      seen.top = Math.max(seen.top, box.top)
      seen.bottom = Math.min(seen.bottom, box.bottom)
    }
  }
  return seen
}

/** 触发的件旁边一个提示远以内，看得见、点得到的件各露出哪一截。它自己、它的外层和里层不算 */
function clickablesNear(from: Element, at: Box, w: number, h: number) {
  const zone = {
    left: at.left - w - TIP_SIDE,
    right: at.right + w + TIP_SIDE,
    top: at.top - h - TIP_SIDE,
    bottom: at.bottom + h + TIP_SIDE,
  }
  const far = (b: Box) => !overlap(b, zone)
  const out: Box[] = []
  const look = (box: Element) => {
    for (const el of box.children) {
      const style = getComputedStyle(el)
      if (style.display === "none") continue
      const away = far(el.getBoundingClientRect())
      // 整块在远处、里面的东西又漏不出来的，里面不用看：长表里几百行只看旁边那几行
      if (away && (el.localName === "tr" || style.overflowX !== "visible"))
        continue
      look(el)
      if (away || el.matches(":disabled")) continue
      if (el.contains(from) || from.contains(el)) continue
      const hand = style.cursor === "pointer" && !handed(el.parentElement)
      if (!hand && !el.matches(CLICKABLE)) continue
      const seen = seenPart(el)
      const top = Math.max(seen.top, zone.top)
      const bottom = Math.min(seen.bottom, zone.bottom)
      const left = Math.max(seen.left, zone.left)
      const wide = Math.min(seen.right, zone.right) - left
      if (wide <= 0 || bottom <= top) continue
      // 被别的层盖着的那几截点不到，不用让：抽屉底下的表格行只算露在外面的
      const slices = Math.ceil(wide / SLICE)
      for (let i = 0; i < slices; i++) {
        const part = {
          left: left + (wide * i) / slices,
          right: left + (wide * (i + 1)) / slices,
          top,
          bottom,
        }
        const hit = document.elementFromPoint(
          (part.left + part.right) / 2,
          (top + bottom) / 2
        )
        if (hit && el.contains(hit)) out.push(part)
      }
    }
  }
  look(document.body)
  return out
}

/** 放哪不盖住 avoid：每一边先放正中，盖住了就沿着触发的件挪到最近的空位（至少还挨着它短的那边的一半）；
    四边都挪不开，再试越过细条放；还不行取出窗口最少、盖得最少的那边 */
function near(at: Box, w: number, h: number, sides: Side[], avoid: Box[]) {
  const covered = (box: Box) =>
    avoid.reduce((sum, other) => sum + overlap(box, other), 0)
  const isFlat = (side: Side) => side === "top" || side === "bottom"
  const boxAt = (flat: boolean, main: number, cross: number): Box =>
    flat
      ? { left: cross, top: main, right: cross + w, bottom: main + h }
      : { left: main, top: cross, right: main + w, bottom: cross + h }

  function spot(side: Side, main: number) {
    const flat = isFlat(side)
    const [size, lo, hi] = flat ? [w, at.left, at.right] : [h, at.top, at.bottom]
    const out = Math.max(
      0,
      TIP_EDGE - main,
      main + (flat ? h : w) + TIP_EDGE - (flat ? innerHeight : innerWidth)
    )
    const end = (flat ? innerWidth : innerHeight) - TIP_EDGE - size
    const keep = Math.min(size, hi - lo) / 2
    const from = Math.max(TIP_EDGE, lo - size + keep)
    const to = Math.min(end, hi - keep)
    const middle = Math.max(TIP_EDGE, Math.min(end, (lo + hi - size) / 2))
    const free = [
      middle,
      from,
      to,
      ...avoid.flatMap((b) =>
        flat ? [b.left - w, b.right] : [b.top - h, b.bottom]
      ),
    ]
      .filter((c) => c >= from && c <= to && !covered(boxAt(flat, main, c)))
      .sort((a, b) => Math.abs(a - middle) - Math.abs(b - middle))
    const cross = free[0] ?? middle
    const box = boxAt(flat, main, cross)
    const covers = covered(box)
    return { side, main, box, covers, cost: out * 1e6 + covers, offset: cross - lo }
  }

  const beside = sides.map((side) =>
    spot(
      side,
      {
        top: at.top - TIP_GAP - h,
        bottom: at.bottom + TIP_GAP,
        right: at.right + TIP_SIDE,
        left: at.left - TIP_SIDE - w,
      }[side]
    )
  )
  const clear = beside.find((one) => !one.cost)
  if (clear) return clear
  // 这一边挡着的全是细条时，越过最远的那条再放
  const past = beside.flatMap(({ side, main, box }) => {
    const flat = isFlat(side)
    const hits = avoid.filter((b) => overlap(b, box) > 0)
    const thick = (b: Box) => (flat ? b.bottom - b.top : b.right - b.left)
    if (!hits.length || hits.some((b) => thick(b) > THIN)) return []
    const over = {
      top: () => Math.min(main, ...hits.map((b) => b.top - h)),
      bottom: () => Math.max(main, ...hits.map((b) => b.bottom)),
      left: () => Math.min(main, ...hits.map((b) => b.left - w)),
      right: () => Math.max(main, ...hits.map((b) => b.right)),
    }
    return [spot(side, over[side]())]
  })
  const over = past.find((one) => !one.cost)
  if (over) return over
  return [...beside, ...past].reduce((best, one) =>
    one.cost < best.cost ? one : best
  )
}

/** 提示摆在哪：from 挂在触发的件上，at 给提示件。盖不盖得住都让不开时不接指针，底下的照样点得到 */
export function useTipSpot(side: Side = "top") {
  const from = useRef<HTMLButtonElement>(null)
  const [spot, setSpot] = useState({ side, offset: 0, crowded: false })
  const settle = useCallback(
    (tip: HTMLDivElement | null) => {
      if (!tip || !from.current) return
      const at = from.current.getBoundingClientRect()
      const [w, h] = [tip.offsetWidth, tip.offsetHeight]
      // 量的时候提示自己不挡着
      const layer = tip.parentElement!
      const was = layer.style.display
      layer.style.display = "none"
      const avoid = clickablesNear(from.current, at, w, h)
      layer.style.display = was
      const best = near(at, w, h, SIDES[side], avoid)
      setSpot({ side: best.side, offset: best.offset, crowded: best.covers > 0 })
    },
    [side]
  )
  return {
    from,
    at: {
      ref: settle,
      side: spot.side,
      align: "start" as const,
      alignOffset: spot.offset,
      sideOffset: TIP_GAP,
      "data-crowded": spot.crowded || undefined,
    },
  }
}

/** 图标键的名字停多久才出。出了一个，400 毫秒内移到隔壁的立刻换上，是官方件 TooltipProvider 自带的 */
const TIP_WAIT = 300

/** 只放图标的键外面包一层：悬停停一下出名字，读屏也念它。
    键自己有 data-slot 的（侧栏开合、抽屉关闭）要在键上写明，不然会被提示件的盖掉 */
export const IconTip = ({
  name,
  side,
  disabled,
  children,
}: {
  name: string
  side?: Side
  disabled?: boolean
  children: ReactElement
}) => {
  const tip = useRef<{ close: () => void; unmount: () => void }>(null)
  const { from, at } = useTipSpot(side)
  return (
    <Tip disabled={disabled} actionsRef={tip}>
      <TooltipTrigger
        ref={from}
        delay={TIP_WAIT}
        aria-label={disabled ? undefined : name}
        render={children}
        // 置灰的键不把按键传给提示，Esc 会漏下去把底下的抽屉、预览关掉，在这里替它收
        onKeyDownCapture={(e) => {
          if (
            e.key !== "Escape" ||
            !e.currentTarget.matches('[aria-disabled="true"][data-popup-open]')
          )
            return
          e.stopPropagation()
          tip.current?.close()
        }}
      />
      <TooltipContent {...at} data-key-name>
        {name}
      </TooltipContent>
    </Tip>
  )
}

/** 只放图标的键：没框的小键，悬停出名字。data-action-id 是数点击用的编号，写法见 design/控件.md「按钮编号」 */
export const IconKey = ({
  icon: Icon,
  name,
  side,
  ...props
}: {
  icon: LucideIcon
  name: string
  side?: Side
  "data-action-id": string
} & ComponentProps<typeof Button>) => (
  <IconTip name={name} side={side}>
    <Button variant="ghost" size="icon-xs" {...props}>
      <Icon />
    </Button>
  </IconTip>
)
