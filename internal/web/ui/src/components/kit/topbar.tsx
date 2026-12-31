import {
  Fragment,
  createContext,
  useContext,
  useEffect,
  useLayoutEffect,
  useReducer,
  useRef,
  useState,
  type ReactElement,
  type ReactNode,
  type RefObject,
} from "react"
import { flushSync } from "react-dom"
import { Select as SelectPrimitive } from "@base-ui/react/select"
import { Tabs as TabsPrimitive } from "@base-ui/react/tabs"
import { cn } from "cn"

import {
  AddFilterIcon,
  AllIcon,
  FilterIcon,
  MoreIcon,
  SearchIcon,
  XIcon,
  type LucideIcon,
} from "@/components/kit/icons"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import {
  InputGroup,
  InputGroupAddon,
  InputGroupInput,
} from "@/components/ui/input-group"
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "@/components/ui/popover"
import { ScrollArea } from "@/components/ui/scroll-area"
import {
  Select,
  SelectGroup,
  SelectItem,
  SelectLabel,
} from "@/components/ui/select"
import { Separator } from "@/components/ui/separator"
import { SidebarTrigger } from "@/components/ui/sidebar"
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs"
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@/components/ui/tooltip"
import { IconTip } from "@/components/kit/icon-key"
import {
  Bone,
  Clip,
  cut,
  Dot,
  Hint,
  Kind,
  None,
  Num,
  Pair,
  type State,
  type Tone,
} from "@/components/kit/values"

/** 筛选件的前半格：灰字写它管什么，和后面的值隔一条通高的线 */
export const Scope = ({ children }: { children: string }) => (
  <span data-slot="scope">{children}</span>
)

/** 顶栏里有菜单开着时记一笔：这时候件不挪位、不换收法 */
const Holding = createContext<(by: 1 | -1) => void>(() => {})

/** 菜单开着时按钮停在打开那一刻的样子，关好了再换成新的。
    按钮跟着选的值变宽会把旁边的键和菜单自己一起推走 */
export function useHeld<T>(value: T) {
  const [held, setHeld] = useState(value)
  const [holding, setHolding] = useState(false)
  const hold = useContext(Holding)
  useEffect(() => {
    if (!holding) return
    hold(1)
    return () => hold(-1)
  }, [holding, hold])
  if (!holding && !Object.is(held, value)) setHeld(value)
  return {
    shown: holding ? held : value,
    /** 开的那一下就停住 */
    onOpenChange: (open: boolean) => open && setHolding(true),
    /** 退场走完才放开 */
    onOpenChangeComplete: (open: boolean) => !open && setHolding(false),
  }
}

type Option = {
  value: string
  label: string
  /** 模型、厂商、线路的标：菜单里和选好的值前面都带。别的分类的图标写在 show 里，只进菜单 */
  mark?: ReactNode
  /** 菜单里画成什么件；不写就写 label */
  show?: ReactNode
}

const ALL = "全部"
/** 超过这么多项，或分了组，就给搜索框 */
const PLAIN = 6

/** 选项还在取时菜单里放的灰块 */
const BONES = ["w-16", "w-24", "w-20"]

const faceOf = ({ show, mark, label }: Option) =>
  show ??
  (mark ? (
    <Pair>
      {mark}
      <Clip>{label}</Clip>
    </Pair>
  ) : (
    <Clip>{label}</Clip>
  ))
/** 「全部」和同组别的项一个样：别的画成件，它也带标；别的只有字，它也只有字 */
const allOf = (flat: Option[]) =>
  flat.some((o) => o.show || o.mark) ? <Kind icon={AllIcon}>{ALL}</Kind> : ALL

/** 下拉菜单：最多露八行、自己滚，细条浮在上面；有搜索框的，搜索框不跟着滚 */
const PickMenu = ({
  searchable,
  name,
  actionId,
  children,
}: {
  searchable: boolean
  name: string
  actionId: string
  children: ReactNode
}) => (
  <SelectPrimitive.Portal>
    <SelectPrimitive.Positioner
      align="start"
      sideOffset={4}
      alignItemWithTrigger={false}
      className="isolate z-50"
    >
      <SelectPrimitive.Popup
        data-slot="select-content"
        data-fit
        data-searchable={searchable || undefined}
        data-user-content
        className="flex max-h-(--available-height) min-w-(--anchor-width) flex-col overflow-hidden bg-popover text-popover-foreground data-open:animate-in data-open:fade-in-0 data-closed:animate-out data-closed:fade-out-0"
      >
        {searchable && (
          <>
            <div className="flex h-9 shrink-0 items-center gap-2 border-b px-3">
              <SearchIcon className="size-4 shrink-0 text-muted-foreground" />
              <SelectPrimitive.Input
                data-action-id={`${actionId}.search`}
                aria-label={`搜${name}`}
                placeholder={`搜${name}`}
                className="w-0 flex-1 bg-transparent text-sm text-foreground outline-none! placeholder:text-muted-foreground"
              />
            </div>
            <SelectPrimitive.Empty className="flex justify-center py-3 text-muted-foreground empty:hidden">
              <SearchIcon className="size-4" />
              <span className="sr-only">没有结果</span>
            </SelectPrimitive.Empty>
          </>
        )}
        {/* 八行，每行 32，加上边的内边 6 */}
        <ScrollArea className="flex max-h-65.5 min-h-0 flex-col">
          {/* 焦点一直在搜索框里，官方的项只给有焦点的画底，移到的那一项要另外画 */}
          <SelectPrimitive.List className="outline-none! **:data-highlighted:bg-accent">
            {children}
          </SelectPrimitive.List>
        </ScrollArea>
      </SelectPrimitive.Popup>
    </SelectPrimitive.Positioner>
  </SelectPrimitive.Portal>
)

/** 值写到几个；再多只写个数，悬停看全 */
const NAMED = 2

/** 筛选下拉，能选几个。没选时只有短名字「⊕ 能力」，选了是「能力｜生成 ×」，点 × 清掉。

    value 从前是 string | null（只能选一个），现在是 string[]，空的是没选。装过的产品重装以后改三处：
    1. 存的值：null 换成 []，"生成" 换成 ["生成"]
    2. 拿它筛的地方：!f.ability || x === f.ability 换成 !f.ability.length || f.ability.includes(x)
    3. TopBar：chosen 不用再给，选了几个它自己数；DateRange 从 picks 里拿出来，写在 time 上
    只有「有」和「没有」两项的，换成 FilterToggle。改前改后的例子在 KIT 的 README.md */
export function FilterPick({
  name,
  value,
  onChange,
  options,
  loading,
  disabled,
  actionId = "filter",
}: {
  name: string
  /** 空的是没选，也就是全部 */
  value: string[]
  onChange: (next: string[]) => void
  /** 一串，或分了组的 */
  options: Option[] | { name: string; options: Option[] }[]
  /** 选项还在取：菜单照常打开，里面放几行灰块 */
  loading?: boolean
  disabled?: boolean
  /** 键的编号的第一段；一页有几个筛选时各写各的，比如 filter-company */
  actionId?: string
}) {
  const { shown, ...holding } = useHeld(value)
  const trigger = useRef<HTMLButtonElement>(null)
  const groups = options.flatMap((o) => ("options" in o ? [o] : []))
  const flat = options.flatMap((o) => ("options" in o ? o.options : o))
  const items = (list: Option[]) =>
    list.map((o) => (
      <SelectItem
        key={o.value}
        value={o.value}
        label={o.label}
        data-action-id={`${actionId}.option`}
      >
        {faceOf(o)}
      </SelectItem>
    ))
  // 照菜单里的次序写，不照点的先后
  const chosen: Option[] = [
    ...flat.filter((o) => shown.includes(o.value)),
    ...shown
      .filter((v) => !flat.some((o) => o.value === v))
      .map((v) => ({ value: v, label: v })),
  ]
  const words = chosen.map((o) => o.label).join("、")
  const searchable = groups.length > 0 || flat.length > PLAIN
  const menu = (
    <>
      <SelectGroup>
        <SelectItem
          value={null}
          label={ALL}
          data-action-id={`${actionId}.all`}
        >
          {allOf(flat)}
        </SelectItem>
        {!groups.length && items(flat)}
      </SelectGroup>
      {loading &&
        BONES.map((width) => (
          <div key={width} className="flex h-8 items-center px-2">
            <Bone.Text className={width} />
          </div>
        ))}
      {groups.map((group) => (
        <SelectGroup key={group.name}>
          <SelectLabel>
            <Clip>{group.name}</Clip>
          </SelectLabel>
          {items(group.options)}
        </SelectGroup>
      ))}
    </>
  )
  const select = (
    <Select<string | null, true>
      multiple
      items={[{ value: null, label: ALL }, ...flat]}
      // 一个都没选，勾就在「全部」上
      value={value.length ? value : [null]}
      onValueChange={(next) => {
        const all = value.length > 0 && next.includes(null)
        onChange(all ? [] : next.filter((v) => v !== null))
      }}
      disabled={disabled}
      {...holding}
    >
      <SelectPrimitive.Trigger
        ref={trigger}
        render={<Button variant="outline" size="sm" />}
        aria-label={words ? `${name}：${words}` : name}
        data-pick
        data-action-id={`${actionId}.open`}
        data-user-content
      >
        {words ? (
          <>
            <Scope>{name}</Scope>
            <span data-slot="pick-value">
              {chosen.length > NAMED ? (
                <Clip full={words}>{String(chosen.length)}</Clip>
              ) : (
                <Hint
                  tip={words}
                  when={cut}
                  render={<span className="block min-w-0 truncate" />}
                >
                  {chosen.map((o, i) => (
                    <Fragment key={o.value}>
                      {i > 0 && "、"}
                      {o.mark && <span data-slot="pick-mark">{o.mark}</span>}
                      {o.label}
                    </Fragment>
                  ))}
                </Hint>
              )}
            </span>
          </>
        ) : (
          <>
            <AddFilterIcon />
            {name}
          </>
        )}
      </SelectPrimitive.Trigger>
      <PickMenu {...{ searchable, name, actionId }}>{menu}</PickMenu>
    </Select>
  )
  return (
    <div data-slot="filter-pick" data-filter data-filled={words ? "" : undefined}>
      {searchable ? (
        <SelectPrimitive.FilterProvider autoHighlight>
          {select}
        </SelectPrimitive.FilterProvider>
      ) : (
        select
      )}
      {words && (
        <IconTip name={`清掉${name}`}>
          <Button
            variant="ghost"
            size="icon-xs"
            data-action-id={`${actionId}.clear`}
            disabled={disabled}
            onClick={() => {
              onChange([])
              // × 跟着没了，焦点留在这个筛选上
              trigger.current?.focus()
            }}
          >
            <XIcon />
          </Button>
        </IconTip>
      )}
    </div>
  )
}

/** 只有「有」和「没有」的筛选：一个键，点一下只看有的，再点取消 */
export const FilterToggle = ({
  name,
  icon: Icon,
  tone,
  value,
  onChange,
  disabled,
  actionId = "filter",
}: {
  name: string
  icon: LucideIcon
  /** 按下时图标的色 */
  tone?: Tone
  value: boolean
  onChange: (next: boolean) => void
  disabled?: boolean
  /** 键的编号的第一段 */
  actionId?: string
}) => (
  <Button
    variant="outline"
    size="sm"
    data-filter
    data-action-id={`${actionId}.toggle`}
    aria-pressed={value}
    disabled={disabled}
    onClick={() => onChange(!value)}
  >
    <Icon data-tone={value ? tone : undefined} />
    {name}
  </Button>
)

/** 「筛选」键里收了哪些：0 没有，1 没选的，2 连已选的，3 连时间 */
type Packed = 0 | 1 | 2 | 3
type Fold = {
  packed: Packed
  /** 搜索收成图标 */
  search: boolean
  /** 分段的字只留色点和数 */
  words: boolean
  /** 右边的动作收进「更多」 */
  keys: boolean
  /** 分段在自己那一格里横着滑 */
  slide: boolean
}
const OPEN: Fold = {
  packed: 0,
  search: false,
  words: false,
  keys: false,
  slide: false,
}

/** 顶栏里的一个筛选 */
type Pick = {
  key: string
  node: ReactElement
  /** 收到第几步轮到它 */
  goes: Exclude<Packed, 0>
}
const isFilled = (value: unknown) =>
  Array.isArray(value) ? value.length > 0 : value === true

/** 顶栏里相邻两件隔 8，分隔线连左右外边 9 */
const GAP = 8
const LINE = 9
/** 收成图标的搜索、「更多」、「筛选」 */
const ICON_KEY = 28
/** 带计数的筛选键 */
const PICKS_KEY = 56

/** 量一遍放不放得下，不够就照 steps 的次序一步一步收。搜索先收到最窄（样子在主题里），没在搜、正在搜各算一种。
    筛选按钮的宽跟着值走，值一变（at）就先全摊开量一遍再收，都在画出来之前 */
function useFold(
  picks: Pick[],
  at: string,
  search: boolean,
  acts: boolean,
  typing: boolean
) {
  const box = useRef<HTMLDivElement>(null)
  const tabs = useRef<HTMLDivElement>(null)
  /** 竖分隔和它后面的键；没有键的页没有这一段 */
  const keys = useRef<HTMLDivElement>(null)
  /** 分段的字都写出来时多宽 */
  const wide = useRef(0)
  /** 每个筛选摊开时多宽，收着的照收之前的算 */
  const pickWide = useRef(new Map<string, number>())
  /** 右边的动作摊开时多宽 */
  const keysWide = useRef(0)
  const [state, setState] = useState({ at: "", idle: OPEN, typing: OPEN })
  const now = typing ? state.typing : state.idle
  const settled = state.at === at
  const fold = settled ? now : { ...now, packed: 0 as const }
  const { packed, keys: tucked } = fold
  const latest = useRef(picks)
  latest.current = picks

  useLayoutEffect(() => {
    const el = box.current!
    const searchMin = Number.parseFloat(
      getComputedStyle(el).getPropertyValue("--search-min")
    )
    const shown = [...el.querySelectorAll<HTMLElement>(":scope > [data-filter]")]
    const out = latest.current.filter((pick) => pick.goes > packed)

    function read() {
      shown.forEach((one, i) =>
        pickWide.current.set(out[i].key, one.offsetWidth)
      )
      if (keys.current) keysWide.current = keys.current.offsetWidth
      const list = tabs.current?.firstElementChild as HTMLElement | null
      const words = [...(list?.querySelectorAll("[data-word]") ?? [])]
      const spare = words.reduce((sum, word) => sum + word.scrollWidth + GAP, 0)
      const bare = !!list?.querySelector("[data-bare]")
      const width = (list?.offsetWidth ?? 0) + (bare ? spare : 0)
      // 收着时照藏起来的字推，差一两个像素是取整，不当真，免得来回跳
      if (!bare || Math.abs(width - wide.current) > 4) wide.current = width

      const goes = (step: Packed) =>
        latest.current.some((pick) => pick.goes === step)
      const needs = (f: Fold) => {
        const inside = latest.current.filter((pick) => pick.goes <= f.packed)
        const parts = [
          ...(tabs.current ? [wide.current - (f.words ? spare : 0)] : []),
          ...latest.current
            .filter((pick) => pick.goes > f.packed)
            .map((pick) => pickWide.current.get(pick.key) ?? 0),
          ...(inside.length
            ? [inside.some((pick) => pick.goes === 2) ? PICKS_KEY : ICON_KEY]
            : []),
          ...(search ? [f.search ? ICON_KEY : searchMin] : []),
          ...(acts ? [LINE, f.keys ? ICON_KEY : keysWide.current] : []),
        ]
        return parts.reduce((sum, part) => sum + part + GAP, -GAP)
      }
      // 一件都不收成键要多宽，抽屉照它定并排还是盖住
      const full = String(needs(OPEN))
      if (el.dataset.room !== full) el.dataset.room = full

      const foldFor = (typing: boolean) => {
        const steps: (false | Partial<Fold>)[] = [
          goes(1) && { packed: 1 },
          search && !typing && { search: true },
          spare > 0 && { words: true },
          goes(2) && { packed: 2 },
          acts && keysWide.current > ICON_KEY && { keys: true },
          goes(3) && { packed: 3 },
          { slide: true },
        ]
        let f = OPEN
        for (const step of steps)
          if (step && el.clientWidth < needs(f)) f = { ...f, ...step }
        return f
      }
      return { at, idle: foldFor(false), typing: foldFor(true) }
    }

    let last = ""
    function changed() {
      const next = read()
      const key = JSON.stringify(next)
      if (key === last) return null
      last = key
      return next
    }
    setState(changed()!)
    const watch = new ResizeObserver(() => {
      const next = changed()
      // 当帧就换好，不先画一帧放不下的
      if (next) flushSync(() => setState(next))
    })
    const list = tabs.current?.firstElementChild
    for (const part of [el, list, keys.current, ...shown])
      if (part) watch.observe(part)
    return () => watch.disconnect()
  }, [at, search, acts, packed, tucked])

  return { box, tabs, keys, fold, settled }
}

type Range<Id extends string> = {
  /** 读屏念的名字 */
  label: string
  value: Id
  onChange: (next: Id) => void
  items: {
    /** 也是这一段的编号的最后一段，写小写英文 */
    id: Id
    name: string
    /** 前面的色点；没有色点的放不下时也写着字 */
    tone?: State
    /** 还没取到是 undefined */
    /** loading 是还在取，画灰条；undefined 是没取到，写「—」 */
    count: number | "loading" | undefined
  }[]
}

function RangeTabs<Id extends string>({
  range,
  short,
  slide,
  disabled,
  actionId,
  ref,
}: {
  range: Range<Id>
  short: boolean
  slide: boolean
  disabled: boolean
  actionId: string
  ref: RefObject<HTMLDivElement | null>
}) {
  // 横着滑时，选中的那一段总在看得见的地方
  useEffect(() => {
    if (!slide) return
    ref.current
      ?.querySelector("[role=tab][data-active]")
      ?.scrollIntoView({ block: "nearest", inline: "center" })
  }, [ref, slide, range.value])
  return (
    <Tabs
      ref={ref}
      data-slide={slide || undefined}
      value={range.value}
      onValueChange={range.onChange}
    >
      <TabsList aria-label={range.label} className="relative">
        {/* 选中的那块白底：一块，换选中时滑过去；键自己不再画底 */}
        <TabsPrimitive.Indicator
          data-slot="tabs-indicator"
          className="absolute top-(--active-tab-top) left-0 h-(--active-tab-height) w-(--active-tab-width) translate-x-(--active-tab-left) rounded-sm bg-raised shadow-[0_1.4px_1px_rgb(0_0_0/0.06),0_0_1px_rgb(0_0_0/0.25)] transition-[translate,width] motion-reduce:transition-none"
        />
        {range.items.map(({ id, name, tone, count }) => {
          const bare = short && !!tone
          return (
            <TabsTrigger
              key={id}
              value={id}
              disabled={disabled}
              data-action-id={`${actionId}.tab.${id}`}
              className="bg-transparent! shadow-none! transition-colors"
            >
              <Tooltip disabled={!bare}>
                <TooltipTrigger render={<span />} data-slot="tab-words">
                  {tone && <Dot tone={tone} />}
                  <span
                    data-word={tone && ""}
                    data-bare={bare || undefined}
                    className={bare ? "sr-only" : undefined}
                  >
                    {name}
                  </span>
                  <span data-slot="tab-count">
                    {count === "loading" ? (
                      <None is="loading" className="w-4" />
                    ) : count === undefined ? (
                      "—"
                    ) : (
                      <Num>{count}</Num>
                    )}
                  </span>
                </TooltipTrigger>
                <TooltipContent>{name}</TooltipContent>
              </Tooltip>
            </TabsTrigger>
          )
        })}
      </TabsList>
    </Tabs>
  )
}

/** 按 / 跳到搜索框。正在打字、开着对话框、这一页正在淡出时不跳 */
function useSlash(input: RefObject<HTMLInputElement | null>) {
  useEffect(() => {
    function jump(e: KeyboardEvent) {
      if (e.key !== "/" || e.metaKey || e.ctrlKey || e.altKey) return
      if (e.defaultPrevented || e.isComposing) return
      const at = e.target as HTMLElement
      const typing =
        "input, textarea, select, [contenteditable], [role=listbox], [role=menu]"
      if (at.closest(typing)) return
      const el = input.current
      if (!el || el.disabled || el.closest("[inert], [aria-hidden=true]")) return
      e.preventDefault()
      el.focus()
      el.select()
    }
    window.addEventListener("keydown", jump)
    return () => window.removeEventListener("keydown", jump)
  }, [input])
}

/** 主区最上面那一层：页名、带数的分段、时间、筛选、搜索，竖分隔后面是这一页的动作，主按钮在最右。
    放不下时依次收：没选的筛选进一个「筛选」键，搜索成图标，分段的字只留色点和数，选了的筛选也进「筛选」，动作进「更多」，
    最后才是时间；再窄分段自己横着滑，总是一行 */
export function TopBar<Id extends string = never>({
  icon: Icon,
  name,
  range,
  search,
  time,
  picks = [],
  disabled = false,
  actionId = "topbar",
  children,
}: {
  icon: LucideIcon
  name: string
  /** 带数的分段；没有就不写 */
  range?: Range<Id>
  search?: { label: string; value: string; onChange: (next: string) => void }
  /** 时间，用 DateRange：排在筛选最前，最后才收 */
  time?: ReactElement
  /** 筛选，用 FilterPick、FilterToggle，每个写 key。选没选看它们自己的 value */
  picks?: ReactElement<{ value: string[] | boolean }>[]
  /** 数据还没取到 */
  disabled?: boolean
  /** 顶栏自己的键的编号的第一段 */
  actionId?: string
  /** 竖分隔后面的键；这一页没有动作就不写 */
  children?: ReactNode
}) {
  const [searching, setSearching] = useState(false)
  const typing = searching || !!search?.value
  // 有菜单开着时，谁算选了的停在打开那一刻：正点着的筛选不会半路换地方
  const [holds, hold] = useReducer((n: number, by: 1 | -1) => n + by, 0)
  const [listing, setListing] = useState(false)
  const next = picks.map((pick) => (isFilled(pick.props.value) ? "2" : "1")).join("")
  const at = picks.map((pick) => `${pick.key}=${pick.props.value}`).join("|")
  const [held, setHeld] = useState({ goes: next, at })
  const still =
    (holds > 0 || listing) && held.goes.length === picks.length
  if (!still && (held.goes !== next || held.at !== at))
    setHeld({ goes: next, at })
  const goes = still ? held.goes : next
  const items: Pick[] = [
    ...(time ? [{ key: "time", node: time, goes: 3 as const }] : []),
    ...picks.map((node, i) => ({
      key: String(node.key),
      node,
      goes: goes[i] === "2" ? (2 as const) : (1 as const),
    })),
  ]
  const { box, tabs, keys, fold, settled } = useFold(
    items,
    still ? held.at : at,
    !!search,
    !!children,
    typing
  )
  const inside = items.filter((one) => one.goes <= fold.packed)
  const chosen = inside.filter((one) => one.goes === 2).length
  // 「筛选」键收走了，它的浮层也就没了
  if (listing && !inside.length) setListing(false)
  const input = useRef<HTMLInputElement>(null)
  const key = useRef<HTMLButtonElement>(null)
  const more = useRef<HTMLButtonElement>(null)
  /** 按着的这一下：listen 管着听它什么时候完，owed 是完了还欠着一次收 */
  const pressing = useRef<{ listen: AbortController; owed: boolean } | null>(
    null
  )
  const picking = useRef(false)
  useSlash(input)
  useEffect(
    () => () => {
      pressing.current?.listen.abort()
      pressing.current = null
    },
    []
  )

  /** 焦点最后落在顶栏的哪个件上 */
  const last = useRef<HTMLElement>(null)
  // 有焦点的筛选换了地方（收进去、放出来）会重新挂一遍，焦点接到「筛选」键或第一个筛选上
  useLayoutEffect(() => {
    if (!settled || !last.current || last.current.isConnected) return
    last.current = null
    if (document.activeElement !== document.body) return
    const first = box.current?.querySelector<HTMLElement>("[data-pick]")
    ;(key.current ?? first)?.focus()
  }, [box, fold.packed, settled])

  // 触屏上按下再拖动，浏览器接过去滚动，只报 pointercancel，不会再有松手
  function press() {
    const owed = !!pressing.current?.owed
    pressing.current?.listen.abort()
    const now = { listen: new AbortController(), owed }
    const done = () => {
      now.listen.abort()
      pressing.current = null
      if (now.owed) setTimeout(settle)
    }
    for (const type of ["pointerup", "pointercancel"])
      window.addEventListener(type, done, { signal: now.listen.signal })
    pressing.current = now
  }

  function settle() {
    const at = document.activeElement
    if (picking.current || (at && at === input.current)) return
    if (at && (at === key.current || at === more.current)) return
    setSearching(false)
  }

  // 焦点落定了再收；按着键时等这一下点完，不然键从指针底下挪走，点不中
  const leave = () => {
    if (pressing.current) pressing.current.owed = true
    else setTimeout(settle)
  }

  return (
    <Holding value={hold}>
      <header data-slot="topbar">
        <IconTip name="展开侧栏" side="bottom">
          <SidebarTrigger
            data-slot="sidebar-trigger"
            data-action-id={`${actionId}.sidebar`}
            className="transition-colors md:hidden"
          />
        </IconTip>
        <Icon />
        <h1>{name}</h1>
        <div
          ref={box}
          data-slot="topbar-tools"
          className={cn(!range && "justify-end")}
          onPointerDownCapture={press}
          onFocusCapture={(e) => {
            // 浮层里的焦点也冒到这里，只记顶栏自己的件
            if (e.currentTarget.contains(e.target)) last.current = e.target
          }}
        >
          {range && (
            <RangeTabs
              ref={tabs}
              range={range}
              short={fold.words}
              slide={fold.slide}
              disabled={disabled}
              actionId={actionId}
            />
          )}

          {items
            .filter((one) => one.goes > fold.packed)
            .map((one) => (
              <Fragment key={one.key}>{one.node}</Fragment>
            ))}

          {inside.length > 0 && (
            <Popover
              onOpenChange={(open) => {
                picking.current = open
                if (open) setListing(true)
              }}
              onOpenChangeComplete={(open) => {
                if (open) return
                setListing(false)
                leave()
              }}
            >
              <IconTip name="筛选">
                <PopoverTrigger
                  render={
                    <Button
                      ref={key}
                      data-action-id={`${actionId}.filters`}
                      variant="outline"
                      size={chosen > 0 ? "sm" : "icon-sm"}
                      disabled={disabled}
                      onBlur={leave}
                    />
                  }
                >
                  <FilterIcon />
                  {chosen > 0 && <Badge variant="secondary">{chosen}</Badge>}
                </PopoverTrigger>
              </IconTip>
              <PopoverContent
                align="end"
                className="w-auto max-w-(--available-width)"
              >
                {inside.map((one) => (
                  <Fragment key={one.key}>{one.node}</Fragment>
                ))}
              </PopoverContent>
            </Popover>
          )}

          {search && (
            <IconTip name={search.label} disabled={!fold.search}>
              <InputGroup
                data-slot="input-group"
                data-search={fold.search ? "folded" : fold.words ? "tight" : "open"}
                data-searching={searching || undefined}
                className="bg-background"
              >
                <InputGroupAddon
                  className={fold.search ? "w-full p-0" : undefined}
                >
                  <SearchIcon />
                </InputGroupAddon>
                {/* 收着时输入框透明地盖满图标键，点到、按 Tab 到都是聚焦它，聚焦就展开 */}
                <InputGroupInput
                  ref={input}
                  data-action-id={`${actionId}.search`}
                  aria-label={search.label}
                  aria-keyshortcuts="/"
                  placeholder={search.label}
                  className={
                    fold.search
                      ? "absolute inset-0 cursor-pointer p-0 opacity-0"
                      : undefined
                  }
                  value={search.value}
                  onChange={(e) => search.onChange(e.target.value)}
                  onFocus={() => setSearching(true)}
                  onBlur={leave}
                  disabled={disabled}
                />
              </InputGroup>
            </IconTip>
          )}

          {children && (
            <>
              <Separator
                orientation="vertical"
                className="mx-1 h-4 self-center!"
              />
              {fold.keys ? (
                <Popover
                  onOpenChange={(open) => (picking.current = open)}
                  onOpenChangeComplete={(open) => !open && leave()}
                >
                  <IconTip name="更多">
                    <PopoverTrigger
                      render={
                        <Button
                          ref={more}
                          data-action-id={`${actionId}.more`}
                          variant="outline"
                          size="icon-sm"
                          onBlur={leave}
                        />
                      }
                    >
                      <MoreIcon />
                    </PopoverTrigger>
                  </IconTip>
                  <PopoverContent
                    align="end"
                    className="w-auto max-w-(--available-width) flex-row items-center gap-2"
                  >
                    {children}
                  </PopoverContent>
                </Popover>
              ) : (
                <div ref={keys} data-slot="topbar-keys">
                  {children}
                </div>
              )}
            </>
          )}
        </div>
      </header>
    </Holding>
  )
}
