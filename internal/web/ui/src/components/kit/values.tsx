import {
  createContext,
  useContext,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type CSSProperties,
  type KeyboardEvent,
  type ReactElement,
  type ReactNode,
  type SyntheticEvent,
} from "react"

import {
  AlertIcon,
  InboxIcon,
  LoadingIcon,
  MailIcon,
  OrgIcon,
  RefreshIcon,
  type LucideIcon,
} from "@/components/kit/icons"
import { Avatar, AvatarFallback } from "@/components/ui/avatar"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "@/components/ui/popover"
import { Skeleton } from "@/components/ui/skeleton"
import {
  TooltipContent,
  TooltipTrigger,
} from "@/components/ui/tooltip"
import { cn } from "cn"

import { IconTip, Tip, useTipSpot } from "@/components/kit/icon-key"

/* 每种值一个件。页面只给值，长相和颜色在主题里（design/值.md） */

/** 悬停出一行字，会盖住能点的东西就换地方。render 是触发它的件 */
export function Hint({
  tip,
  delay,
  when,
  render,
  children,
}: {
  tip: ReactNode
  /** 停多久才出，不写是马上 */
  delay?: number
  /** 这一刻该不该出，不写是总出 */
  when?: (el: HTMLElement) => boolean
  render: ReactElement
  children?: ReactNode
}) {
  const { from, at } = useTipSpot()
  const [open, setOpen] = useState(false)
  return (
    <Tip
      open={open}
      onOpenChange={(next) =>
        setOpen(next && (!when || (!!from.current && when(from.current))))
      }
    >
      <TooltipTrigger ref={from} delay={delay} render={render}>
        {children}
      </TooltipTrigger>
      <TooltipContent
        {...at}
        data-user-content
        className="tabular-nums"
      >
        {tip}
      </TooltipContent>
    </Tip>
  )
}

/** 这一行真被截了 */
export const cut = (el: HTMLElement) => el.scrollWidth > el.clientWidth

/** 行自己会用的键：回车、空格开抽屉，左右展开收起 */
const ROW_KEYS = ["Enter", " ", "ArrowLeft", "ArrowRight"]
/** 行里、签里自己的键和浮层：点击和行会用的键不冒到行上，不然抽屉跟着开。别的键放过去：Esc 关抽屉、上下换条 */
export const HELD = {
  onClick: (e: SyntheticEvent) => e.stopPropagation(),
  onKeyDown: (e: KeyboardEvent) =>
    ROW_KEYS.includes(e.key) && e.stopPropagation(),
}

/** 一行放不下出省略号，真被截了悬停才出全文。给了 href 是能点的链接（邮箱、网址）：蓝字，点它不开抽屉 */
export const Clip = ({
  children,
  className,
  full,
  href,
  actionId = "link",
}: {
  children: string
  className?: string
  /** 全文和写出来的不一样时给，这时悬停总是出 */
  full?: string
  href?: string
  /** 链接的编号的第一段 */
  actionId?: string
}) => (
  <Hint
    tip={full ?? children}
    when={full ? undefined : cut}
    render={
      href ? (
        <a
          data-slot="link"
          data-action-id={`${actionId}.open`}
          href={href}
          // 只有字那么宽能点：右边空着的地方照样点开这一行
          className={cn("block w-fit max-w-full min-w-0 truncate", className)}
          {...(/^https?:/.test(href) && { target: "_blank", rel: "noreferrer" })}
          {...HELD}
        />
      ) : (
        <span className={cn("block min-w-0 truncate", className)} />
      )
    }
  >
    {children}
  </Hint>
)

/** 没取到、没做成：红叹号，能重试的旁边一个刷新键。原因悬停看，say 是符号说不清、要写出来的 */
export const Failed = ({
  why = "没取到",
  say,
  onRetry,
  actionId = "failed",
}: {
  why?: string
  say?: boolean
  /** 放在键里时不给：键里不能再套键 */
  onRetry?: () => void
  /** 重试键的编号的第一段 */
  actionId?: string
}) => (
  <span className="inline-flex shrink-0 items-center gap-1 whitespace-nowrap">
    <Hint
      tip={why}
      when={say ? () => false : undefined}
      render={
        // relative：给读屏的字是绝对定位的，圈在这里，不漏到外面的滚动区去
        <span className="relative inline-flex items-center gap-1 text-destructive" />
      }
    >
      <AlertIcon className="size-4 shrink-0" aria-hidden />
      <span className={say ? undefined : "sr-only"}>{why}</span>
    </Hint>
    {onRetry && (
      <span {...HELD}>
        <IconTip name="重试">
          <Button
            variant="ghost"
            size="icon-xs"
            aria-label="重试"
            data-action-id={`${actionId}.retry`}
            onClick={onRetry}
          >
            <RefreshIcon className="size-3.5" />
          </Button>
        </IconTip>
      </span>
    )}
  </span>
)

/** 没有值，四种各写各的。数就是 0 的不走这里，照写 0 */
export type Missing =
  /** 取到了，这一项本来就没有 */
  | { is?: "none" }
  /** 还在取；className 给灰条的宽 */
  | { is: "loading"; className?: string }
  /** 没取到。有旧值就写旧值，不用它；整块都没取到时只在那一块报一次 */
  | { is: "error"; why?: string; onRetry?: () => void; actionId?: string }
  /** 还没测过 */
  | { is: "untested" }

export function None(of: Missing) {
  switch (of.is) {
    case "loading":
      return <Words className={cn("w-8", of.className)} />
    case "error":
      return <Failed why={of.why} onRetry={of.onRetry} actionId={of.actionId} />
    case "untested":
      return <span className="text-faint-foreground">待测</span>
    default:
      return <span className="text-faint-foreground">—</span>
  }
}

/** 一行上正在做的事：等结果时转圈，没做成写原因、能重试 */
export type Task =
  { is: "doing"; name: string } | { is: "failed"; why: string; onRetry: () => void }

/** 放在这一行的名字后面，和状态签一个位置 */
export const Doing = ({
  of,
  actionId,
}: {
  of: Task
  /** 重试键的编号的第一段 */
  actionId?: string
}) =>
  of.is === "failed" ? (
    <Failed say why={of.why} onRetry={of.onRetry} actionId={actionId} />
  ) : (
    <LoadingIcon
      role="status"
      aria-label={of.name}
      className="animate-spin"
    />
  )

/** 前后两个数里一样的头尾，和中间变了的那几位 */
function changed(from: string, to: string) {
  const [a, b] = [[...from], [...to]]
  const most = Math.min(a.length, b.length)
  let head = 0
  while (head < most && a[head] === b[head]) head++
  let tail = 0
  while (tail < most - head && a.at(-1 - tail) === b.at(-1 - tail)) tail++
  const middle = (all: string[]) => all.slice(head, all.length - tail).join("")
  return {
    head: b.slice(0, head).join(""),
    old: middle(a),
    fresh: middle(b),
    tail: b.slice(b.length - tail).join(""),
  }
}

const SWAP = "inline-block transition-[opacity,translate]"

/** 同一个数两次换之间至少隔多久，毫秒：一秒最多换 4 次 */
const NUM_GAP = 250

/** 这里面的数说的是哪一条。换了一条就不是同一个数，当场换，不攒 */
export const NumOf = createContext<string | number>("")

/** 会变的数。变了只换变的那几位：旧的往上淡出，新的从下淡入，宽跟着过渡；第一次出来时不动。变得太勤就攒着，隔够了再换成那时的值 */
export function Num({ children }: { children: string | number }) {
  const text = String(children)
  const of = useContext(NumOf)
  const box = useRef<HTMLSpanElement>(null)
  const [swap, setSwap] = useState({ from: text, to: text, of, at: -Infinity })
  const [, look] = useState(0)
  const left =
    text === swap.to || of !== swap.of
      ? 0
      : swap.at + NUM_GAP - performance.now()
  const held = left > 0
  if (text !== swap.to && !held)
    setSwap({ from: swap.to, to: text, of, at: performance.now() })
  else if (of !== swap.of) setSwap({ ...swap, of })
  useEffect(() => {
    if (!held) return
    const timer = setTimeout(() => look((n) => n + 1), left)
    return () => clearTimeout(timer)
  })
  const still = swap.from === swap.to
  const { head, old, fresh, tail } = changed(swap.from, swap.to)

  useLayoutEffect(() => {
    const el = box.current!
    const [before, after] = el.querySelectorAll("[data-swap] > span")
    if (!before || !after || calm()) return
    const width = el.getBoundingClientRect().width
    const more =
      before.getBoundingClientRect().width - after.getBoundingClientRect().width
    if (!width || Math.abs(more) < 0.5) return
    const { transitionDuration, transitionTimingFunction } = getComputedStyle(el)
    const moving = el.animate(
      [{ width: `${width + more}px` }, { width: `${width}px` }],
      {
        duration: Number.parseFloat(transitionDuration) * 1000,
        easing: transitionTimingFunction,
      }
    )
    return () => moving.cancel()
  }, [swap])

  return (
    <span
      ref={box}
      data-held={held ? text : undefined}
      className="inline-block whitespace-pre tabular-nums transition-[width]"
    >
      {still ? (
        swap.to
      ) : (
        <>
          {head}
          <span
            key={`${swap.from} ${swap.to}`}
            data-swap
            className="relative inline-block"
          >
            <span
              aria-hidden
              className={cn(
                SWAP,
                "absolute top-0 left-0 opacity-0 motion-safe:-translate-y-1 starting:translate-y-0 starting:opacity-100"
              )}
              // 旧的淡完就拿走，换回一段普通的字
              onTransitionEnd={() =>
                setSwap((now) => (now === swap ? { ...now, from: now.to } : now))
              }
            >
              {old}
            </span>
            <span
              className={cn(
                SWAP,
                "starting:opacity-0 motion-safe:starting:translate-y-1"
              )}
            >
              {fresh}
            </span>
          </span>
          {tail}
        </>
      )}
    </span>
  )
}

/** 一处看得见的字。数字件正在换的那几位，旧的那一份标了 aria-hidden，不算；攒着没换的，算要换成的那个 */
export function shown(cell: Element) {
  if (!cell.querySelector("[aria-hidden], [data-held]"))
    return cell.textContent ?? ""
  let text = ""
  let last: Element | null = null
  const walk = document.createTreeWalker(cell, NodeFilter.SHOW_TEXT)
  for (let node = walk.nextNode(); node; node = walk.nextNode()) {
    const held = node.parentElement!.closest("[data-held]")
    if (held) {
      if (held !== last) text += held.getAttribute("data-held")
      last = held
    } else if (!node.parentElement!.closest("[aria-hidden]"))
      text += node.nodeValue
  }
  return text
}

/** 系统开了减少动效：不挪，只淡 */
export const calm = () =>
  matchMedia("(prefers-reduced-motion: reduce)").matches

/** 一格里放不下的几个：写「+几」，悬停列出是哪几个 */
export const More = ({ of }: { of: string[] }) => (
  <Hint
    tip={
      <span className="flex flex-col">
        {of.map((name) => (
          <span key={name}>{name}</span>
        ))}
      </span>
    }
    render={<span className="shrink-0 text-muted-foreground" />}
  >
    +{of.length}
  </Hint>
)

/** 左右一对，隔 8：图标加字、数加条 */
export const Pair = ({ children }: { children: ReactNode }) => (
  <span data-slot="pair">{children}</span>
)

/** 状态的四种色 */
export type State = "success" | "pending" | "destructive" | "neutral"
/** 分类签从冷色里取；绿、橙、红留给状态 */
const TAG_TONES = ["violet", "info", "cyan", "pink"] as const
export type Tone = State | (typeof TAG_TONES)[number]

/** 按名单里的次序分色，同一个值到哪都是同一种；不在名单里的是中性灰 */
export function toneIn(names: readonly string[], name: string): Tone {
  const at = names.indexOf(name)
  return at < 0 ? "neutral" : TAG_TONES[at % TAG_TONES.length]
}

/** 状态点。放在签里时不写 tone，跟签的色 */
export const Dot = ({ tone }: { tone?: Tone }) => (
  <i data-slot="dot" data-tone={tone} />
)

type OneTag = { tone: Tone; dot?: boolean; children: string }
/** 一格里的几枚：name 是字 */
type SomeTags = { of: { name: string; tone: Tone }[] }

/** 分类签；带 dot 的是状态签。给 of 是一格里并排几枚：最多三枚，放不下的整枚收成「+几」，悬停列出收了哪几枚 */
export const Tag = (tag: OneTag | SomeTags) =>
  "of" in tag ? <TagRow of={tag.of} /> : <TagOne {...tag} />

const TagOne = ({ tone, dot, children }: OneTag) => (
  <Badge variant="outline" data-tone={tone} className="max-w-full transition-colors">
    {dot && <Dot />}
    <Clip>{children}</Clip>
  </Badge>
)

/** 一格里并排的最多几个，再多的收成「+几」 */
const TOP = 3

function TagRow({ of }: SomeTags) {
  const box = useRef<HTMLSpanElement>(null)
  const key = of.map(({ name }) => name).join("\n")
  /** 放得下几枚。先全画出来量一遍宽，窄了再收，同一帧里做完 */
  const [fit, setFit] = useState({ key, count: TOP })
  if (fit.key !== key) setFit({ key, count: TOP })
  const widths = useRef({ key: "", ends: [] as number[], more: 0 })

  useLayoutEffect(() => {
    const el = box.current
    if (!el) return
    if (widths.current.key !== key) {
      const left = el.getBoundingClientRect().left
      const tags = [...el.querySelectorAll('[data-slot="badge"]')]
      widths.current = {
        key,
        ends: tags.map((tag) => tag.getBoundingClientRect().right - left),
        more: MORE_ROOM,
      }
    }
    const { ends, more } = widths.current
    const settle = () => {
      const room = el.clientWidth
      if (!room) return
      let count = ends.length
      // 收了的要给「+几」留地方；最窄也留一枚
      while (
        count > 1 &&
        ends[count - 1] + (count < of.length ? more : 0) > room + 0.5
      )
        count--
      setFit((now) => (now.key === key && now.count === count ? now : { key, count }))
    }
    settle()
    const watch = new ResizeObserver(settle)
    watch.observe(el)
    return () => watch.disconnect()
  }, [key, of.length])

  if (!of.length) return <None />
  const rest = of.slice(Math.min(fit.count, TOP))
  return (
    <span ref={box} data-slot="tags">
      {of.slice(0, Math.min(fit.count, TOP)).map(({ name, tone }) => (
        <TagOne key={name} tone={tone}>
          {name}
        </TagOne>
      ))}
      {rest.length > 0 && <More of={rest.map(({ name }) => name)} />}
    </span>
  )
}
/** 「+几」连它前面的缝要多宽 */
const MORE_ROOM = 24

const FACES = ["violet", "info", "orange", "success", "pending", "destructive"]

function faceOf(seed: string) {
  let sum = 0
  for (const c of seed) sum = (sum * 31 + c.charCodeAt(0)) >>> 0
  return FACES[sum % FACES.length]
}

type OneFace = {
  /** 认人的那个值，比如邮箱 */
  seed: string
  pending?: boolean
  size?: "sm" | "lg"
}
/** 几个人叠着放 */
type SomeFaces = { of: { seed: string; name: string; pending?: boolean }[] }

/** 渐变球，不写字，同一个 seed 在哪都是同一种；还没加入的是虚线圈加信封。
    给 of 是几个人叠成一排：最多五个，再多的写「+几」，悬停列出全部的名字 */
export const Face = (face: OneFace | SomeFaces) =>
  "of" in face ? <FaceRow of={face.of} /> : <FaceOne {...face} />

/** 一叠最多几个头像 */
const FACE_TOP = 5

function FaceRow({ of }: SomeFaces) {
  if (!of.length) return <None />
  const rest = of.length - FACE_TOP
  return (
    <Hint
      tip={
        <span className="flex flex-col">
          {of.map(({ seed, name }) => (
            <span key={seed}>{name}</span>
          ))}
        </span>
      }
      render={
        <span
          data-slot="faces"
          role="img"
          aria-label={of.map(({ name }) => name).join("、")}
        />
      }
    >
      {of.slice(0, FACE_TOP).map(({ seed, pending }) => (
        <FaceOne key={seed} seed={seed} pending={pending} />
      ))}
      {rest > 0 && <span data-slot="faces-more">+{rest}</span>}
    </Hint>
  )
}

function FaceOne({ seed, pending, size = "sm" }: OneFace) {
  if (pending)
    return (
      <Avatar size={size} data-pending>
        <MailIcon />
      </Avatar>
    )
  return (
    <Avatar size={size} data-tone={faceOf(seed)}>
      <AvatarFallback />
    </Avatar>
  )
}

/** 表里的人：头像、名字，后面跟状态签；没有名字的只有头像和签 */
export const Person = ({
  seed,
  pending,
  name,
  children,
}: {
  seed: string
  pending?: boolean
  name: string | null
  /** 状态签 */
  children?: ReactNode
}) => (
  <span data-slot="pair" data-wide>
    <Face seed={seed} pending={pending} />
    <Pair>
      {name && <Clip className="text-foreground">{name}</Clip>}
      {children}
    </Pair>
  </span>
)

/** 浅色底、深色底各一张 */
export type Logo = { light: string; dark: string }

/** 组织的标；没有 logo 的统一放楼 */
export const Mark = ({ logo, size }: { logo?: Logo; size?: "lg" }) => (
  <span data-slot="mark" data-size={size} aria-hidden>
    {logo ? (
      <>
        <img src={logo.light} alt="" className="dark:hidden" />
        <img src={logo.dark} alt="" className="hidden dark:block" />
      </>
    ) : (
      <OrgIcon />
    )}
  </span>
)

/** 组织：标加名字。strong 是它当这一行的主体时 */
export const Org = ({
  name,
  logo,
  strong,
}: {
  name: string
  logo?: Logo
  strong?: boolean
}) => (
  <Pair>
    <Mark logo={logo} />
    <Clip className={strong ? "text-foreground" : undefined}>{name}</Clip>
  </Pair>
)

/** 枚举：小图标加字，每个值都是这一个件。写 tone 的是有自己标的分类，标按值分色 */
export const Kind = ({
  icon: Icon,
  tone,
  mark,
  children,
}: {
  icon: LucideIcon
  tone?: Tone
  /** 给了就站在图标那一格上，比如刚改完的存没存上；字不挪 */
  mark?: ReactNode
  children: string
}) => (
  <Pair>
    {mark ?? <Icon data-tone={tone} />}
    <Clip>{children}</Clip>
  </Pair>
)

export const count = (n: number) => n.toLocaleString("en-US")

/** 数。表里列定义写了 text 的，一列右边对齐 */
export const Figure = ({
  level,
  children,
}: {
  level?: Level
  children: ReactNode
}) => (
  <span data-slot="figure" data-level={level}>
    {typeof children === "string" ? <Num>{children}</Num> : children}
  </span>
)

/** 金额写成什么：取整到元，花了不到 1 元的不能写成 0 */
const yuan = (n: number) =>
  n > 0 && n < 1 ? { sign: "<¥", number: "1" } : { sign: "¥", number: count(Math.round(n)) }

/** 写到分：0 写 0.00，不到 1 分的写 <¥0.01 */
const fen = (n: number) =>
  n > 0 && n < 0.01
    ? { sign: "<¥", number: "0.01" }
    : {
        sign: "¥",
        number: n.toLocaleString("en-US", {
          minimumFractionDigits: 2,
          maximumFractionDigits: 2,
        }),
      }

export function moneyText(n: number) {
  const { sign, number } = yuan(n)
  return sign + number
}

/** 平时取整到元。each 是一笔一笔列出来的花费，一笔常常不到 1 元，写到分 */
export function Money({
  children,
  each,
}: {
  children: number
  each?: boolean
}) {
  const { sign, number } = (each ? fen : yuan)(children)
  return (
    <Figure>
      <span className="text-muted-foreground">{sign}</span>
      <Num>{number}</Num>
    </Figure>
  )
}

/** 要处理的有几笔：有才出橙签（收件箱加数），没有只写一个浅灰的 0，要处理的行一眼扫得出 */
export const TodoCount = ({ children }: { children: number }) =>
  children > 0 ? (
    <Badge
      variant="outline"
      data-tone="pending"
      className="transition-colors"
    >
      <InboxIcon />
      <Num>{count(children)}</Num>
    </Badge>
  ) : (
    <span className="text-faint-foreground tabular-nums">0</span>
  )

/** 上限超过这么多就不画刻度，只写数 */
const TICKS = 8

export const takenText = (taken: number, limit: number) => `${taken}/${limit}`

/** 几个里占了几个。bare 只写数，不画刻度 */
export const Taken = ({
  name,
  taken,
  limit,
  bare,
}: {
  bare?: boolean
  /** 读屏念的名字 */
  name: string
  taken: number
  limit: number
}) => (
  <Pair>
    <Figure>
      <Num>{taken}</Num>
      <span className="text-faint-foreground">
        /<Num>{limit}</Num>
      </span>
    </Figure>
    {!bare && limit <= TICKS && (
      <span
        data-slot="signal"
        data-full={taken >= limit || undefined}
        role="img"
        aria-label={`${name} ${taken} 个，最多 ${limit} 个`}
      >
        {Array.from({ length: limit }, (_, i) => (
          <i key={i} data-on={i < taken || undefined} />
        ))}
      </span>
    )}
  </Pair>
)

/** 用了多少、上限多少；没设上限是 null */
export type Spent = { used: number; limit: number | null }
export type Level = "warn" | "over"

const percentOf = (used: number, limit: number) =>
  Math.round((used / limit) * 100)

/** 到线的档：80 橙，100 红（design/值.md 的 meter） */
export function levelOf({ used, limit }: Spent): Level | undefined {
  if (limit === null) return
  const percent = percentOf(used, limit)
  if (percent >= 100) return "over"
  if (percent >= 80) return "warn"
}

function Meter({ name, used, limit }: Spent & { name: string }) {
  if (limit === null) return <span data-slot="meter" data-none aria-hidden />
  const percent = percentOf(used, limit)
  return (
    <span
      data-slot="meter"
      data-level={levelOf({ used, limit })}
      role="meter"
      aria-label={name}
      aria-valuemin={0}
      aria-valuemax={Math.max(100, percent)}
      aria-valuenow={percent}
      aria-valuetext={`已用 ${count(used)}，上限 ${count(limit)}，占 ${percent}%`}
      style={{ "--value": percent } as CSSProperties}
    />
  )
}

/** 用量对上限。表里只写已用的数，上限和百分数悬停看；full 是抽屉里，都写出来；
    share 是两个数在别处写过了，只画条、写百分数，悬停看两个数；没有上限的写「—」 */
export function Usage({
  name,
  of: { used, limit },
  full,
  share,
}: {
  /** 读屏念的名字 */
  name: string
  of: Spent
  full?: boolean
  share?: boolean
}) {
  const level = levelOf({ used, limit })
  if (full || share) {
    if (limit === null)
      return share ? <None /> : <Figure>{count(used)}</Figure>
    const bar = (
      <>
        <Meter name={name} used={used} limit={limit} />
        <span className={level ? undefined : "text-muted-foreground"}>
          <Figure level={level}>{percentOf(used, limit)}%</Figure>
        </span>
      </>
    )
    if (share)
      return (
        <Hint
          tip={`${count(used)} / ${count(limit)}`}
          render={<span data-slot="pair" />}
        >
          {bar}
        </Hint>
      )
    return (
      <Pair>
        <Figure>
          <span data-level={level}>{count(used)}</span>
          <span className="text-faint-foreground"> / {count(limit)}</span>
        </Figure>
        {bar}
      </Pair>
    )
  }
  const parts = (
    <>
      <Figure level={level}>{count(used)}</Figure>
      <Meter name={name} used={used} limit={limit} />
    </>
  )
  if (limit === null) return <Pair>{parts}</Pair>
  return (
    <Hint
      tip={`${count(used)} / ${count(limit)} · ${percentOf(used, limit)}%`}
      render={<span data-slot="pair" />}
    >
      {parts}
    </Hint>
  )
}

/** 这一行占上一级的几成。没有上限线，不换档 */
export function PartOf({
  name,
  part,
  whole,
  full,
  share,
}: {
  /** 读屏念的名字 */
  name: string
  part: number
  whole: number
  /** 抽屉里，百分数也写出来 */
  full?: boolean
  /** 数在别处写过了：只画条、写百分数 */
  share?: boolean
}) {
  const percent = whole ? Math.round((part / whole) * 100) : 0
  const parts = (
    <>
      {!share && <Figure>{count(part)}</Figure>}
      <span
        data-slot="meter"
        role="meter"
        aria-label={name}
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={percent}
        style={{ "--value": percent } as CSSProperties}
      />
    </>
  )
  if (full || share)
    return (
      <Pair>
        {parts}
        <span className="text-muted-foreground">
          <Figure>{percent}%</Figure>
        </span>
      </Pair>
    )
  return (
    <Hint tip={`${percent}%`} render={<span data-slot="pair" />}>
      {parts}
    </Hint>
  )
}

/** 一样东西占了多少 */
export type Slice = {
  id: string
  name: string
  icon: LucideIcon
  tone: Tone
  count: number
}

const sumOf = (slices: Slice[]) => slices.reduce((n, s) => n + s.count, 0)
/** 从多到少，0 的不算 */
export const ranked = (slices: Slice[]) =>
  slices.filter((s) => s.count > 0).toSorted((a, b) => b.count - a.count)

/** 前三样各占几成，其余收成「+几」；点开看全部，点它不开抽屉 */
export function TopSlices({
  title,
  of,
  actionId = "slices",
}: {
  title: string
  of: Slice[]
  /** 键的编号的第一段 */
  actionId?: string
}) {
  const all = ranked(of)
  const total = sumOf(all)
  if (!all.length) return <None />
  const shareOf = (s: Slice) => `${Math.round((s.count / total) * 100)}%`
  const rest = all.slice(TOP)
  return (
    <span {...HELD}>
      <Popover>
        <PopoverTrigger
          data-slot="top-slices"
          data-action-id={`${actionId}.open`}
          data-user-content
          aria-label={`${title}：${all.map((s) => `${s.name} ${shareOf(s)}`).join("、")}`}
        >
          {all.slice(0, TOP).map((s) => (
            <span key={s.id} data-slot="slice">
              <s.icon data-tone={s.tone} />
              {shareOf(s)}
            </span>
          ))}
          {rest.length > 0 && (
            <More of={rest.map((s) => `${s.name} ${shareOf(s)}`)} />
          )}
        </PopoverTrigger>
        <PopoverContent
          align="start"
          // 键悬停时灰底往外多 4，浮层和看得见的这块底对齐
          alignOffset={-4}
          data-user-content
          className="w-auto min-w-[calc(var(--anchor-width)+8px)]! gap-0 p-0"
        >
          <h3 data-slot="slices-head">
            <Clip>{title}</Clip>
            <span>{all.length}</span>
          </h3>
          <Slices of={all} />
        </PopoverContent>
      </Popover>
    </span>
  )
}

/** 全部几样：名字、次数、占比，一样一行。浮层和抽屉里都是它 */
export function Slices({ of }: { of: Slice[] }) {
  const all = ranked(of)
  const total = sumOf(all)
  return (
    <ul data-slot="slices">
      {all.map(({ id, name, icon, tone, count: n }) => (
        <li key={id}>
          <Kind icon={icon} tone={tone}>
            {name}
          </Kind>
          <span>{count(n)}</span>
          <span>{((n / total) * 100).toFixed(1)}%</span>
        </li>
      ))}
    </ul>
  )
}

/** 一格最多画这么多段，超了几段并一段 */
const BARS = 31

/** 从最近的一段往回并，最左一段可能不满 */
function bars(values: number[]) {
  const size = Math.ceil(values.length / BARS)
  if (size <= 1) return values
  const merged: number[] = []
  for (let end = values.length; end > 0; end -= size)
    merged.unshift(
      values.slice(Math.max(0, end - size), end).reduce((sum, n) => sum + n, 0)
    )
  return merged
}

/** 整列里最高的一段。照全部行算，筛选时柱子不变样 */
export const peakOf = (rows: number[][]) =>
  rows.reduce((peak, values) => Math.max(peak, ...bars(values)), 1)

/** 走势，一段一根，最右是最近的一段；of 是这一行的用量，颜色跟它的档 */
export function Trend({
  name,
  values,
  peak,
  of,
}: {
  /** 读屏念的名字 */
  name: string
  values: number[]
  peak: number
  of?: Spent
}) {
  const shown = bars(values)
  return (
    <span className="flex">
      <span
        data-slot="spark"
        data-level={of && levelOf(of)}
        role="img"
        aria-label={`${name}：${shown.join("、")}`}
      >
        {shown.map((n, i) => (
          <i
            key={i}
            data-zero={n === 0 || undefined}
            style={{ "--v": n / peak } as CSSProperties}
          />
        ))}
      </span>
    </span>
  )
}

const MINUTE = 60_000
const HOUR = 60 * MINUTE
const DAY = 24 * HOUR
const two = (n: number) => String(n).padStart(2, "0")

export function fullTime(at: number) {
  const d = new Date(at)
  return `${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())} ${two(d.getHours())}:${two(d.getMinutes())}`
}

export function shortTime(at: number, now: number) {
  const gap = now - at
  if (gap < MINUTE) return "now"
  if (gap < HOUR) return `${Math.floor(gap / MINUTE)}m`
  if (gap < DAY) return `${Math.floor(gap / HOUR)}h`
  return `${Math.floor(gap / DAY)}d`
}

/** 过去多久了，悬停看全 */
export const Ago = ({
  at,
  now,
  live,
  children,
}: {
  at: number
  now: number
  /** 此刻在线、在跑 */
  live?: boolean
  /** 时间后面的小图标 */
  children?: ReactNode
}) => (
  <span data-slot="ago">
    {live && <i data-slot="live" />}
    <Clip full={fullTime(at)}>{shortTime(at, now)}</Clip>
    {children}
  </span>
)

/* 加载时的灰块。一格一条：图标、点、小条和它旁边的字是一组，并成一条，从图标的左边画起；
   头像、签是自己成形的，照原样。占的地方是一行字高，画出来的条只有字身那么高，数据到了不挪 */
const Words = ({ className }: { className?: string }) => (
  <span data-slot="bone" className={cn("w-14", className)}>
    <Skeleton />
  </span>
)

export const Bone = {
  Text: Words,
  Person: () => (
    <span data-slot="pair" data-wide>
      <Skeleton className="size-5 rounded-full" />
      <Words className="w-24" />
    </span>
  ),
  /** 图标加字：组织、枚举 */
  Icon: ({ className }: { className?: string }) => (
    <Words className={cn("w-20", className)} />
  ),
  Tag: () => <Skeleton className="h-5 w-12 rounded-sm" />,
  Count: () => <Words className="w-4" />,
  /** 前几样各占几成 */
  Slices: () => <Words className="w-40" />,
  /** 数加小条 */
  Taken: () => <Words className="w-12" />,
  Usage: () => <Words className="w-26" />,
  /** bars 是要画几段 */
  Trend: ({ bars: length }: { bars: number }) => (
    <span className="relative flex">
      {/* 看不见的柱子只撑宽，数据到了列宽不变 */}
      <span data-slot="spark" className="invisible">
        {bars(Array(length).fill(0)).map((_, i) => (
          <i key={i} />
        ))}
      </span>
      <Skeleton className="absolute inset-0 rounded-sm" />
    </span>
  ),
  /** 一段话：前几行铺满，最后一行收短 */
  Prose: ({ lines = 3 }: { lines?: number }) => (
    <span data-slot="bone-prose" data-bones>
      {Array.from({ length: lines }, (_, i) => (
        <Words key={i} className={i < lines - 1 ? "w-full" : "w-2/5"} />
      ))}
    </span>
  ),
  /** 全部几样，和 Slices 同一个排法：名字、次数、占比。知道有几样就写 rows，不知道画三行 */
  List: ({ rows = 3 }: { rows?: number }) => (
    <ul data-slot="slices" data-bones aria-hidden>
      {Array.from({ length: rows }, (_, i) => (
        <li key={i}>
          <Words />
          <Words className="w-6" />
          <Words className="w-9" />
        </li>
      ))}
    </ul>
  ),
}
