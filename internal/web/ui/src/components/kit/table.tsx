import {
  cloneElement,
  createContext,
  memo,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type MouseEvent,
  type PointerEvent,
  type ReactElement,
  type ReactNode,
  type Ref,
  type RefObject,
  type TouchEvent,
} from "react"
import { flushSync } from "react-dom"
import { ScrollArea as ScrollAreaPrimitive } from "@base-ui/react/scroll-area"
import {
  columnOrderingFeature,
  columnResizingFeature,
  columnSizingFeature,
  columnVisibilityFeature,
  tableFeatures,
  useTable,
  type ColumnSizingState,
  type Header,
  type ReactTable,
} from "@tanstack/react-table"

import {
  ChevronDownIcon,
  ChevronRightIcon,
  NoResultIcon,
  LoadingIcon,
  type LucideIcon,
} from "@/components/kit/icons"
import { Button } from "@/components/ui/button"
import { Checkbox } from "@/components/ui/checkbox"
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu"
import {
  Empty,
  EmptyContent,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
} from "@/components/ui/empty"
import { ScrollArea, ScrollBar } from "@/components/ui/scroll-area"
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table"
import { BulkBar, type BulkKey } from "@/components/kit/bulkbar"
import {
  ColumnName,
  ariaSort,
  inOrder,
  type Sorting,
} from "@/components/kit/sort-key"
import { holdColumns, stepOf } from "@/components/kit/column-moves"
import { paceOf, useWaiting } from "@/components/kit/stay"
import {
  Failed,
  Figure,
  None,
  Num,
  calm,
  HELD,
  count,
  shown,
} from "@/components/kit/values"
import { IconTip } from "@/components/kit/icon-key"

/** 表尾一个数怎么算的。word 写在数后面，name 是菜单里那一项，code 是编号的最后一段。
    全部的表只有这几种叫法（design/表格.md「合计」） */
const HOWS = {
  合计: { name: "合计", code: "sum" },
  平均: { name: "平均", code: "mean" },
  最大: { name: "最大", code: "max" },
  最小: { name: "最小", code: "min" },
  种: { name: "有几种", code: "kinds" },
  有值: { name: "有值", code: "filled" },
  空着: { name: "空着", code: "empty" },
} as const
type How = keyof typeof HOWS

/** 表尾这一列怎么汇总。hows 是点开能选哪几种，第一种是没选过时的 */
export type Sum<Row> =
  | {
      hows: readonly ("合计" | "平均" | "最大" | "最小")[]
      of: (row: Row) => number | null | undefined
      /** 算出来的数写成什么字，不写是千分位；平均不到 100 的留一位小数 */
      text?: (n: number) => string
    }
  | {
      /** 给名字，一格几个就给几个 */
      hows: readonly ("种" | "有值" | "空着")[]
      of: (row: Row) => string | string[] | null | undefined
      text?: never
    }
  | {
      /** 给这一格的值，只看有没有 */
      hows: readonly ("有值" | "空着")[]
      of: (row: Row) => unknown
      text?: never
    }

const meanText = (n: number) =>
  Math.abs(n) < 100
    ? n.toLocaleString("en-US", {
        minimumFractionDigits: 1,
        maximumFractionDigits: 1,
      })
    : count(Math.round(n))
const isFilled = (value: unknown) =>
  Array.isArray(value)
    ? value.length > 0
    : value !== null && value !== undefined && value !== ""

/** 照这些行算出来写什么。这一列一个值都没有就没有可算的，是 null，写「—」，不写 0；数空着几条的，有行就有数 */
function summed<Row>({ of, text }: Sum<Row>, how: How, rows: Row[]) {
  const values: unknown[] = rows.map(of)
  const filled = values.filter(isFilled)
  if (how === "空着")
    return values.length ? count(values.length - filled.length) : null
  if (!filled.length) return null
  if (how === "有值") return count(filled.length)
  if (how === "种") return count(new Set(filled.flat()).size)
  const nums = filled as number[]
  const all = nums.reduce((a, b) => a + b, 0)
  if (how === "合计") return (text ?? count)(all)
  if (how === "平均") return (text ?? meanText)(all / nums.length)
  return (text ?? count)(
    nums.reduce((a, b) => (how === "最大" ? Math.max(a, b) : Math.min(a, b)))
  )
}

/** 能选的几种里最长的写几个字。平均照最大的那个数留：筛到只剩它时就是它 */
const longest = <Row,>(sum: Sum<Row>, rows: Row[]) =>
  Math.max(
    ...sum.hows.map((how) => {
      if (how !== "平均") return summed(sum, how, rows)?.length ?? 1
      const top = rows.reduce((a, row) => Math.max(a, Number(sum.of(row)) || 0), 0)
      return (sum.text ?? meanText)(top).length
    })
  )

/** 人在每一列选了怎么算，记在这台机器上，和抽屉的宽一样记；null 是不算，没记的照列定义的第一种 */
type Chosen = Record<string, How | null>
const sumsAt = (key: string) => `kit-sums:${key}`
function keptSums(key: string | undefined): Chosen {
  try {
    const kept = key && JSON.parse(localStorage.getItem(sumsAt(key)) ?? "{}")
    return kept && typeof kept === "object" ? kept : {}
  } catch {
    // 存不了、读不懂就照列定义的
    return {}
  }
}
function keepSums(key: string, chosen: Chosen) {
  try {
    if (Object.keys(chosen).length)
      localStorage.setItem(sumsAt(key), JSON.stringify(chosen))
    else localStorage.removeItem(sumsAt(key))
  } catch {
    // 同上
  }
}

/** 表尾的一格：点开换一种算法。选了不算、没有可算的，写「—」，和表体里没有值的格子一样 */
function Total({
  name,
  hows,
  how,
  value,
  room,
  onPick,
  actionId,
}: {
  /** 列名 */
  name: string
  hows: readonly How[]
  /** null 是不算 */
  how: How | null
  value: string | null
  /** 给数和叫法留多宽：--chars 只有列里是数的才有 */
  room: CSSProperties
  onPick: (how: How | null) => void
  actionId: string
}) {
  const what = `${name}的汇总`
  return (
    <DropdownMenu>
      <DropdownMenuTrigger
        data-total
        data-action-id={actionId}
        aria-label={`${what}：${how ? `${HOWS[how].name} ${value ?? "—"}` : "不算"}`}
        render={<Button variant="ghost" size="sm" />}
      >
        <span data-slot="total" style={room}>
          {how === null || value === null ? (
            <None />
          ) : (
            <>
              <Figure>{value}</Figure>
              <span data-slot="total-how">
                <Num>{how}</Num>
              </span>
            </>
          )}
        </span>
        <ChevronDownIcon />
      </DropdownMenuTrigger>
      <DropdownMenuContent side="top" align="start">
        <DropdownMenuRadioGroup
          aria-label={what}
          value={how}
          onValueChange={onPick}
        >
          {hows.map((one) => (
            <DropdownMenuRadioItem
              key={one}
              value={one}
              closeOnClick
              data-action-id={`${actionId}.${HOWS[one].code}`}
            >
              {HOWS[one].name}
            </DropdownMenuRadioItem>
          ))}
          <DropdownMenuSeparator />
          <DropdownMenuRadioItem
            value={null}
            closeOnClick
            data-action-id={`${actionId}.none`}
          >
            不算
          </DropdownMenuRadioItem>
        </DropdownMenuRadioGroup>
      </DropdownMenuContent>
    </DropdownMenu>
  )
}

/** 一列。第一列是这一行的主体：不藏，表再窄时由它让 */
export type Column<Row> = {
  /** 也是排序、拖宽的编号的最后一段，写小写英文 */
  id: string
  name: string
  /** 表头列名前面的图标 */
  icon?: LucideIcon
  /** 这一列要多宽：内容最宽的一格加左右各 12，写小了数据一到列就会被撑开。
      加载、有数据、筛空都照它；表窄到各列加起来放不下时，也靠它算先藏谁 */
  size: number
  /** 值最宽到多少，再长出省略号；不写是 size 减左右各 12。拖过的列照拖的宽度，不受它管 */
  cap?: number
  /** 按什么排；不写就不能排。没有值的不管升降都在最后 */
  sort?: (row: Row) => number | string | null | undefined
  /** 这一格的数写成什么字。写了，一列里的数右边对齐 */
  text?: (row: Row) => string
  /** 表尾这一列怎么汇总，点开能换，照没被筛掉的行算；树表照最底层的行算。第一列不用写，那里是共几条 */
  sum?: Sum<Row>
  /** 树表第一列的标：这一行的图形（组织标、色点、头像），单独给，cell 里只放名字。
      它是文件树连线的节点，指针停到这一行时原地换成展开键 */
  mark?: (row: Row) => ReactNode
  /** hidden 是表窄了藏起来的列 */
  cell: (row: Row, hidden: ReadonlySet<string>) => ReactNode
  /** 加载时的灰块 */
  bone: ReactNode
}

export type { BulkKey }
export type Picked = ReadonlySet<string>
export const NONE_PICKED: Picked = new Set()

/** 有层级的表：每一层都是同一种行、同一套列 */
export type Tree<Row> = {
  childrenOf: (row: Row) => Row[] | undefined
  /** 最多几层，照它留缩进 */
  levels: number
  /** 一上来展开哪些行 */
  opened: string[]
  /** 正在搜或筛：找到的都露出来，不用一层层点开 */
  reveal: boolean
  /** 上级那一行自己没有详情可开：点整行、按回车就是展开收起，不调 onOpen */
  folds?: boolean
}

type Entry<Row> = {
  row: Row
  id: string
  level: number
  /** 从最上一层到它的上级 */
  above: string[]
  /** 它下面最底层的那些行；没有下级时是它自己 */
  leaves: string[]
}

/** 照层级摊成一串，每一层只在同级里排 */
function flatten<Row>(
  rows: Row[],
  rowId: (row: Row) => string,
  columns: Column<Row>[],
  sorting: Sorting,
  childrenOf?: Tree<Row>["childrenOf"],
  above: string[] = []
): Entry<Row>[] {
  return inOrder(rows, columns, sorting).flatMap((row) => {
    const id = rowId(row)
    const below = flatten(
      childrenOf?.(row) ?? [],
      rowId,
      columns,
      sorting,
      childrenOf,
      [...above, id]
    )
    const leaves = below.length
      ? below.flatMap((e) => (e.leaves[0] === e.id ? e.id : []))
      : [id]
    return [{ row, id, level: above.length, above, leaves }, ...below]
  })
}

const sameIds = (a: string[], b: string[]) =>
  a.length === b.length && a.every((id, i) => id === b[i])
/** 页面多半每画一次就现筛一份 rows，摊出来的每一行都是新的；和上一次一样的沿用上一次那份，
    没变的行才不重画（见 Cells）。一行都没变时连整串也是上一次那份 */
function reuse<Row>(before: Entry<Row>[], now: Entry<Row>[]) {
  const was = new Map(before.map((entry) => [entry.id, entry]))
  const kept = now.map((entry) => {
    const old = was.get(entry.id)
    return old &&
      old.row === entry.row &&
      old.level === entry.level &&
      sameIds(old.above, entry.above) &&
      sameIds(old.leaves, entry.leaves)
      ? old
      : entry
  })
  return kept.length === before.length && kept.every((e, i) => e === before[i])
    ? before
    : kept
}

/** 没有行可画时放在表体正中 */
const Instead = ({
  icon: Icon,
  title,
  children,
}: {
  icon: LucideIcon
  title: string
  children?: ReactNode
}) => (
  <Empty>
    <EmptyHeader>
      <EmptyMedia className="text-muted-foreground">
        <Icon />
      </EmptyMedia>
      <EmptyTitle>{title}</EmptyTitle>
    </EmptyHeader>
    {children && <EmptyContent>{children}</EmptyContent>}
  </Empty>
)

/** 列收放时，从表里读时长和曲线（design/动效.md「列的收放」） */
function holdView(view: HTMLElement) {
  const body = view.querySelector<HTMLElement>('[data-slot="table-body"]')
  if (!body || body.dataset.instead !== undefined) return () => {}
  const style = getComputedStyle(body)
  const time = (name: string) => paceOf(style, name)
  const ease = (name: string) => style.getPropertyValue(name).trim()
  return holdColumns(view, {
    rows: () => {
      const { top, bottom } = view.getBoundingClientRect()
      return [
        ...view.querySelectorAll<HTMLElement>(
          'thead > tr, tbody > tr:not([data-out], [data-instead]), tfoot > tr'
        ),
      ].filter((row) => {
        const box = row.getBoundingClientRect()
        return box.bottom > top && box.top < bottom
      })
    },
    keyOf: (cell) => cell.dataset.column ?? cell.dataset.cell,
    fromRight: () => false,
    move: { duration: time("--column-pace"), easing: ease("--column-ease") },
    enter: {
      duration: time("--column-in"),
      delay: time("--column-late"),
      easing: ease("--column-in-ease"),
    },
    leave: { duration: time("--column-out"), easing: ease("--column-out-ease") },
  })
}

/** 元素自己的宽过了哪一档：points 里不超过它的最大那个数，一档都没过是 0；放回来比收掉多宽出一截才算过。
    照元素算、不照窗口算，抽屉把主区推窄时也对 */
function useFloor(points: number[]) {
  const box = useRef<HTMLDivElement>(null)
  const [floor, setFloor] = useState(Infinity)
  const key = points.join()
  useLayoutEffect(() => {
    const el = box.current!
    const steps = key.split(",").map(Number)
    let last = stepOf(steps, el.clientWidth)
    setFloor(last)
    const watch = new ResizeObserver(() => {
      const next = stepOf(steps, el.clientWidth, last)
      if (next === last) return
      last = next
      const land = holdView(el)
      // 当帧就换好，不先画一帧放不下的
      flushSync(() => setFloor(next))
      land()
    })
    watch.observe(el)
    return () => watch.disconnect()
  }, [key])
  return [box, floor] as const
}

/** 排序筛选时行挪动的缓动。展开收起的缓动 --fold-ease 和各样时长在主题的表体上：--row-pace、--row-step、--fold-pace、--cell-pace */
const PACE = "[--land:var(--ease-out)]"
/** 筛选、排序、刷新多出来的行从下面多远、多淡进来，一行比一行晚，最多晚几行 */
const ROW_RISE = 8
const ROW_FAINT = 0.5
const ROW_LATE = 5
/** 留在原位、值变了的格子从下面多远、多淡移进来；筛到一条不剩时空状态也是这样进 */
const CELL_RISE = 5
const CELL_FAINT = 0.45
/** 排序筛选时最多滑多远，只动看得见的上下多一截里的行 */
const ROW_FAR = 96
const ROW_NEAR = 64

/** 一行走到哪了：下移多少、几成亮、从底下裁掉百分之几。中途改主意时三样一起接着走 */
type Pose = { y: number; dim: number; cut: number }
const REST: Pose = { y: 0, dim: 1, cut: 0 }
function poseOf(row: HTMLElement): Pose {
  const { translate, opacity, clipPath } = getComputedStyle(row)
  return {
    y: Number.parseFloat(translate.split(" ")[1]) || 0,
    dim: Number(opacity),
    cut: Number(/([\d.e-]+)%/.exec(clipPath)?.[1] ?? 0),
  }
}
const frameOf = ({ y, dim, cut }: Pose): Keyframe => ({
  translate: `0 ${y}px`,
  opacity: dim,
  clipPath: `inset(0 0 ${cut}% 0)`,
})
/** 留下的行从走到的地方挪到 y，淡过、裁过的一起还原；没淡过、没裁过的只挪 */
const keepTo = (now: Pose, y = 0): Keyframe[] =>
  now.dim < 1 || now.cut
    ? [frameOf(now), frameOf({ ...REST, y })]
    : [{ translate: `0 ${now.y}px` }, { translate: `0 ${y}px` }]
/** 表里正在走的行、格子，一次读齐。getAnimations 会逼浏览器把样式算到最新，
    放进逐行的循环里，前一行刚播、后一行又读，几百行就重算几百次 */
function movesIn(body: HTMLElement) {
  const moves = new Map<Element, Animation[]>()
  for (const move of body.getAnimations({ subtree: true })) {
    if (move.id !== ROW_MOVE && move.id !== CELL_MOVE) continue
    const { target } = move.effect as KeyframeEffect
    if (target) moves.set(target, [...(moves.get(target) ?? []), move])
  }
  return moves
}
const stopMoves = (moves: Map<Element, Animation[]>, el: Element) =>
  moves.get(el)?.forEach((a) => a.cancel())

/** 行换了次序、多了、少了、值变了以后：留下的从原来的位置滑过来，新的一行接一行淡入，变了的格子轻轻移入。
    每行一样高，照第几行算位置，不逐行量；动到一半又变，从当时的位置接着走 */
function useRowMoves(
  box: RefObject<HTMLTableSectionElement | null>,
  order: string,
  loading: boolean,
  /** 这一次是不是展开收起，用完放回 */
  folding: RefObject<boolean>,
  /** 数据换了一份就再看一遍哪些格子变了 */
  data: unknown,
  /** 收起收完、把盖住的行拿走的那一下：剩下的行已经在位，不再滑，用完放回 */
  settled: RefObject<boolean>
) {
  const last = useRef({ order, loading: true })
  /** 上一次每行每格看得见的字，只记看得见的那一截 */
  const seen = useRef(new Map<string, string[]>())
  useLayoutEffect(() => {
    const before = last.current
    last.current = { order, loading }
    const fold = folding.current
    folding.current = false
    const settle = settled.current
    settled.current = false
    const body = box.current!
    const style = getComputedStyle(body)
    const time = (name: string) => paceOf(style, name)
    const land = style.getPropertyValue("--land")
    const still = calm()
    if (loading || !order) {
      // 筛到一条不剩：空状态轻轻移入；灰块、出错、第一次就是空的不动
      const empty = body.querySelector("tr[data-instead] > td > *")
      if (empty && !loading && !before.loading && before.order && !still)
        empty.animate(
          [
            { opacity: 0, translate: `0 ${CELL_RISE}px` },
            { opacity: 1, translate: "0 0" },
          ],
          { duration: time("--cell-pace"), easing: land }
        )
      seen.current = new Map()
      return
    }
    const rows = body.querySelectorAll<HTMLElement>(
      ':scope > [data-slot="table-row"]'
    )
    const height = rows[0]?.offsetHeight
    if (!height) return
    // 第一次取到、出错重取回来：和灰块原地换，不动，只记下每格的字
    const quiet = before.loading
    const moved = !quiet && !settle && before.order !== order
    const was = new Map(
      before.order ? before.order.split("\n").map((id, i) => [id, i]) : []
    )
    const slide = {
      duration: time(fold ? "--fold-pace" : "--row-pace"),
      easing: fold ? style.getPropertyValue("--fold-ease") : land,
      id: ROW_MOVE,
    }
    const view = body.closest('[data-slot="scroll-area-viewport"]')!
    const top = view.scrollTop - ROW_NEAR
    const end = view.scrollTop + view.clientHeight + ROW_NEAR
    const texts = new Map<string, string[]>()
    let late = 0
    // 要读的在动第一行之前读完，下面的循环里只写不读
    const step = time("--row-step")
    const cellPace = time("--cell-pace")
    const moves = movesIn(body)
    const poses = new Map<Element, Pose>()
    if (moved)
      for (const el of moves.keys())
        if (el.parentElement === body) poses.set(el, poseOf(el as HTMLElement))

    order.split("\n").forEach((id, i) => {
      const row = rows[i]
      const y = i * height
      const near = y <= end && y + height >= top
      if (near) texts.set(id, Array.from(row.children, shown))
      if (quiet) return
      const old = was.get(id)
      if (moved) {
        const now = poses.get(row) ?? REST
        stopMoves(moves, row)
        if (!near) return
        if (old === undefined) {
          // 展开露出来的下级在原处淡入，和下面的行一起停；筛选排序多出来的从下面、半透明起，一行比一行晚
          const from = fold
            ? { opacity: 0, translate: "0 0" }
            : { opacity: ROW_FAINT, translate: `0 ${still ? 0 : ROW_RISE}px` }
          row.animate([from, { opacity: 1, translate: "0 0" }], {
            duration: slide.duration,
            delay:
              fold || still ? 0 : Math.min(late++, ROW_LATE) * step,
            easing: slide.easing,
            fill: "backwards",
            id: ROW_MOVE,
          })
          return
        }
        const far = fold ? view.clientHeight : ROW_FAR
        const shift = Math.max(-far, Math.min(far, (old - i) * height + now.y))
        if (!still && (Math.abs(shift) > 0.5 || now.dim < 1 || now.cut))
          row.animate(keepTo({ ...now, y: shift }), slide)
      }
      // 留下的行里值变了的格子：从下面轻轻移入。数字自己逐位换，不再整格动
      const texted = near && !fold && !still && seen.current.get(id)
      if (!texted || (moved && old === undefined)) return
      const fresh = texts.get(id)!
      Array.from(row.children).forEach((cell, at) => {
        if (texted[at] === undefined || texted[at] === fresh[at]) return
        if (cell.querySelector("[data-swap], [data-held]")) return
        stopMoves(moves, cell)
        cell.animate(
          [
            { opacity: CELL_FAINT, translate: `0 ${CELL_RISE}px` },
            { opacity: 1, translate: "0 0" },
          ],
          { duration: cellPace, easing: land, id: CELL_MOVE }
        )
      })
    })
    seen.current = texts
  }, [box, order, loading, folding, data, settled])
}
const CELL_MOVE = "cell-move"

/** 手风琴收起：要收走的行先留在原处淡到 0，下面的行同时滑上来一行一行盖住它们，盖完才拿走；下面没有行时，照同一个进度从下往上收。
    和展开正好反着：展开是下面的行滑下去、把下级露出来。展开到一半又收、收到一半又展开，都从当时的位置接着走 */
function useRowLeaves(
  box: RefObject<HTMLTableSectionElement | null>,
  order: string,
  leaving: ReadonlySet<string>,
  settled: RefObject<boolean>,
  done: () => void
) {
  const finish = useRef(done)
  finish.current = done
  useLayoutEffect(() => {
    // 上一次收完的记号到这里已经用过；表里一行都没有时没人用它，也在这里放回
    settled.current = false
    if (!leaving.size) return
    const body = box.current!
    const rows = body.querySelectorAll<HTMLElement>(
      ':scope > [data-slot="table-row"]'
    )
    const height = rows[0]?.offsetHeight
    const style = getComputedStyle(body)
    const full = paceOf(style, "--fold-pace")
    const easing = style.getPropertyValue("--fold-ease")
    const view = body.closest('[data-slot="scroll-area-viewport"]')!
    const end = view.scrollTop + view.clientHeight + ROW_NEAR
    const ids = order.split("\n")
    /** 每行走到哪先一次读齐，再停掉原来的、一起播 */
    const plan: { row: HTMLElement; now: Pose; goes: boolean; frames: Keyframe[] }[] = []
    /** 一段连着要收走的行：从第几行起、一共几行、上面已经收走几行 */
    let run = { from: 0, size: 0, above: 0 }
    let gone = 0
    ids.forEach((id, i) => {
      const row = rows[i]
      if (!row || !height) return
      const goes = leaving.has(id)
      if (goes) {
        if (!run.size || run.from + run.size !== i) {
          let size = 1
          while (leaving.has(ids[i + size])) size++
          run = { from: i, size, above: gone }
        }
        gone++
      }
      if (!gone || i * height > end + gone * height) return
      const now = poseOf(row)
      if (!goes) {
        plan.push({ row, now, goes, frames: keepTo(now, -gone * height) })
        return
      }
      // 跟着自己的上级一起挪；在这一段里从下往上数第几个，就在进度的哪一截被盖住
      const to = -run.above * height
      const under = run.from + run.size - 1 - i
      const at = (offset: number, cut: number) => ({
        ...frameOf({ y: now.y + (to - now.y) * offset, dim: now.dim * (1 - offset), cut }),
        offset,
      })
      plan.push({
        row,
        now,
        goes,
        frames: [
          at(0, now.cut),
          at(under / run.size, now.cut),
          at((under + 1) / run.size, 100),
          at(1, 100),
        ],
      })
    })
    // 半路上反过来的，时长照剩下的路算，和箭头的过渡（浏览器也这样算）一起停
    const left = plan.filter((one) => one.goes).map((one) => one.now.dim)
    const duration = full * (left.length ? Math.max(...left) : 1)
    const going = movesIn(body)
    const moves = plan.map(({ row, goes, frames }) => {
      stopMoves(going, row)
      return { row, goes, move: row.animate(frames, { duration, easing, fill: "forwards" }) }
    })
    const timer = window.setTimeout(() => finish.current(), duration)
    return () => {
      window.clearTimeout(timer)
      // 收到一半又变：先把每行走到哪读齐，再从那里走回去，还要接着收的由下一轮接走；收完了的不用
      const back = settled.current
        ? []
        : moves.map(({ row, goes }) => ({ row, goes, now: poseOf(row) }))
      moves.forEach(({ move }) => move.cancel())
      const faded = back.filter((one) => one.goes).map((one) => 1 - one.now.dim)
      const home = full * (faded.length ? Math.max(...faded) : 1)
      for (const { row, now } of back)
        row.animate(keepTo(now), { duration: home, easing, id: ROW_MOVE })
    }
  }, [box, order, leaving, settled])
}
const ROW_MOVE = "row-move"

const features = tableFeatures({
  columnOrderingFeature,
  columnSizingFeature,
  columnResizingFeature,
  columnVisibilityFeature,
})

type Model = Pick<
  ReactTable<typeof features, object>,
  "getHeaderGroups" | "setColumnOrder" | "setColumnSizing"
>

/** 表里的菜单开着时在表上记一笔，滚动条照它收起来（主题里 data-menu）。不写成 :has：表外层有一条 :has 带后代，
    点一下菜单整张表的样式都要重算（AGENTS.md、registry/build.mjs 开头） */
function useMenuMark(box: RefObject<HTMLElement | null>) {
  useEffect(() => {
    const el = box.current!
    // 每次现查，不记账：装上时已经开着的、开着插进来的、连行一起被拿走的都算得对
    const mark = () =>
      el.toggleAttribute(
        "data-menu",
        !!el.querySelector('[aria-haspopup="menu"][aria-expanded="true"]')
      )
    mark()
    const watch = new MutationObserver(mark)
    watch.observe(el, {
      subtree: true,
      childList: true,
      attributeFilter: ["aria-expanded"],
    })
    return () => watch.disconnect()
  }, [box])
}

/** 行首这一列定宽、不能挪；里面是自己的键，点它也不开抽屉 */
const PICK = { id: "pick", size: 40 }
/** 格子左右的内边 */
const PADS = 24
/** 拖列宽的两头：最窄到 56；最宽是默认宽的两倍半，短列至少让到 160 */
const MIN = 56
const widest = (size: number) => Math.max(Math.round(size * 2.5), 160)
/** 能藏的都藏了还不够宽时，第一列最窄让到多少 */
const FIRST_FLOOR = 144
/** 横着滚的表：钉住的几列右边至少还露多宽，不够就把第一列收窄，抽屉也不再推主区。和 design/表格.md 的 table-scroll-least 是同一个数 */
const SCROLL_LEAST = 320
/** 第一列：树表每深一层缩进多少、放标的那一格连它后面的缝（主题里 tree-indent、tree-node 加 8 是同一个数）；「更多」连它前面的缝 */
const INDENT = 24
const NODE = 28
const MORE = 32
const SKELETON_ROWS = 40

const capOf = (column: { size: number; cap?: number }) =>
  column.cap ?? column.size - PADS

/** 横着滚时钉住最左两列：行首和它右边那一列，换位以后钉的是换过来的那一列 */
const pinAt = (pinned: boolean, at: number) =>
  pinned && at < 2
    ? {
        "data-pin": at,
        style: { "--pin": `${at * PICK.size}px` } as CSSProperties,
      }
    : undefined

/** 按住移过这么远才算拖，不然是点 */
const DRAG_FROM = 4

type Drag = {
  id: string
  /** 名字跟着指针挪了多远 */
  shift: number
  target: { id: string; after: boolean } | null
}

/** 表头一行：拖着换位、拖列宽。换位不用浏览器自带的拖放，那种拖着时光标改不了 */
function HeadRow({
  table,
  sorting,
  rest,
  pinned,
  actionId,
  children,
}: {
  table: Model
  actionId: string
  /** 最左两列钉住 */
  pinned: boolean
  sorting: Sorting
  /** 每一列都拖过，右边空着一条轨：垫一格，表头的底线画到头，最后一列的线也露出来 */
  rest: boolean
  /** 这一列的表头里放什么 */
  children: (id: string) => ReactNode
}) {
  const [drag, setDrag] = useState<Drag | null>(null)
  /** 按下时在哪一列、哪个位置 */
  const from = useRef<{ id: string; x: number } | null>(null)
  /** 刚拖完：松手那一下不算点排序 */
  const dragged = useRef(false)
  const dragging = !!drag

  function stop() {
    from.current = null
    setDrag(null)
  }

  // 拖着时按 Esc 放弃
  useEffect(() => {
    if (!dragging) return
    const quit = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return
      e.stopPropagation()
      stop()
    }
    window.addEventListener("keydown", quit, true)
    return () => window.removeEventListener("keydown", quit, true)
  }, [dragging])

  function press(e: PointerEvent<HTMLElement>, id: string) {
    dragged.current = false
    const onHandle = (e.target as Element).closest('[data-slot="resize-handle"]')
    if (id === PICK.id || onHandle || e.button || e.pointerType === "touch")
      return
    from.current = { id, x: e.clientX }
  }

  function move(e: PointerEvent<HTMLElement>) {
    if (!from.current) return
    const { id, x } = from.current
    if (!drag && Math.abs(e.clientX - x) < DRAG_FROM) return
    const cell = e.currentTarget
    if (!drag) {
      cell.setPointerCapture(e.pointerId)
      dragged.current = true
    }
    const cells = [...cell.parentElement!.children] as HTMLElement[]
    const boxes = cells.map((el) => el.getBoundingClientRect())
    const at = boxes[cells.indexOf(cell)]
    const over = boxes.findIndex(
      (box) => e.clientX >= box.left && e.clientX < box.right
    )
    const target = cells[over]?.dataset.column
    const middle = over < 0 ? 0 : boxes[over].left + boxes[over].width / 2
    setDrag({
      id,
      shift: Math.max(
        boxes[0].right - at.left,
        Math.min(boxes.at(-1)!.right - at.right, e.clientX - x)
      ),
      target:
        target && target !== id && target !== PICK.id
          ? { id: target, after: e.clientX > middle }
          : null,
    })
  }

  function land() {
    const target = drag?.target
    if (drag && target)
      table.setColumnOrder((order) => {
        const next = order.filter((id) => id !== drag.id)
        next.splice(next.indexOf(target.id) + +target.after, 0, drag.id)
        return next
      })
    stop()
  }

  function resize(
    e: MouseEvent<HTMLElement> | TouchEvent<HTMLElement>,
    header: Header<typeof features, object>
  ) {
    // 按住拖条时不选中文字
    if (e.type === "mousedown") e.preventDefault()
    // 没拖过的列宽是内容加余宽，没有记下的数，从看到的宽度起拖
    const width = e.currentTarget.parentElement!.offsetWidth
    table.setColumnSizing((old) => ({ ...old, [header.column.id]: width }))
    header.getResizeHandler()(e)
  }

  return table.getHeaderGroups().map((group) => (
    <TableRow key={group.id} role="row">
      {group.headers.map((header, at) => {
        const { column } = header
        const mine = drag?.id === column.id
        return (
          <TableHead
            key={header.id}
            role="columnheader"
            aria-sort={ariaSort(sorting, column.id)}
            data-column={column.id}
            data-action-id={
              column.id === PICK.id
                ? undefined
                : `${actionId}.move.${column.id}`
            }
            data-moving={mine || undefined}
            data-check={column.id === PICK.id || undefined}
            {...pinAt(pinned, at)}
            className={
              column.id === PICK.id
                ? undefined
                : "cursor-pointer data-moving:cursor-grabbing"
            }
            onPointerDown={(e) => press(e, column.id)}
            onPointerMove={move}
            onPointerUp={land}
            onPointerCancel={stop}
            onClickCapture={(e) => {
              if (dragged.current) e.stopPropagation()
              dragged.current = false
            }}
          >
            <div
              className="min-w-0"
              style={mine ? { translate: `${drag.shift}px` } : undefined}
            >
              {children(column.id)}
            </div>
            {column.getCanResize() && (
              <span
                data-slot="resize-handle"
                data-action-id={`${actionId}.resize.${column.id}`}
                data-resizing={column.getIsResizing() || undefined}
                data-last={(!rest && at === group.headers.length - 1) || undefined}
                onMouseDown={(e) => resize(e, header)}
                onTouchStart={(e) => resize(e, header)}
                // 双击这条线：这一列回到没拖过的宽
                onDoubleClick={() =>
                  table.setColumnSizing(({ [column.id]: _, ...rest }) => rest)
                }
              />
            )}
            {drag?.target?.id === column.id && (
              <span
                data-slot="drop-mark"
                data-after={drag.target.after || undefined}
                className="w-px!"
              />
            )}
          </TableHead>
        )
      })}
      {rest && (
        <th data-slot="table-head-rest" role="presentation" aria-hidden />
      )}
    </TableRow>
  ))
}

/** 文件树的线，每一行画自己那一截：上面几层还没画完的同级，竖线穿过去；自己这一层的干线从上级的标正下方下来，
    是同级里最后一个就到拐弯为止。拐进标的圆角枝、标底下那一段画在标上（见 FirstCell），标多大线都贴着它 */
function railsOf(lines: { id: string; level: number }[]) {
  const rails = new Map<string, string>()
  /** later[层]：往下、同一个上级里，这一层还有没有行 */
  const later: boolean[] = []
  for (let i = lines.length - 1; i >= 0; i--) {
    const { id, level } = lines[i]
    if (level > 0) {
      const through = Array.from({ length: level - 1 }, (_, p) =>
        later[p + 1] ? "1" : "0"
      ).join("")
      rails.set(id, `${through}|${later[level] ? "more" : "last"}`)
    }
    later.length = level + 1
    later[level] = true
  }
  return rails
}

/** 第几层的标正中在哪 */
const railAt = (level: number) =>
  ({
    left: `calc(${level} * var(--tree-step) + var(--tree-node) / 2)`,
  }) as CSSProperties

const TreeRails = ({ level, rails }: { level: number; rails: string }) => {
  const [through, own] = rails.split("|")
  return (
    <>
      {Array.from(through, (on, p) =>
        on === "1" ? (
          <i key={p} data-slot="tree-line" data-rail="more" style={railAt(p)} />
        ) : null
      )}
      <i data-slot="tree-line" data-rail={own} style={railAt(level - 1)} />
    </>
  )
}

/** 第一列：树表先是缩进和这一行的标，然后是值；「更多」靠右常显，平表树表同一个位置。
    标是连线的节点，也是展开键的位置：指针停到这一行或 Tab 到时，标原地换成箭头 */
const FirstCell = ({
  column,
  level,
  node,
  rails,
  more,
  children,
}: {
  column: string
  level: number
  /** 平表不给 */
  node?: {
    /** 列没写 mark 时是 undefined：没有标可换，箭头一直露着 */
    mark: ReactNode
    /** 没有下级的不给 */
    toggle?: ReactNode
    /** 展开着：标底下接一段竖线，连到下级 */
    open: boolean
  }
  /** 文件树的线，见 railsOf；最上一层和平表不给 */
  rails?: string
  more?: ReactNode
  children: ReactNode
}) => (
  <div data-slot="first-cell">
    <div
      data-slot="first-lead"
      data-opens={node ? undefined : ""}
      style={
        {
          "--level": level,
          "--cap": `var(--cap-${column})`,
        } as CSSProperties
      }
    >
      {rails && <TreeRails level={level} rails={rails} />}
      {node && (
        <span
          data-slot="tree-node"
          data-parent={node.toggle ? "" : undefined}
          data-bare={node.mark === undefined ? "" : undefined}
        >
          <span data-slot="tree-mark">
            {rails && <i data-slot="tree-line" data-twig="" />}
            {node.open && <i data-slot="tree-line" data-stem="" />}
            <span data-slot="tree-glyph">{node.mark}</span>
          </span>
          {node.toggle && (
            <span data-slot="tree-toggle" {...HELD}>
              {node.toggle}
            </span>
          )}
        </span>
      )}
      {children}
    </div>
    {more && <span {...HELD}>{more}</span>}
  </div>
)

/** 画一行的格子要用的，整张表共一份 */
type Drawing<Row> = {
  byId: ReadonlyMap<string, Column<Row>>
  hidden: ReadonlySet<string>
  /** 一列里最长的数几个字 */
  chars: ReadonlyMap<string, number | undefined>
  /** 第一列要不要包一层放缩进和「更多」；不要是 null */
  framed: string | null
  tree: boolean
  /** 行首平时写行号 */
  numbered: boolean
  /** 行首有没有勾选框 */
  pickable: boolean
  /** 最左两列钉住 */
  pinned: boolean
  labelOf: (row: Row) => string
  /** 每行有没有「更多」；画什么从 Menus 取 */
  menued: boolean
  actionId: string
}
type Acts = {
  toggle: (id: string) => void
  pick: (ids: string[], on: boolean) => void
}

/** 每行的「更多」单独传：页面多半每画一次就给一个新函数，放进 Drawing 会让几百行跟着整行重画。
    单独传只重画那颗键，当场换上：晚一拍的话，点到的是上一次的动作 */
const Menus = createContext<((row: never) => ReactNode) | undefined>(undefined)
const RowMenu = ({ row }: { row: object }) =>
  useContext(Menus)?.(row as never)

/** 一行的格子。记住画好的：展开、勾选时没变的行不重画。
    ghost 是筛掉的、没展开的：看不见，只撑着列宽，键不用画 */
const Cells = memo(function Cells<Row>({
  entry,
  order,
  open,
  on,
  drawing,
  acts,
  ghost,
  rails,
}: {
  entry: Entry<Row>
  /** 从左到右是哪几列，逗号连着 */
  order: string
  open: boolean
  /** 文件树的线，见 railsOf */
  rails?: string
  /** 它下面最底层的行勾了几个 */
  on: number
  drawing: Drawing<Row>
  acts: RefObject<Acts>
  ghost?: boolean
}) {
  const { byId, hidden, chars, framed, tree, labelOf, menued, actionId } = drawing
  const { numbered, pickable, pinned } = drawing
  const { row, id: rowId, leaves } = entry
  const parent = leaves[0] !== rowId

  function value(id: string) {
    if (id === PICK.id)
      return (
        !ghost && (
          <>
            {numbered && (
              <span data-slot="row-number" data-digit="" data-only={!pickable || undefined} aria-hidden />
            )}
            {pickable && <Checkbox
              aria-label={`选 ${labelOf(row)}`}
              data-tick=""
              data-action-id={`${actionId}.select`}
              className="align-middle"
              checked={on === leaves.length}
              indeterminate={on > 0 && on < leaves.length}
              onCheckedChange={(next) => acts.current.pick(leaves, next)}
            />}
          </>
        )
      )
    const cell = (
      <div
        className="min-w-0"
        style={
          {
            maxWidth: id === framed ? undefined : `var(--cap-${id})`,
            "--chars": chars.get(id),
          } as CSSProperties
        }
      >
        {byId.get(id)!.cell(row, hidden)}
      </div>
    )
    if (id !== framed) return cell
    const does = open ? "收起" : "展开"
    const mark = byId.get(id)!.mark
    return (
      <FirstCell
        column={id}
        level={entry.level}
        rails={rails}
        node={
          tree
            ? {
                mark: mark && !ghost ? mark(row) : mark && null,
                open: parent && open && !ghost,
                toggle: parent && !ghost && (
                  <IconTip name={does}>
                    <Button
                      variant="ghost"
                      size="icon-xs"
                      data-open={open || undefined}
                      data-action-id={`${actionId}.toggle`}
                      aria-label={`${does} ${labelOf(row)}`}
                      onClick={() => acts.current.toggle(rowId)}
                    >
                      <ChevronRightIcon />
                    </Button>
                  </IconTip>
                ),
              }
            : undefined
        }
        more={
          menued &&
          (ghost ? (
            <span className="block size-6" />
          ) : (
            <IconTip name="操作">
              <span>
                <RowMenu row={row as object} />
              </span>
            </IconTip>
          ))
        }
      >
        {cell}
      </FirstCell>
    )
  }

  return order.split(",").map((id, at) =>
    ghost ? (
      <td key={id}>{value(id)}</td>
    ) : (
      <TableCell
        key={id}
        role="cell"
        data-cell={id}
        data-check={id === PICK.id || undefined}
        {...pinAt(pinned, at)}
        {...(id === PICK.id ? HELD : undefined)}
      >
        {value(id)}
      </TableCell>
    )
  )
}) as <Row>(props: {
  entry: Entry<Row>
  order: string
  open: boolean
  on: number
  drawing: Drawing<Row>
  acts: RefObject<Acts>
  ghost?: boolean
  rails?: string
}) => ReactNode

/** 一页一张的表。页面给列定义和数据，别的都在这里 */
export function DataTable<Row extends object>({
  ref,
  columns,
  yields,
  takes,
  all,
  rows,
  rowId,
  labelOf,
  unit,
  state,
  onRetry,
  none,
  onClearFilter,
  sorting,
  onSortingChange,
  picked = NONE_PICKED,
  onPickedChange,
  bulk,
  openId,
  markedId,
  onOpen,
  menu,
  tree,
  totals,
  sumsKey,
  numbered = false,
  actionId = "table",
}: {
  ref?: Ref<HTMLTableElement>
  /** 引用不变时表不重算 */
  columns: Column<Row>[]
  /** 表变窄时先藏谁，写在模块里，别每次新建。不写就一列不藏：放不下时横着滚，行首和最左一列钉住 */
  yields?: string[]
  /** 这一列藏起来时，它的宽归第一列（第一列会把它的值写回来） */
  takes?: string
  /** 全部的行，列宽照它们量，筛选时列不跳。树表只给最上一层 */
  all: Row[]
  /** 没被筛掉的行。树表里数是照筛完的下级重新加的，id 不变。
      改了哪一行就给哪一行一个新对象：对象没换的当它没变，不重画 */
  rows: Row[]
  rowId: (row: Row) => string
  /** 读屏念这一行叫什么 */
  labelOf: (row: Row) => string
  /** 行首平时写行号，指针停到、键盘走到、勾了任一行时换成框。只给平表 */
  numbered?: boolean
  /** 表尾写几行：给量词；每一列的数在列定义的 sum 里写。sum 算不了的（画条的、只取到一部分的）给合计，id 是哪一列，数落在那一列下面，那一列藏起来时跟着藏；两样都给时，几行写在第一列下面。
      how 是这个数怎么算的，写在数后面，如「合计」。
      整张表在取、没取到时不看 value；表取到了、这一项没取到才写 undefined。
      text 是照 all 算的合计写成什么字：列照它留宽，合计不伸出列外，筛选时也不跳 */
  unit?: string
  totals?: { id: string; value: ReactNode; text?: string; how?: string }[]
  /** 表尾每一列选了怎么算，在这台机器上记在哪个名字下，一张表一个；不写就不记，刷新回到列定义的第一种 */
  sumsKey?: string
  /** 一行都没有时，loading 画灰块、error 在表中间报；已经有行的（接着取、再取），行都留着，表尾右边转圈或报 */
  state: "loading" | "error" | "ready"
  onRetry: () => void
  /** 一行都没有时 */
  none: {
    icon: LucideIcon
    title: string
    /** 新建的键，照顶栏那个给就行：这里一律画成带框的，一块只留顶栏一个主按钮 */
    action?: ReactElement<{ variant?: string }>
  }
  onClearFilter: () => void
  sorting: Sorting
  onSortingChange: (next: Sorting) => void
  picked?: Picked
  onPickedChange?: (next: Picked) => void
  /** 勾中的行能做什么；不给就没有勾选框，行首只写行号（agy-rotate 本地加的，KIT 原件是必填）。筛掉的勾还留着，但不算在内。树表勾上级就是勾它下面全部，给的是最底层的行 */
  bulk?: (chosen: Row[]) => BulkKey[]
  /** 抽屉里开着的那一行 */
  openId: string | null
  /** 刚新建、还没打开的那一行：和开着的那一行同一个样子，不勾上 */
  markedId?: string | null
  /** 点一行：开这一行的抽屉；点的是开着的那一行时给 null，收起 */
  onOpen: (row: Row | null) => void
  /** 每行的「更多」，放在第一列的右边，一直看得见 */
  menu?: (row: Row) => ReactNode
  tree?: Tree<Row>
  /** 表里的键的编号的第一段；一页有两张表时各写各的 */
  actionId?: string
}) {
  const byId = useMemo(() => new Map(columns.map((c) => [c.id, c])), [columns])
  const lead = tree ? (tree.levels - 1) * INDENT + NODE : 0
  const first = {
    id: columns[0].id,
    size: columns[0].size + lead + (menu ? MORE : 0),
    cap: capOf(columns[0]) + lead,
    least: FIRST_FLOOR + lead + (menu ? MORE : 0),
  }
  /** 第一列要不要包一层：树表要缩进和展开键，有「更多」的要把它放在右边 */
  const framed = !!(tree || menu)
  const ends = PICK.size
  const pickable = !!bulk
  /** 每一列都在、都不挤要多宽 */
  const full = columns
    .slice(1)
    .reduce((sum, c) => sum + c.size, ends + first.size)
  const sizeOf = (id: string) => byId.get(id)?.size ?? 0
  /** 比它窄就藏掉 yields 里同一位的列 */
  const needs = (yields ?? []).map((_, i) =>
    yields!.slice(0, i).reduce((need, id) => need - sizeOf(id), full)
  )
  const scrolls = !yields
  const [box, floor] = useFloor(needs)
  useMenuMark(box)
  const gone = (yields ?? []).filter((_, i) => floor < needs[i]).join()
  const hidden = useMemo(() => new Set(gone ? gone.split(",") : []), [gone])
  const columnVisibility = useMemo(
    () => Object.fromEntries([...hidden].map((id) => [id, false])),
    [hidden]
  )

  const defs = useMemo(
    () => [
      { id: PICK.id, size: PICK.size, enableResizing: false },
      ...columns.map((c) => ({
        id: c.id,
        size: c.id === first.id ? first.size : c.size,
        // 第一列装着缩进、标和「更多」，最窄留得下它们和几个字
        minSize:
          c.id === first.id
            ? Math.min(first.size, first.least)
            : Math.min(MIN, c.size),
        maxSize: widest(c.size) + (c.id === first.id ? first.size - c.size : 0),
      })),
    ],
    [columns, first.id, first.size, first.least]
  )
  const table = useTable(
    {
      features,
      columns: defs,
      data: NO_ROWS,
      initialState: { columnOrder: defs.map((c) => c.id) },
      state: { columnVisibility },
      columnResizeMode: "onChange",
    },
    (state) => ({ order: state.columnOrder })
  )
  const leaves = table.getVisibleLeafColumns()

  const childrenOf = tree?.childrenOf
  const kept = useRef<Entry<Row>[]>([])
  const found = useMemo(
    () =>
      (kept.current = reuse(
        kept.current,
        flatten(rows, rowId, columns, sorting, childrenOf)
      )),
    [rows, rowId, columns, sorting, childrenOf]
  )
  const every = useMemo(
    () => flatten(all, rowId, columns, null, childrenOf),
    [all, rowId, columns, childrenOf]
  )
  /** 平时记展开了谁；搜和筛的时候默认全展开，另记收起了谁 */
  const [opened, setOpened] = useState(() => new Set(tree?.opened))
  const [closed, setClosed] = useState<ReadonlySet<string>>(new Set())
  const reveal = !!tree?.reveal
  if (!reveal && closed.size) setClosed(new Set())
  const isOpen = (id: string) => (reveal ? !closed.has(id) : opened.has(id))

  const rowsBox = useRef<HTMLTableSectionElement>(null)
  const folding = useRef(false)
  /** 正在收起的行：先留在原处，等下面的行滑上来盖住再拿走 */
  const [leaving, setLeaving] = useState<ReadonlySet<string>>(new Set())
  const settled = useRef(false)

  function toggle(id: string) {
    if (isOpen(id) && !calm()) {
      const under = lines.filter((e) => e.above.includes(id)).map((e) => e.id)
      setLeaving((old) => new Set([...old, ...under]))
    } else {
      folding.current = true
      // 只叫停这一组里又要露出来的，别的组接着收
      const back = lines.filter(
        (e) => e.above.includes(id) && e.above.every((a) => a === id || isOpen(a))
      )
      if (leaving.size)
        setLeaving((old) => {
          const next = new Set(old)
          back.forEach((e) => next.delete(e.id))
          return next
        })
    }
    const flip = (old: ReadonlySet<string>) => {
      const next = new Set(old)
      if (!next.delete(id)) next.add(id)
      return next
    }
    if (reveal) setClosed(flip)
    else setOpened(flip)
  }

  /** 点一行、在行上按回车。再点开着的那一行，抽屉收起 */
  function press({ id, row, leaves }: Entry<Row>) {
    if (tree?.folds && leaves[0] !== id) toggle(id)
    else onOpen(id === openId ? null : row)
  }

  const lines = found.filter(
    (e) => e.above.every(isOpen) || leaving.has(e.id)
  )
  const drawn = new Set(lines.map((e) => e.id))
  const rails = tree ? railsOf(lines) : new Map<string, string>()
  const bottom = found.filter((e) => e.leaves[0] === e.id)
  const chosen = bottom.filter((e) => picked.has(e.id))
  const [chosenHow, setChosenHow] = useState(() => keptSums(sumsKey))
  function pickHow(id: string, how: How | null, usual: How) {
    const { [id]: _, ...rest } = chosenHow
    const next = how === usual ? rest : { ...rest, [id]: how }
    setChosenHow(next)
    if (sumsKey) keepSums(sumsKey, next)
  }
  /** 列定义里写了 sum 的，表尾写什么：value 照没被筛掉的行算；room 是能选的几种里最长的几个字，照全部的行算，列宽照它留 */
  const own = useMemo(() => {
    const ends = (list: Entry<Row>[]) =>
      list.flatMap((e) => (e.leaves[0] === e.id ? e.row : []))
    const [now, full] = [ends(found), ends(every)]
    return new Map(
      columns.flatMap(({ id, sum }) =>
        sum ? [[id, { sum, now, room: longest(sum, full) }]] : []
      )
    )
  }, [columns, found, every])
  const footed = !!totals || own.size > 0
  /** 不筛时每一列的合计几个字，次序照 columns */
  const wide = columns
    .map(
      ({ id }) =>
        totals?.find((t) => t.id === id)?.text?.length ?? own.get(id)?.room ?? 1
    )
    .join()
  /** 一列里最长的数几个字，合计也算 */
  const chars = useMemo(() => {
    const least = wide.split(",").map(Number)
    return new Map(
      columns.map(({ id, text }, i) => [
        id,
        text && Math.max(least[i], ...every.map((e) => text(e.row).length)),
      ])
    )
  }, [columns, every, wide])

  /** 眼前已经有行：再取、接着取没成都留着它们，只在表尾报 */
  const held = all.length > 0
  const loading = state === "loading" && !held
  const lost = state === "error" && !held
  const again = useWaiting(state === "loading" && held)
  useRowMoves(
    rowsBox,
    lines.map((e) => e.id).join("\n"),
    loading,
    folding,
    rows,
    settled
  )
  useRowLeaves(rowsBox, lines.map((e) => e.id).join("\n"), leaving, settled, () => {
    settled.current = true
    setLeaving(new Set())
  })
  let instead: ReactNode = null
  if (lost)
    instead = (
      <Empty>
        <Failed onRetry={onRetry} actionId={actionId} />
      </Empty>
    )
  else if (!loading && all.length === 0)
    instead = (
      <Instead icon={none.icon} title={none.title}>
        {none.action && cloneElement(none.action, { variant: "outline" })}
      </Instead>
    )
  else if (!loading && lines.length === 0)
    instead = (
      <Instead icon={NoResultIcon} title="没有结果">
        <Button
          variant="outline"
          data-action-id={`${actionId}.clear-filter`}
          onClick={onClearFilter}
        >
          清除筛选
        </Button>
      </Instead>
    )

  function pick(ids: string[], on: boolean) {
    const next = new Set(picked)
    for (const id of ids)
      if (on) next.add(id)
      else next.delete(id)
    onPickedChange?.(next)
  }

  function head(id: string) {
    if (id === PICK.id)
      return (
        <>
        {numbered && (
          <span data-slot="row-number" data-digit="" data-only={!pickable || undefined} aria-hidden>#</span>
        )}
        {pickable && <Checkbox
          aria-label="全选"
          data-tick=""
          data-action-id={`${actionId}.select-all`}
          className="align-middle"
          disabled={bottom.length === 0}
          checked={chosen.length > 0 && chosen.length === bottom.length}
          indeterminate={chosen.length > 0 && chosen.length < bottom.length}
          onCheckedChange={(on) =>
            pick(
              bottom.map((e) => e.id),
              on
            )
          }
        />}
        </>
      )
    const { name, sort, icon } = byId.get(id)!
    return (
      <ColumnName
        id={id}
        name={name}
        icon={icon}
        sortable={!!sort}
        sorting={sorting}
        onSortingChange={onSortingChange}
        actionId={actionId}
      />
    )
  }

  const order = leaves.map((column) => column.id).join()
  const isTree = !!tree
  const menued = !!menu
  const drawing = useMemo(
    () => ({
      byId,
      hidden,
      chars,
      framed: framed ? first.id : null,
      tree: isTree,
      numbered,
      pickable,
      pinned: scrolls,
      labelOf,
      menued,
      actionId,
    }),
    [byId, hidden, chars, framed, first.id, isTree, numbered, pickable, scrolls, labelOf, menued, actionId]
  )
  const acts = useRef<Acts>({ toggle, pick })
  useLayoutEffect(() => {
    acts.current = { toggle, pick }
  })

  /** 行号、复选框、「···」不画灰块：表头已经说明有这一列，每行再画一遍只是碎块 */
  const bone = (id: string) =>
    id === PICK.id ? null : framed && id === first.id ? (
      <FirstCell column={id} level={0}>
        {byId.get(id)!.bone}
      </FirstCell>
    ) : (
      byId.get(id)!.bone
    )

  const body = (
    <TableBody
      ref={rowsBox}
      role="rowgroup"
      className={PACE}
      data-instead={instead ? "" : undefined}
      data-loading={loading || undefined}
      data-bones={loading || undefined}
      aria-busy={loading || undefined}
    >
      {instead && (
        <tr role="row" data-instead>
          <td role="cell">{instead}</td>
        </tr>
      )}
      {loading &&
        Array.from({ length: SKELETON_ROWS }, (_, i) => (
          <TableRow key={i} role="row" aria-hidden>
            {leaves.map(({ id }, at) => (
              <TableCell
                key={id}
                role="cell"
                data-check={id === PICK.id || undefined}
                {...pinAt(scrolls, at)}
              >
                {bone(id)}
              </TableCell>
            ))}
          </TableRow>
        ))}
      {lines.map((entry) => (
        <TableRow
          key={entry.id}
          role="row"
          tabIndex={0}
          data-action-id={`${actionId}.open`}
          data-user-content
          className="bg-background"
          // 正在收起的行点不到、读屏不念
          inert={leaving.has(entry.id) || undefined}
          // 最上一层有下级的行垫浅底，跟着层走，不跟着展开没展开走
          data-group={
            (tree && entry.level === 0 && entry.leaves[0] !== entry.id) ||
            undefined
          }
          aria-level={tree && entry.level + 1}
          aria-expanded={
            tree && entry.leaves[0] !== entry.id ? isOpen(entry.id) : undefined
          }
          data-state={
            entry.id === openId || entry.id === markedId ? "selected" : undefined
          }
          data-picked={
            entry.leaves.every((leaf) => picked.has(leaf)) || undefined
          }
          onClick={() => press(entry)}
          onKeyDown={(e) => {
            if (e.key === "Enter") press(entry)
            const parent = entry.leaves[0] !== entry.id
            if (e.key === (isOpen(entry.id) ? "ArrowLeft" : "ArrowRight") && parent)
              toggle(entry.id)
          }}
        >
          <Cells
            entry={entry}
            order={order}
            open={isOpen(entry.id)}
            on={entry.leaves.filter((leaf) => picked.has(leaf)).length}
            drawing={drawing}
            acts={acts}
            rails={rails.get(entry.id)}
          />
        </TableRow>
      ))}
      {/* 筛掉的、没展开的：看不见，只撑着列宽 */}
      {every
        .filter((entry) => !drawn.has(entry.id))
        .map((entry) => (
          <tr key={entry.id} data-out data-user-content>
            <Cells
              ghost
              entry={entry}
              order={order}
              open={false}
              on={0}
              drawing={drawing}
              acts={acts}
            />
          </tr>
        ))}
    </TableBody>
  )

  /** 合计里一列的数。整张表没取到时空着，表中间已经报过一次 */
  function sumOf(value: ReactNode) {
    if (loading) return <None is="loading" />
    if (lost) return null
    if (typeof value === "string") return <Figure>{value}</Figure>
    return value ?? <None is="error" onRetry={onRetry} actionId={actionId} />
  }

  /** 合计那一行第一列写什么：给了量词写共几行，没给只写「合计」 */
  const rowCount = !unit ? (
    "合计"
  ) : loading ? (
    <None is="loading" />
  ) : (
    !lost && (
      <span>
        {/* 上级自己没有详情的树表只数最底层（agy-rotate 本地改的，KIT 原件连上级一起数） */}
        共 <Num>{tree?.folds ? bottom.length : found.length}</Num> {unit}
      </span>
    )
  )

  /** 合计和表是同一套列：列藏、调宽、换位、横着滚，数都跟着走 */
  /** 行首下面没有要写的：共几条写在行首那一格，往右伸到名称列下面。格子一个不少，列收放、钉住时才跟得上。名称列被换走了，共几条跟着它走 */
  const joined = leaves[0]?.id === PICK.id && leaves[1]?.id === first.id
  const sums = footed && (
    <tfoot data-slot="table-totals" role="rowgroup">
      <tr role="row">
        {leaves.map(({ id }, at) => {
          const mine = own.get(id)
          const total = totals?.find((t) => t.id === id)
          let cell: ReactNode = null
          if (id === (joined ? PICK.id : first.id)) cell = rowCount
          else if (id === first.id) cell = null
          else if (total)
            // 筛到一行不剩，没有可算的
            cell = !loading && !lost && !found.length ? (
              <None />
            ) : (
              <div style={{ "--chars": chars.get(id) } as CSSProperties}>
                {sumOf(total.value)}
                {total.how && !loading && !lost && (
                  <span data-slot="total-how">{total.how}</span>
                )}
              </div>
            )
          else if (mine && loading) cell = <None is="loading" />
          else if (mine && !lost) {
            const { sum, now, room } = mine
            const hows: readonly How[] = sum.hows
            const kept = chosenHow[id]
            const how =
              kept === null ? null : (hows.find((h) => h === kept) ?? hows[0])
            cell = (
              <Total
                name={byId.get(id)!.name}
                hows={hows}
                how={how}
                value={how && summed(sum, how, now)}
                room={
                  {
                    "--chars": chars.get(id),
                    "--room": Math.max(room, chars.get(id) ?? 0),
                    "--words": Math.max(...hows.map((h) => h.length)),
                  } as CSSProperties
                }
                onPick={(next) => pickHow(id, next, hows[0])}
                actionId={`${actionId}.total.${id}`}
              />
            )
          }
          // 是值的列、又没给合计的：和表体里没有值的格子一样
          else if (totals && byId.has(id) && !lost)
            cell = <None />
          return (
            <td key={id} role="cell" data-cell={id} data-lead={id === PICK.id || undefined} {...pinAt(scrolls, at)}>
              {cell}
            </td>
          )
        })}
      </tr>
    </tfoot>
  )

  /** 已经有行，再取、接着取没成：在表尾右边转圈或报 */
  const late = held && (again || state === "error") && (
    <>
      {state === "error" && <Failed onRetry={onRetry} actionId={actionId} />}
      {again && (
        <LoadingIcon
          role="status"
          aria-label="在取"
          className="size-4 animate-spin"
        />
      )}
    </>
  )

  const allFixedIn = (sizing: ColumnSizingState) =>
    leaves.every(({ id }) => id === PICK.id || id in sizing)

  /** 拖过的列照拖的宽度；没拖的是内容的宽，余宽由它们平分。全拖过了，余宽空在最右边 */
  function layout(sizing: ColumnSizingState) {
    const fixed = (id: string) => id === PICK.id || id in sizing
    const allFixed = allFixedIn(sizing)
    // 拖宽了的列不把表撑出横向滚动：表窄了（抽屉把主区推窄、窗口变小），
    // 它们照各自还能让多少的比例让回去，最窄到 minSize；表宽了自己回来
    const need = leaves.reduce((sum, column) => sum + column.getSize(), 0)
    // 横着滚的表不用让：拖多宽就是多宽
    const slack = (column: (typeof leaves)[number]) =>
      column.id in sizing && !scrolls
        ? column.getSize() - (column.columnDef.minSize ?? MIN)
        : 0
    const give = leaves.reduce((sum, column) => sum + slack(column), 0)
    const tracks = leaves.map((column) => {
      const { id } = column
      const size = column.getSize()
      const width =
        slack(column) > 0
          ? `clamp(${size - slack(column)}px, ${size}px - max(0px, ${need}px - 100cqw) * ${slack(column) / give}, ${size}px)`
          : `${size}px`
      if (fixed(id)) return width
      const least =
        id === first.id
          ? `calc(var(--cap-${id}) + ${first.size - first.cap}px)`
          : width
      return `minmax(${least}, auto)`
    })
    // 每一列都拖过时余宽不归哪一列：右边垫一条空轨，行照样画到头
    if (allFixed) tracks.push("minmax(0px, 1fr)")
    const caps = columns.map((c) => [
      `--cap-${c.id}`,
      c.id in sizing ? "none" : `${capOf(c)}px`,
    ])
    // 能藏的都藏了还不够宽时，第一列让出差的那一截
    const left = [...hidden].reduce((sum, id) => sum - sizeOf(id), full)
    const others = left - first.cap
    const most =
      first.cap + (takes && hidden.has(takes) ? sizeOf(takes) : 0)
    if (!(first.id in sizing))
      caps.push([
        `--cap-${first.id}`,
        scrolls
          ? `clamp(${FIRST_FLOOR + lead}px, 100cqw - ${ends + first.size - first.cap + SCROLL_LEAST}px, ${first.cap}px)`
          : `clamp(${FIRST_FLOOR + lead}px, 100cqw - ${others}px, ${most}px)`,
      ])
    return {
      gridTemplateColumns: tracks.join(" "),
      ...Object.fromEntries(caps),
    } as CSSProperties
  }

  return (
    <div data-slot="data-table">
      {/* data-room：主区推窄到多少还够用，抽屉照它定并排还是盖住。会藏列的是一列都不藏要多宽，横着滚的是钉住的几列加右边至少露的那一截。
          data-layout-scroll：告诉量具这一块本来就横着滚 */}
      <div
        ref={box}
        data-slot="table-view"
        data-room={scrolls ? ends + first.size + SCROLL_LEAST : full}
        data-scrolls={scrolls ? "" : undefined}
        data-layout-scroll={scrolls ? "" : undefined}
        style={
          scrolls
            ? ({ "--pinned": `${ends + first.size}px` } as CSSProperties)
            : undefined
        }
        data-totals={footed ? "" : undefined}
      >
        <ScrollArea className="size-full">
          {/* 包这一层，滚动区才跟着表的宽变：抽屉把主区推窄、列收起的那一帧表会宽一下，
              不包的话横向滚动条照那一帧算出来就不收回了 */}
          <ScrollAreaPrimitive.Content>
            {/* 拖宽时每帧只重画表头和列宽，body 是外面算好的同一份 */}
            <table.Subscribe
              selector={(state) => ({
                sizing: state.columnSizing,
                resizing: state.columnResizing.isResizingColumn,
              })}
            >
              {({ sizing }) => (
                <Table
                  ref={ref}
                  role={tree ? "treegrid" : "table"}
                  style={layout(sizing)}
                  aria-busy={state === "loading"}
                  data-bulk={chosen.length > 0 || undefined}
                  data-rest={allFixedIn(sizing) || undefined}
                >
                  <TableHeader role="rowgroup">
                    <HeadRow
                      table={table}
                      sorting={sorting}
                      rest={allFixedIn(sizing)}
                      pinned={scrolls}
                      actionId={actionId}
                    >
                      {head}
                    </HeadRow>
                  </TableHeader>
                  <Menus value={menu}>{body}</Menus>
                  {sums}
                </Table>
              )}
            </table.Subscribe>
          </ScrollAreaPrimitive.Content>
          <ScrollBar orientation="horizontal" />
        </ScrollArea>
        {bulk && (
          <BulkBar
            chosen={chosen.length}
            keys={bulk(chosen.map((e) => e.row))}
            onClear={() => onPickedChange?.(NONE_PICKED)}
            actionId={actionId}
          />
        )}
        {footed && late && <div data-slot="table-totals-state">{late}</div>}
      </div>
      {!footed && (
        <div data-slot="table-foot">
          {loading ? (
            <None is="loading" />
          ) : (
            !lost && (
              <div>
                <Num>{found.length}</Num> {unit}
              </div>
            )
          )}
          {late && <div className="ml-auto flex items-center">{late}</div>}
        </div>
      )}
    </div>
  )
}

/** 行由上面自己画，表格库只管列：次序、宽、藏不藏 */
const NO_ROWS: object[] = []
