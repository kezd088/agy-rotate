import {
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type CSSProperties,
  type ReactNode,
  type RefObject,
  type SVGProps,
} from "react"
import {
  Bar,
  BarChart,
  CartesianGrid,
  Line,
  LineChart as LinesChart,
  XAxis,
  YAxis,
  usePlotArea,
  useYAxisScale,
  type BarShapeProps,
  type CurveProps,
} from "recharts"

import { Card, CardTitle } from "@/components/ui/card"
import {
  ChartContainer,
  ChartTooltip,
  type ChartConfig,
} from "@/components/ui/chart"
import {
  Empty,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
} from "@/components/ui/empty"
import { Skeleton } from "@/components/ui/skeleton"
import { ChartIcon, TrendIcon } from "@/components/kit/icons"
import { paceOf } from "@/components/kit/stay"
import { Clip, Failed, calm, count, moneyText } from "@/components/kit/values"

/* 折线和堆叠柱。页面只给数据、系列名、数的格式，样子在主题里（design/图表.md） */

/** 一个时刻上每个系列的数，键是系列的 id。没取到的写 null 或不写，数就是 0 的写 0 */
export type ChartPoint = {
  at: number
  values: Record<string, number | null | undefined>
}

/** 只有四种冷色：绿、橙、红留给状态 */
export type ChartTone = "info" | "pink" | "violet" | "cyan"

export type ChartSeries = {
  id: string
  name: string
  /** 这样东西在别处已经有自己的分类色时写，不写按次序取 */
  tone?: ChartTone
}

/** 最多四个系列，再多由页面并成一个 */
export type ChartSeriesList =
  | [ChartSeries]
  | [ChartSeries, ChartSeries]
  | [ChartSeries, ChartSeries, ChartSeries]
  | [ChartSeries, ChartSeries, ChartSeries, ChartSeries]

/** 数怎么写：full 在提示里，short 在轴上 */
export type ChartFormat = {
  full: (n: number) => string
  short: (n: number) => string
}

const compact = new Intl.NumberFormat("en-US", {
  notation: "compact",
  maximumFractionDigits: 1,
})
export const COUNTS: ChartFormat = {
  full: count,
  short: (n) => compact.format(n),
}
export const MONEY: ChartFormat = {
  full: moneyText,
  short: (n) => `¥${compact.format(n)}`,
}

type Every = "day" | "hour"

type ChartProps = {
  /** 卡头上的名字，读屏也念它 */
  name: string
  points: ChartPoint[]
  /** 堆叠柱从下往上摞 */
  series: ChartSeriesList
  /** 一个点是一天还是一小时；中间缺的由件空出来 */
  every?: Every
  format?: ChartFormat
  /** 有旧数据时写 loading、error 都照常画旧的，error 另在卡头报 */
  state?: "loading" | "error" | "ready"
  onRetry?: () => void
  /** 重试键的编号的第一段 */
  actionId?: string
}

/* 要拿去算的几个数，和 design/图表.md 的 chart-dot、chart-bar 同一个值，build.mjs 会对 */
const DOT = 8
const BAR = 24
const SEAM = 2
const CORNER = 4

/** 提示离那一格多远 */
const AWAY = 12
/** 轴上的字离图多远，加一行字就是横轴的高 */
const AXIS_GAP = 8
const AXIS_HEIGHT = 24
/** 纵轴大约分几格 */
const STEPS = 4
/** 最上面那个数、末尾的点和日期，各有一半露在图外面。右边放不下最后一个日期，recharts 会把别的日期也一起不写 */
const EDGE = { top: 8, right: 20, bottom: 0, left: 0 }

const HOUR = 3_600_000
const two = (n: number) => String(n).padStart(2, "0")

function startOf(at: number, every: Every) {
  const d = new Date(at)
  if (every === "day") return +new Date(d.getFullYear(), d.getMonth(), d.getDate())
  return d.setMinutes(0, 0, 0)
}

function after(at: number, every: Every) {
  if (every === "hour") return at + HOUR
  const d = new Date(at)
  return d.setDate(d.getDate() + 1)
}

const dayText = (at: number) => {
  const d = new Date(at)
  return `${d.getMonth() + 1}/${d.getDate()}`
}
const hourText = (at: number) => `${two(new Date(at).getHours())}:00`

/** all 是它所在的那一整份：图表库慢半拍才换数据，画的时候照这个认是哪一份 */
type Row = { at: number; values: (number | null)[]; all: Row[] }

/** 从头到尾一格不落地排好，缺的那几格是 null，线才断得开 */
function rowsOf(points: ChartPoint[], series: ChartSeries[], every: Every) {
  const known = new Map(points.map((one) => [startOf(one.at, every), one.values]))
  const times = [...known.keys()].sort((a, b) => a - b)
  const rows: Row[] = []
  if (!times.length) return rows
  for (let at = times[0]; at <= times[times.length - 1]; at = after(at, every))
    rows.push({
      at,
      values: series.map(({ id }) => known.get(at)?.[id] ?? null),
      all: rows,
    })
  return rows
}

/** 两份数据画出来一不一样 */
const sameRows = (a: Row[], b: Row[]) =>
  a.length === b.length &&
  a.every(
    ({ at, values }, i) =>
      at === b[i].at && `${values}` === `${b[i].values}`
  )

const sumOf = (values: (number | null)[]) =>
  values.reduce<number>((sum, n) => sum + (n ?? 0), 0)

/** 纵轴写哪几个数：从 0 起，取整的步子，最大的数落在最上面一格里 */
function ticksOf(numbers: number[]) {
  const low = Math.min(0, ...numbers)
  const high = Math.max(0, ...numbers)
  if (low === high) return { ticks: [0, 1], domain: [0, 1] }
  const rough = (high - low) / STEPS
  const base = 10 ** Math.floor(Math.log10(rough))
  const nice = [1, 2, 5, 10].find((n) => n * base >= rough)! * base
  const step = numbers.every(Number.isInteger) ? Math.max(1, nice) : nice
  const from = Math.floor(low / step)
  const to = Math.ceil(high / step)
  const ticks = Array.from({ length: to - from + 1 }, (_, i) => (from + i) * step)
  return { ticks, domain: [ticks[0], ticks[ticks.length - 1]] }
}

type Spot = { x: number; y: number }

/** 提示挂在那一格最高的数旁边，右边放不下翻到左边；gap 是离那一格中线多远。最宽不到半张图，总有一边放得下 */
function placeTip(tip: HTMLElement, plot: HTMLElement, at: Spot, gap: number) {
  const [w, h] = [plot.clientWidth, plot.clientHeight]
  tip.style.maxWidth = `${w / 2 - gap}px`
  const right = at.x + gap
  const x = right + tip.offsetWidth <= w ? right : at.x - gap - tip.offsetWidth
  const y = Math.max(0, Math.min(at.y - tip.offsetHeight / 2, h - tip.offsetHeight))
  tip.style.translate = `${Math.round(x)}px ${Math.round(y)}px`
}

const Key = ({ color, block }: { color: string; block: boolean }) => (
  <i
    data-slot="chart-key"
    data-block={block || undefined}
    style={{ "--key": color } as CSSProperties}
  />
)

function Tip({
  row: now,
  series,
  colors,
  stacked,
  every,
  format,
  count: size,
  x,
  box,
}: {
  /** 指着的那一格；没指着是 undefined，留着上一格的内容淡掉 */
  row: Row | undefined
  series: ChartSeries[]
  colors: string[]
  stacked: boolean
  every: Every
  format: ChartFormat
  /** 一共几格 */
  count: number
  /** 那一格的中线 */
  x?: number
  box: RefObject<HTMLDivElement | null>
}) {
  const tip = useRef<HTMLDivElement>(null)
  const area = usePlotArea()
  const heightOf = useYAxisScale()
  const [{ was, last, slides }, setSeen] = useState({
    was: now,
    last: now,
    slides: false,
  })
  // 从一格换到另一格才滑；刚出来的直接在位
  if (now !== was)
    setSeen({ was: now, last: now ?? last, slides: !!now && !!was })
  const row = now ?? last
  // 每次都量：换了一天，数的宽跟着变。正在淡掉的留在原处
  useLayoutEffect(() => {
    if (!now || x === undefined || !area || !tip.current || !box.current) return
    const known = now.values.filter((n) => n !== null)
    const top = stacked ? sumOf(known) : Math.max(...known)
    const y = known.length ? heightOf?.(top) : undefined
    const half = area.width / (stacked ? size : Math.max(1, size - 1)) / 2
    // 让开半格，指针在这一格里动时盖不到它；格子太宽就不再跟着让
    placeTip(
      tip.current,
      box.current,
      { x, y: y ?? area.y + area.height / 2 },
      Math.min(half, BAR / 2) + AWAY
    )
  })
  if (!row) return null
  const lines = series.map((one, i) => ({ ...one, i }))
  return (
    <div
      ref={tip}
      data-slot="chart-tip"
      data-user-content
      role="status"
      data-away={!now || undefined}
      data-slides={slides || undefined}
      className="starting:opacity-0"
    >
      <span data-at>
        {dayText(row.at)}
        {every === "hour" && ` ${hourText(row.at)}`}
      </span>
      {stacked && <b>{format.full(sumOf(row.values))}</b>}
      {(stacked ? lines.toReversed() : lines).map(({ id, name, i }) => {
        const n = row.values[i]
        return [
          <Key key={`${id} key`} color={colors[i]} block={stacked} />,
          <span key={`${id} name`} className="truncate">
            {name}
          </span>,
          <b key={id}>{n === null ? "—" : format.full(n)}</b>,
        ]
      })}
    </div>
  )
}

/** 竖线。折线给的是上下两个点，柱给的是那一格的框 */
function Guide({
  points,
  x = 0,
  y = 0,
  width = 0,
  height = 0,
}: {
  points?: Spot[]
  x?: number
  y?: number
  width?: number
  height?: number
}) {
  const at = points?.[0].x ?? x + width / 2
  return (
    <line
      data-slot="chart-guide"
      x1={at}
      x2={at}
      y1={points?.[0].y ?? y}
      y2={points?.[1].y ?? y + height}
    />
  )
}

function watchFonts(changed: () => void) {
  document.fonts.addEventListener("loadingdone", changed)
  return () => document.fonts.removeEventListener("loadingdone", changed)
}
/** 到了几个字体。纵轴的宽照字量，字体换上以后要重量，不然最长的数被切掉一点 */
const fontsLoaded = () =>
  [...document.fonts].filter(({ status }) => status === "loaded").length

type Shape = {
  /** 眼下画成的几个数 */
  now: number[]
  from: number[]
  to: number[]
  draw: (now: number[]) => void
}

/** 两头数的个数不一样时，短的那头拿最后一个点补齐：多出来的点从那里展开，或收到那里去 */
const padded = (some: number[], size: number) => {
  const out = [...some]
  while (some.length > 1 && out.length < size) out.push(...some.slice(-2))
  return out
}

/** 换了一份数据，柱、线、点从眼下的样子原地走到新的，一起动、一起停。第一次画、改窗口宽直接画成新的。
    不用图表库自己的动画：它的线会从头描一遍，改窗口宽也动 */
function glider() {
  const shapes = new Map<string, Shape>()
  let old = new Map<string, number[]>()
  let data: Row[] | undefined
  /** 只拿它走时间和缓动，不挂样子 */
  let clock: Animation | undefined
  let frame = 0

  function paint(one: Shape, at: number) {
    one.now = one.to.map((to, i) => {
      const from = one.from[i]
      return at === 1 || !Number.isFinite(from) ? to : from + (to - from) * at
    })
    one.draw(one.now)
  }
  const progress = () => clock?.effect?.getComputedTiming().progress ?? 1
  function tick() {
    frame = 0
    const at = progress()
    for (const one of shapes.values()) paint(one, at)
    if (clock?.playState === "running") frame = requestAnimationFrame(tick)
    else clock = undefined
  }

  return {
    put(
      host: HTMLElement | null,
      id: string,
      all: Row[],
      to: number[],
      born: number[],
      draw: Shape["draw"]
    ) {
      if (all !== data) {
        old = new Map([...shapes].map(([id, { now }]) => [id, now]))
        shapes.clear()
        clock?.cancel()
        clock = undefined
        if (data && host && !calm()) {
          const css = getComputedStyle(host)
          clock = host.animate([], {
            duration: paceOf(css, "--chart-pace"),
            easing: css.getPropertyValue("--ease-out").trim() || "ease-out",
          })
        }
        data = all
      }
      const from = old.get(id) ?? born
      const size = Math.max(from.length, to.length)
      const one = clock
        ? { now: to, from: padded(from, size), to: padded(to, size), draw }
        : { now: to, from: to, to, draw }
      shapes.set(id, one)
      paint(one, progress())
      if (clock && !frame) frame = requestAnimationFrame(tick)
    },
    stop() {
      cancelAnimationFrame(frame)
      frame = 0
    },
  }
}
type Glider = ReturnType<typeof glider>

/** 图上会跟着数据走的一个形状。draw 把几个数写成 SVG 属性 */
function Glide({
  as: Tag = "path",
  by,
  host,
  id,
  all,
  to,
  born = to,
  draw,
  ...look
}: {
  as?: "path" | "circle"
  by: Glider
  host: RefObject<HTMLElement | null>
  /** 从右往左数第几个：换了多少天，最近的那天还是那天 */
  id: string
  all: Row[]
  to: number[]
  /** 上一份里没有它时从哪长出来，不写就直接在位 */
  born?: number[]
  draw: (now: number[]) => Record<string, string | number>
} & Omit<SVGProps<SVGPathElement & SVGCircleElement>, "to" | "ref" | "by">) {
  const el = useRef<SVGPathElement & SVGCircleElement>(null)
  useLayoutEffect(() =>
    by.put(host.current, id, all, to, born, (now) => {
      for (const [name, value] of Object.entries(draw(now)))
        el.current?.setAttribute(name, String(value))
    })
  )
  return <Tag ref={el} {...look} />
}

type Gliding = Pick<Parameters<typeof Glide>[0], "by" | "host" | "id" | "all">

type DotAt = { cx?: number; cy?: number }

const DOT_LOOK = { "data-slot": "chart-dot", r: DOT / 2 }
const Point = ({
  cx,
  cy,
  color,
  glide,
}: DotAt & { color: string; glide?: Gliding }) =>
  cx === undefined || typeof cy !== "number" ? null : glide ? (
    <Glide
      as="circle"
      {...glide}
      {...DOT_LOOK}
      to={[cx, cy]}
      draw={([cx, cy]) => ({ cx, cy })}
      fill={color}
    />
  ) : (
    <circle {...DOT_LOOK} cx={cx} cy={cy} fill={color} />
  )

/** 折线：缺的那一格断开。从右往左记，和点、柱同一个数法 */
const Trace = ({
  points = [],
  glide,
  className,
  stroke,
}: Pick<CurveProps, "points" | "className" | "stroke"> & { glide: Gliding }) => (
  <Glide
    {...glide}
    to={points.toReversed().flatMap(({ x, y }) => [x ?? NaN, y ?? NaN])}
    draw={(now) => {
      let d = ""
      let down = false
      for (let i = 0; i < now.length; i += 2) {
        const on = Number.isFinite(now[i + 1])
        if (on) d += `${down ? "L" : "M"}${now[i]},${now[i + 1]}`
        down = on
      }
      return { d }
    }}
    className={className}
    stroke={stroke}
    fill="none"
  />
)

/** 一段柱。段和段之间露一条底；再小也画 1 高，看得出有；最上面一段圆上角，柱细了跟着收小，不圆成胶囊 */
function Block({
  x,
  y,
  width,
  height,
  fill,
  top,
  glide,
}: BarShapeProps & { top: boolean; glide: Gliding }) {
  if (![x, y, width, height].every(Number.isFinite)) return null
  const tall = height && Math.max(1, height - (top ? 0 : SEAM))
  return (
    <Glide
      {...glide}
      to={[x, y + height - tall, width, tall]}
      born={[x, y + height, width, 0]}
      draw={([x, y, w, h]) => {
        const r = top ? Math.min(CORNER, w / 4, h / 2) : 0
        return {
          d: h
            ? `M${x},${y + h}V${y + r}a${r},${r} 0 0 1 ${r},${-r}h${w - 2 * r}a${r},${r} 0 0 1 ${r},${r}V${y + h}Z`
            : "",
        }
      }}
      fill={fill}
    />
  )
}

/** 图表库给的点上带着那一格的数据，类型里没写 */
const rowOf = (points: CurveProps["points"]) =>
  (points![0] as unknown as { payload: Row }).payload

type PlotProps = Required<Pick<ChartProps, "name" | "every" | "format">> & {
  rows: Row[]
  series: ChartSeries[]
  colors: string[]
  stacked: boolean
}

function Plot({ name, rows, series, colors, stacked, every, format }: PlotProps) {
  const box = useRef<HTMLDivElement>(null)
  const fonts = useSyncExternalStore(watchFonts, fontsLoaded)
  const [by] = useState(glider)
  useEffect(() => by.stop, [by])
  const gliding = (id: string, { all }: Row): Gliding => ({ by, host: box, id, all })
  const fromRight = (row: Row) => row.all.length - row.all.indexOf(row)
  const config = Object.fromEntries(
    series.map((one, i) => [`s${i}`, { label: one.name, color: colors[i] }])
  ) satisfies ChartConfig
  const { ticks, domain } = useMemo(
    () =>
      ticksOf(
        rows.flatMap(({ values }) =>
          stacked ? [sumOf(values)] : values.filter((n) => n !== null)
        )
      ),
    [rows, stacked]
  )

  const valueAt = (row: number, i: number) => rows[row]?.values[i] ?? null
  /** 只有一条线时末端带点；两边都断开的那一天画不出线，也给个点 */
  function dotted(row: number, i: number) {
    if (valueAt(row, i) === null) return false
    const last = rows.findLastIndex(({ values }) => values[i] !== null)
    return (
      (series.length === 1 && row === last) ||
      (valueAt(row - 1, i) === null && valueAt(row + 1, i) === null)
    )
  }
  const topOf = ({ values }: Row) => values.findLastIndex((n) => !!n)

  const Frame = stacked ? BarChart : LinesChart
  const axisText = every === "day" ? dayText : hourText
  return (
    <>
      <div ref={box} className="absolute inset-0">
        <ChartContainer config={config} className="aspect-auto size-full">
          <Frame
            data={rows}
            margin={EDGE}
            barCategoryGap="30%"
            title={`${name}，左右键逐个看`}
          >
            <CartesianGrid vertical={false} />
            <XAxis
              dataKey="at"
              tickFormatter={axisText}
              interval="equidistantPreserveEnd"
              minTickGap={AWAY}
              height={AXIS_HEIGHT}
              tickMargin={AXIS_GAP}
              tickSize={0}
              tickLine={false}
              axisLine={false}
            />
            <YAxis
              key={fonts}
              width="auto"
              ticks={ticks}
              domain={domain}
              interval={0}
              tickFormatter={format.short}
              tickMargin={AXIS_GAP}
              tickSize={0}
              tickLine={false}
              axisLine={false}
            />
            <ChartTooltip
              // 位置自己算：它的横竖都跟着指针，换一格也不滑
              position={{ x: 0, y: 0 }}
              isAnimationActive={false}
              filterNull={false}
              cursor={<Guide />}
              content={({ active, label, coordinate }) => (
                <Tip
                  row={active ? rows.find(({ at }) => at === label) : undefined}
                  {...{ series, colors, stacked, every, format, box }}
                  count={rows.length}
                  x={coordinate?.x}
                />
              )}
            />
            {series.map((one, i) =>
              stacked ? (
                <Bar
                  key={one.id}
                  dataKey={(row: Row) => row.values[i]}
                  name={one.name}
                  stackId="all"
                  fill={`var(--color-s${i})`}
                  maxBarSize={BAR}
                  isAnimationActive={false}
                  shape={(bar: BarShapeProps) => {
                    const row = bar.payload as Row
                    return (
                      <Block
                        {...bar}
                        top={topOf(row) === i}
                        glide={gliding(`${one.id} ${fromRight(row)}`, row)}
                      />
                    )
                  }}
                />
              ) : (
                <Line
                  key={one.id}
                  dataKey={(row: Row) => row.values[i]}
                  name={one.name}
                  type="linear"
                  stroke={`var(--color-s${i})`}
                  isAnimationActive={false}
                  shape={({ points, className, stroke }: CurveProps) => (
                    <Trace
                      {...{ points, className, stroke }}
                      glide={gliding(one.id, rowOf(points))}
                    />
                  )}
                  dot={({ key, index, cx, cy, payload }) =>
                    dotted(index, i) ? (
                      <Point
                        key={key}
                        cx={cx}
                        cy={cy}
                        color={`var(--color-s${i})`}
                        glide={gliding(`${one.id} dot ${fromRight(payload)}`, payload)}
                      />
                    ) : (
                      <g key={key} />
                    )
                  }
                  activeDot={({ cx, cy }: DotAt) => (
                    <Point cx={cx} cy={cy} color={`var(--color-s${i})`} />
                  )}
                />
              )
            )}
          </Frame>
        </ChartContainer>
      </div>
      {/* 套一层再藏：表自己收不成 1px，名字长了会把卡撑宽 */}
      <div className="sr-only tabular-nums **:font-normal">
        <table>
          <caption>{name}</caption>
          <thead>
            <tr>
              <th scope="col">时间</th>
              {series.map((one) => (
                <th key={one.id} scope="col">
                  {one.name}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {rows.map(({ at, values }) => (
              <tr key={at}>
                <th scope="row">
                  {dayText(at)}
                  {every === "hour" && ` ${hourText(at)}`}
                </th>
                {values.map((n, i) => (
                  <td key={series[i].id}>{n === null ? "—" : format.full(n)}</td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </>
  )
}

/** 纵轴、横轴的刻度各画几条，柱画几根 */
const TICKS = { y: 5, x: 8 }
const COLUMNS = 16
const bones = (n: number) =>
  Array.from({ length: n }, (_, i) => <Skeleton key={i} />)

/** 在取：两根轴的刻度在真的位置上，中间折线是一整片浅底、堆叠柱是一排一样高的柱。高低还不知道，不画出起伏 */
const Bones = ({ stacked }: { stacked: boolean }) => (
  <div data-slot="chart-bones" data-bones aria-hidden>
    <div data-at="y">{bones(TICKS.y)}</div>
    <div data-at="plot">{bones(stacked ? COLUMNS : 1)}</div>
    <div data-at="x">{bones(TICKS.x)}</div>
  </div>
)

function View({
  name,
  points,
  series,
  every = "day",
  format = COUNTS,
  state = "ready",
  onRetry,
  actionId = "chart",
  stacked,
}: ChartProps & { stacked: boolean }) {
  const fresh = useMemo(
    () => rowsOf(points, series, every),
    [points, series, every]
  )
  // 页面重画给了一份一样的数，不算换数据
  const [held, setHeld] = useState(fresh)
  const rows = sameRows(held, fresh) ? held : fresh
  if (rows !== held) setHeld(rows)
  const has = rows.some(({ values }) => values.some((n) => n !== null))
  const colors = series.map(({ tone }, i) =>
    tone ? `var(--${tone}-dot)` : `var(--chart-${i + 1})`
  )
  const Icon = stacked ? ChartIcon : TrendIcon

  let body: ReactNode
  if (has)
    body = <Plot {...{ name, rows, series, colors, stacked, every, format }} />
  else if (state === "loading") body = <Bones stacked={stacked} />
  else if (state === "error")
    body = (
      <Empty>
        <Failed onRetry={onRetry} actionId={actionId} />
      </Empty>
    )
  else
    body = (
      <Empty>
        <EmptyHeader>
          <EmptyMedia className="text-muted-foreground">
            <Icon />
          </EmptyMedia>
          <EmptyTitle>没有数据</EmptyTitle>
        </EmptyHeader>
      </Empty>
    )

  return (
    <Card role="figure" aria-label={name} aria-busy={state === "loading"}>
      <div data-slot="chart-view">
        <div data-slot="chart-head">
          <CardTitle>
            <Clip>{name}</Clip>
          </CardTitle>
          {series.length > 1 && (
            <ul data-slot="chart-legend" data-user-content>
              {series.map((one, i) => (
                <li key={one.id}>
                  <Key color={colors[i]} block={stacked} />
                  <Clip>{one.name}</Clip>
                </li>
              ))}
            </ul>
          )}
          {has && state === "error" && (
            <Failed onRetry={onRetry} actionId={actionId} />
          )}
        </div>
        <div data-slot="chart-plot">{body}</div>
      </div>
    </Card>
  )
}

/** 折线：几样东西随时间变 */
export const LineChart = (props: ChartProps) => <View {...props} stacked={false} />

/** 堆叠柱：几部分加起来随时间变 */
export const StackChart = (props: ChartProps) => <View {...props} stacked />

/** 并排的几张图。主区窄了改成上下叠，变回并排要再宽出一截，停在门槛附近不来回跳 */
export function ChartRow({ children }: { children: ReactNode }) {
  const box = useRef<HTMLDivElement>(null)
  const [stacked, setStacked] = useState(false)
  useLayoutEffect(() => {
    const el = box.current!
    const style = getComputedStyle(el)
    const read = (name: string) => Number.parseFloat(style.getPropertyValue(name))
    const min = read("--row-min")
    const slack = read("--row-slack")
    const measure = () => {
      const width = el.clientWidth
      // 藏着的页量不到宽
      if (width) setStacked((now) => width < (now ? min + slack : min))
    }
    measure()
    const watch = new ResizeObserver(measure)
    watch.observe(el)
    return () => watch.disconnect()
  }, [])
  return (
    <div ref={box} data-slot="chart-row" data-stacked={stacked || undefined}>
      {children}
    </div>
  )
}
