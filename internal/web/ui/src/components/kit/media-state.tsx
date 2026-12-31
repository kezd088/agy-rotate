import {
  useEffect,
  useState,
  type CSSProperties,
  type ReactNode,
} from "react"
import { cn } from "cn"

import { IconKey } from "@/components/kit/icon-key"
import {
  AlertIcon,
  LayersIcon,
  LoadingIcon,
  PauseIcon,
  RefreshIcon,
  StopIcon,
  XIcon,
  ZapIcon,
  type LucideIcon,
} from "@/components/kit/icons"
import { stay } from "@/components/kit/stay"
import { Dot, Hint, calm, type State } from "@/components/kit/values"

/* 素材的两种等：取一个已经有的东西用小转圈，不写数；上游在做一个新结果用生成圈，写进度。
   一次等待只出一种（design/动效.md「等待」） */

export type MediaKind = "image" | "video" | "audio"

/** 失败后唯一的出路：能重发给重试，没用的给换模型，积分不足给充值 */
export type Way = {
  is: "retry" | "model" | "topup"
  /** 给 Promise 的，等它的时候键就地转圈 */
  onClick: () => unknown
}

/** 还没有结果的素材走到哪了。做完了就不给 */
export type Work = (
  | {
      is: "queued"
      /** 为什么在排，比如「线路并发已满」；没有特别的原因就不写 */
      why?: string
      /** 还没交给上游才有得取消，所以只有排队这一档给 */
      onCancel?: () => void
    }
  | {
      is: "making"
      /** 0 到 100；上游不报就不给 */
      progress?: number
      /** 圈说不出的才写，比如「已发给上游」 */
      stage?: string
    }
  /** 上游做完了，在下载、存盘、出小图 */
  | {
      is: "receiving"
      part: "download" | "store" | "thumbs"
      /** 这一段自己的 0 到 100 */
      progress?: number
    }
  | { is: "paused" }
  | { is: "stopped" }
  | {
      is: "failed"
      /** 二到四个字，比如「拒审」「欠费」 */
      why: string
      /** 上游的原话，悬停看 */
      say?: string
      way?: Way
    }
) & {
  /** 这一次生成的编号。给了它，晚到的旧消息就拉不回去；重试要换一个新的 */
  run?: string
  /** 什么时候开始的，毫秒 */
  since?: number
}

export const clock = (seconds: number) => {
  const all = Math.max(0, Math.floor(seconds))
  const [h, m, s] = [Math.floor(all / 3600), Math.floor(all / 60) % 60, all % 60]
  const two = (n: number) => String(n).padStart(2, "0")
  return h ? `${h}:${two(m)}:${two(s)}` : `${m}:${two(s)}`
}

/** 用了多久：53s、2:14 */
export const tookText = (seconds: number) =>
  seconds < 59.5 ? `${Math.round(seconds)}s` : clock(Math.round(seconds))

/** 小转圈 */
export const Spinner = ({
  name = "在取",
  className,
}: {
  name?: string
  className?: string
}) => (
  <LoadingIcon
    role="status"
    aria-label={name}
    className={cn("animate-spin", className)}
  />
)

/** 画面正中的小转圈，等了一会儿还没到才出。只给单看的一张、一条；网格里每张卡不出 */
export function Wait({ on }: { on: boolean }) {
  const [late, setLate] = useState(false)
  useEffect(() => {
    if (!on) return
    const timer = setTimeout(() => setLate(true), stay("spin-wait"))
    return () => {
      clearTimeout(timer)
      setLate(false)
    }
  }, [on])
  if (!on || !late) return null
  return (
    <span data-slot="media-wait">
      <Spinner />
    </span>
  )
}

const RANK = {
  queued: 0,
  making: 1,
  paused: 1,
  receiving: 2,
  stopped: 3,
  failed: 3,
}
const DONE = 4

/** 阶段只往前走：同一次生成里，晚到的旧消息不算 */
export function useForward(work: Work | undefined) {
  const rank = work ? RANK[work.is] : DONE
  const run = work ? work.run : undefined
  const [kept, setKept] = useState({ run, rank, work })
  const late = run !== undefined && run === kept.run && rank < kept.rank
  // 做完的那一刻没有编号，接着记住刚才那次的
  const nextRun = work ? run : kept.run
  if (!late && (nextRun !== kept.run || rank !== kept.rank))
    setKept({ run: nextRun, rank, work })
  return { work: late ? kept.work : work, run: late ? kept.run : nextRun }
}

/** 收结果的三段各从哪到哪，接着生成的进度往上走 */
const PARTS = { download: [80, 89], store: [90, 94], thumbs: [95, 99] } as const
/** 做完了画面还没出来，最多再等这么久就收 */
const HOLD = 2000

type Running = Extract<Work, { is: "making" | "receiving" }>

function ringAt(work: Running) {
  if (work.is === "making")
    return work.progress === undefined
      ? undefined
      : Math.min(99, Math.round(work.progress))
  const [from, to] = PARTS[work.part]
  return Math.round(from + ((to - from) * (work.progress ?? 0)) / 100)
}

/** 生成圈。数只往前；work 没了是做完了，等 seen（画面真出来）才到 100 淡出，淡完调 onGone */
export function GenRing({
  work,
  seen,
  onGone,
}: {
  work: Running | undefined
  seen?: boolean
  onGone?: () => void
}) {
  const target = work && ringAt(work)
  const [at, setAt] = useState(target)
  if (target !== undefined && (at === undefined || target > at)) setAt(target)

  const top = work?.is === "receiving" ? PARTS[work.part][1] : undefined
  useEffect(() => {
    // 减少动效：不自己补数，只等真进度
    if (top === undefined || calm()) return
    const timer = setInterval(
      () => setAt((n) => (n === undefined || n >= top ? n : n + 1)),
      1000
    )
    return () => clearInterval(timer)
  }, [top])

  const ended = !work
  const [waited, setWaited] = useState(false)
  useEffect(() => {
    if (!ended) return
    const timer = setTimeout(() => setWaited(true), HOLD)
    return () => clearTimeout(timer)
  }, [ended])
  // 没写过数的圈直接收，不闪一下 100
  const bare = ended && at === undefined
  useEffect(() => {
    if (bare) onGone?.()
  }, [bare, onGone])
  const done = ended && (seen || waited)
  const shown = done ? 100 : at

  return (
    <span
      data-slot="gen-ring"
      data-done={done || undefined}
      role="progressbar"
      aria-label="生成中"
      aria-valuenow={shown}
      style={{ "--at": shown ?? 0 } as CSSProperties}
      onTransitionEnd={(e) =>
        done &&
        e.target === e.currentTarget &&
        e.propertyName === "opacity" &&
        onGone?.()
      }
    >
      <svg viewBox="0 0 40 40" aria-hidden>
        <circle data-track cx="20" cy="20" r="18" />
        {shown !== undefined && (
          <circle data-fill cx="20" cy="20" r="18" pathLength="100" />
        )}
        {!done && <circle data-arc cx="20" cy="20" r="18" pathLength="100" />}
      </svg>
      {shown}
    </span>
  )
}

/** 排队：四个点依次上跳 */
export const Queue = () => (
  <span data-slot="queue" role="status" aria-label="排队中">
    {[0, 1, 2, 3].map((i) => (
      <i key={i} style={{ "--i": i } as CSSProperties} />
    ))}
  </span>
)

/** 没在跑的几种在画面正中放什么：排队的点、暂停、取消。卡面和单看的一份用同一个；在跑的是 GenRing */
export function WorkMark({ work }: { work: Work | undefined }) {
  if (work?.is === "queued") return <Queue />
  if (work?.is === "paused") return <PauseIcon role="img" aria-label="暂停了" />
  if (work?.is === "stopped") return <StopIcon role="img" aria-label="取消了" />
  return null
}

/** 等过这么多分钟算偏慢 */
const SLOW: Record<MediaKind, number> = { image: 2, audio: 2, video: 8 }
const WAYS: Record<Way["is"], { icon: LucideIcon; name: string }> = {
  retry: { icon: RefreshIcon, name: "重试" },
  model: { icon: LayersIcon, name: "换模型" },
  topup: { icon: ZapIcon, name: "充值" },
}

function useMinutes(since: number | undefined) {
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    if (since === undefined) return
    const timer = setInterval(() => setNow(Date.now()), 15_000)
    return () => clearInterval(timer)
  }, [since])
  return since === undefined ? 0 : Math.max(0, Math.floor((now - since) / 60_000))
}

function WayKey({ way, actionId }: { way: Way; actionId: string }) {
  const [busy, setBusy] = useState(false)
  const { icon, name } = WAYS[way.is]
  async function press() {
    setBusy(true)
    try {
      await way.onClick()
    } finally {
      setBusy(false)
    }
  }
  return (
    <IconKey
      icon={busy ? LoadingIcon : icon}
      name={name}
      data-action-id={`${actionId}.${way.is}`}
      disabled={busy}
      className={busy ? "[&_svg]:animate-spin" : undefined}
      onClick={press}
    />
  )
}

const Chip = ({
  tone,
  word,
  tip,
  children,
}: {
  tone: State
  word?: string
  tip: string
  children?: ReactNode
}) => (
  <span data-slot="work-chip">
    <Hint tip={tip} render={<span data-slot="work-word" />}>
      <Dot tone={tone} />
      {word && <span data-word>{word}</span>}
      <span className="sr-only">{tip}</span>
    </Hint>
    {children}
  </span>
)

/** 名字右边的小签：失败、偏慢，和圈说不出的那几句。没什么可说就不出 */
export function WorkChip({
  work,
  kind,
  actionId = "work",
}: {
  work: Work
  kind: MediaKind
  /** 键的编号的第一段 */
  actionId?: string
}) {
  const going = work.is === "queued" || work.is === "making"
  const minutes = useMinutes(going ? work.since : undefined)
  if (work.is === "failed")
    return (
      <Chip
        tone="destructive"
        word={[...work.why].slice(0, 4).join("")}
        tip={work.say ?? work.why}
      >
        {work.way && <WayKey way={work.way} actionId={actionId} />}
      </Chip>
    )
  if (!going) return null

  const queued = work.is === "queued"
  const slow = minutes >= SLOW[kind]
  const more = queued ? work.why : work.stage
  const cancel = queued ? work.onCancel : undefined
  if (!slow && !more && !cancel) return null
  const doing = more ?? (queued ? "排队中" : "生成中")
  return (
    <Chip
      tone={slow ? "pending" : "neutral"}
      word={slow ? "偏慢" : undefined}
      tip={slow ? `${doing} · 已经 ${minutes} 分钟` : doing}
    >
      {cancel && (
        <IconKey
          icon={XIcon}
          name="取消"
          data-action-id={`${actionId}.cancel`}
          onClick={cancel}
        />
      )}
    </Chip>
  )
}

/** 单看的一份还没有结果：站在画面的位置上，正中和右下的小签都和卡面是同一个。没做成的用 WorkFailed */
export function WorkFace({
  work: asked,
  kind,
  ratio,
  actionId = "work",
}: {
  work: Exclude<Work, { is: "failed" }>
  kind: MediaKind
  /** 宽比高，和做成以后的画面同一个；音频不看它，和播放条一样高 */
  ratio?: string
  /** 键的编号的第一段 */
  actionId?: string
}) {
  const { work = asked, run } = useForward(asked)
  return (
    <div
      data-slot="work-face"
      data-kind={kind}
      style={ratio ? ({ "--ratio": ratio } as CSSProperties) : undefined}
    >
      <div data-slot="media-center">
        {(work.is === "making" || work.is === "receiving") && (
          <GenRing key={run} work={work} />
        )}
        <WorkMark work={work} />
      </div>
      <WorkChip work={work} kind={kind} actionId={actionId} />
    </div>
  )
}

/** 单看的一份没做成：画面的位置写原因的全文，后面一个只有图标的键。网格里的卡只写两到四个字，用 WorkChip */
export const WorkFailed = ({
  work,
  actionId = "work",
}: {
  work: Extract<Work, { is: "failed" }>
  /** 键的编号的第一段 */
  actionId?: string
}) => (
  <div data-slot="work-failed">
    <AlertIcon aria-hidden />
    {/* 原因是上游的原话，不是界面自己写的说明，量页面时不当说明句查 */}
    <span data-content>{work.say ?? work.why}</span>
    {work.way && <WayKey way={work.way} actionId={actionId} />}
  </div>
)

/** 差不多：比平常多一成以内还算绿 */
const NEAR = 1.1

/** 用时：前面的小环和同型号平常的用时比，差不多或更快是绿，慢是橙，超过两倍是红 */
export function Took({ seconds, usual }: { seconds: number; usual?: number }) {
  const times = usual ? seconds / usual : undefined
  return (
    <Hint
      tip={
        usual ? `用时，平常 ${tookText(usual)}` : "用时"
      }
      render={<span data-slot="media-figure" />}
    >
      {times !== undefined && (
        <i
          data-slot="pace"
          data-tone={
            times <= NEAR ? "success" : times <= 2 ? "pending" : "destructive"
          }
          style={{ "--pace": Math.min(100, times * 50) } as CSSProperties}
        />
      )}
      {tookText(seconds)}
    </Hint>
  )
}
