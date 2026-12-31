import {
  memo,
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
  type CSSProperties,
  type DragEvent,
  type KeyboardEvent,
  type MouseEvent,
  type PointerEvent,
  type ReactNode,
  type RefObject,
} from "react"

import {
  AssetsIcon,
  ImageIcon,
  LayersIcon,
  MoreIcon,
  MusicIcon,
  PlayIcon,
  SpeechIcon,
  VideoIcon,
  VolumeIcon,
  VolumeXIcon,
  ZapIcon,
  type LucideIcon,
} from "@/components/kit/icons"
import { Button } from "@/components/ui/button"
import { Checkbox } from "@/components/ui/checkbox"
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu"
import {
  Empty,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
} from "@/components/ui/empty"
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "@/components/ui/popover"
import { ScrollArea } from "@/components/ui/scroll-area"
import { Skeleton } from "@/components/ui/skeleton"
import { Slider } from "@/components/ui/slider"
import { BulkBar, type BulkKey } from "@/components/kit/bulkbar"
import { IconKey, IconTip } from "@/components/kit/icon-key"
import { Picture, RETRY, type Thumbs } from "@/components/kit/media-picture"
import { CardClip, Wave } from "@/components/kit/media-player"
import {
  GenRing,
  Spinner,
  Took,
  WorkChip,
  WorkMark,
  clock,
  useForward,
  type MediaKind,
  type Work,
} from "@/components/kit/media-state"
import { paceOf } from "@/components/kit/stay"
import {
  calm,
  Clip,
  count,
  Dot,
  Face,
  Failed,
  Hint,
  type Logo,
  Mark,
  None,
  Tag,
  type Tone,
} from "@/components/kit/values"

/** 从哪来：一个人、一个型号，或一个出处 */
export type Source =
  | { is: "person"; name: string; seed: string }
  /** short 是四到六个字的缩写 */
  | { is: "model"; name: string; short: string; logo?: Logo }
  | { is: "place"; name: string; logo?: Logo }

export type Media = {
  id: string
  name: string
  kind: MediaKind
  /** 音频是音乐还是口播 */
  voice?: "music" | "speech"
  /** 资产标签：这条素材是哪一类 */
  tag?: string
  source?: Source
  /** 原图、原片，预览时才取；视频在指针移上来时也取它 */
  src?: string
  /** 图的小图、视频的封面，只给 256、512、1024 这三档 */
  thumb?: Thumbs
  /** 最小的那张，图没到时放大模糊垫底 */
  tiny?: string
  width?: number
  height?: number
  /** 时长，秒 */
  length?: number
  /** 0 到 1 一串，后端算好的响度 */
  peaks?: number[]
  credits?: number
  /** 生成用了多久、同型号平常多久，秒 */
  took?: number
  usual?: number
  /** 还没有结果时走到哪了；做完了就不给 */
  work?: Work
}

/** 画面上的一个动作，只放图标 */
export type MediaKey = {
  /** 编号的最后一段，写小写英文，比如 download */
  id: string
  icon: LucideIcon
  name: string
  /** 开着的，比如已固定、已收藏：一直露着 */
  on?: boolean
  onClick: () => void
}
/** 一组最多几个；视频的静音键也占一个 */
const MOST_KEYS = 4

const KIND: Record<MediaKind, { icon: LucideIcon; name: string }> = {
  image: { icon: ImageIcon, name: "图片" },
  video: { icon: VideoIcon, name: "视频" },
  audio: { icon: VolumeIcon, name: "音频" },
}
const VOICE = {
  music: { icon: MusicIcon, name: "音乐" },
  speech: { icon: SpeechIcon, name: "口播" },
}
const kindOf = (of: Media) =>
  of.kind === "audio" && of.voice ? VOICE[of.voice] : KIND[of.kind]

/** 有画面能预览、能拖走的：有原片，也不在等 */
export const canOpen = (of: Media) => !!of.src && !of.work

/** 尺寸、种类不写在卡上，悬停名字看。悬停时两个标让给了动作键，它们的全文也在这里看 */
const fullName = (of: Media) =>
  [
    of.name,
    of.width && of.height && `${of.width}×${of.height}`,
    kindOf(of).name,
    of.tag,
    of.source?.name,
  ]
    .filter(Boolean)
    .join(" · ")

/** 来源那个角标。型号的宽只跟卡走，窄了先写缩写，再只剩标 */
const SourceTag = ({ of }: { of: Source }) => {
  if (of.is === "person")
    return (
      <span data-slot="media-tag" data-source>
        <Face seed={of.seed} />
        <Clip>{of.name}</Clip>
      </span>
    )
  // 角标的底一直是黑的，明暗两套都用反白的标
  const logo = of.logo && { light: of.logo.dark, dark: of.logo.dark }
  if (of.is === "place")
    return (
      <span data-slot="media-tag" data-source>
        {logo && <Mark logo={logo} />}
        <Clip>{of.name}</Clip>
      </span>
    )
  return (
    <Hint
      tip={of.name}
      render={<span data-slot="media-tag" data-source data-model />}
    >
      {logo ? <Mark logo={logo} /> : <LayersIcon />}
      <span data-long className="truncate">
        {of.name}
      </span>
      <span data-short className="truncate">
        {of.short}
      </span>
    </Hint>
  )
}

const TOUCH =
  typeof window !== "undefined" && window.matchMedia("(hover: none)").matches
/** 平时最多露几个按下着的小标，再多标签就没地方了 */
const MOST_ON = TOUCH ? 1 : 2

type Act = MediaKey & { sound?: boolean }
const idOf = ({ id, sound }: Act, actionId: string) =>
  `${actionId}.${sound ? "sound" : `key.${id}`}`

/** 触屏不能悬停：动作都收进勾选框左边的「···」 */
const More = ({ acts, actionId }: { acts: Act[]; actionId: string }) => (
  <span data-slot="media-more">
    <DropdownMenu>
      <IconTip name="更多">
        <DropdownMenuTrigger
          data-action-id={`${actionId}.more`}
          render={<Button variant="ghost" size="icon-xs" />}
        >
          <MoreIcon />
        </DropdownMenuTrigger>
      </IconTip>
      <DropdownMenuContent align="end">
        {acts.map(({ icon: Icon, ...one }) => (
          <DropdownMenuItem
            key={one.id}
            data-action-id={idOf({ icon: Icon, ...one }, actionId)}
            onClick={one.onClick}
          >
            <Icon />
            {one.name}
          </DropdownMenuItem>
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
  </span>
)

/** 上面一行，分时用：平时左上资产标签、右上来源；悬停时标签淡出，动作键在左上淡入。勾选框一直在最右。
    按下着的键平时跟在资产标签后面：--at 是它在那排键里第几个，--nth 是它在小标里第几个，--on 是小标有几个 */
function Tags({
  of,
  acts,
  actionId,
  children,
}: {
  of: Media
  acts: Act[]
  actionId: string
  children?: ReactNode
}) {
  const on = acts.filter((one) => one.on).slice(0, MOST_ON)
  const shown = TOUCH ? on : acts
  return (
    <div
      data-slot="media-tags"
      style={{ "--on": on.length } as CSSProperties}
    >
      <span data-slot="media-lead" data-bare={!of.tag || undefined}>
        {of.tag && (
          <span data-slot="media-tag">
            <Clip>{of.tag}</Clip>
          </span>
        )}
        {shown.map((one, at) => (
          <IconKey
            key={one.id}
            icon={one.icon}
            name={one.name}
            data-action-id={idOf(one, actionId)}
            data-on={on.includes(one) || undefined}
            aria-pressed={one.sound ? undefined : one.on}
            style={{ "--at": at, "--nth": on.indexOf(one) } as CSSProperties}
            onClick={one.onClick}
          />
        ))}
      </span>
      {of.source && <SourceTag of={of.source} />}
      {TOUCH && acts.length > 0 && <More acts={acts} actionId={actionId} />}
      {children && <span data-slot="media-pick">{children}</span>}
    </div>
  )
}

const Credits = ({ n }: { n: number }) => (
  <Hint tip="积分" render={<span data-slot="media-figure" />}>
    <ZapIcon role="img" aria-label="积分" />
    {count(n)}
  </Hint>
)

/** 来源：人一直带头像；型号、出处只写名字，窄到连一个字都写不下才换成标。
    写不下时名字铺在头像或标上面、不画出来，指到它照样出全名 */
const By = ({ of }: { of: Source }) => (
  <span data-slot="media-by">
    <span data-person={of.is === "person" || undefined}>
      {of.is === "person" ? (
        <Face seed={of.seed} />
      ) : of.is === "model" && !of.logo ? (
        <LayersIcon />
      ) : (
        <Mark logo={of.logo} />
      )}
      <Clip>{of.name}</Clip>
    </span>
  </span>
)

/** 单看一份素材时，画面上面的那一行：分类、种类和尺寸、积分、用时，来源靠最右。没有的不占格，时长看播放条。
    只有一行：先截来源，再截分类，数一直露全 */
export function MediaFacts({
  of,
  tone = "neutral",
}: {
  of: Media
  /** 分类签的色，用 toneIn 从名单里取 */
  tone?: Tone
}) {
  const { icon: Icon, name } = kindOf(of)
  const sized = !!of.width && !!of.height
  return (
    <div data-slot="media-facts">
      {of.tag && <Tag tone={tone}>{of.tag}</Tag>}
      <Hint
        tip={sized ? `${name}尺寸` : name}
        render={<span data-slot="media-figure" />}
      >
        <Icon role="img" aria-label={name} />
        {sized && `${of.width}×${of.height}`}
      </Hint>
      {of.credits !== undefined && <Credits n={of.credits} />}
      {of.took !== undefined && <Took seconds={of.took} usual={of.usual} />}
      {of.source && <By of={of.source} />}
    </div>
  )
}

/** 底栏右边的数：时长、积分、用时，用时在最右 */
function Figures({ of, work }: { of: Media; work: Work | undefined }) {
  const { icon: Icon, name } = kindOf(of)
  return (
    <>
      {!work && (
        <Hint
          tip={of.length === undefined ? name : `${name}时长`}
          render={
            <span
              data-slot="media-figure"
              data-length={of.length === undefined ? undefined : ""}
            />
          }
        >
          <Icon />
          {of.length !== undefined && clock(of.length)}
        </Hint>
      )}
      {!work && of.credits !== undefined && <Credits n={of.credits} />}
      {of.took !== undefined && <Took seconds={of.took} usual={of.usual} />}
    </>
  )
}

const HOLD = 500
/** 手指挪了这么多就不算长按 */
const DRIFT = 8

/** 触屏长按开详情。松手后跟着来的那一下点击不算 */
function useLongPress(act: (() => void) | undefined) {
  const at = useRef<{ x: number; y: number; timer: number } | null>(null)
  const fired = useRef(false)
  const stop = () => {
    if (at.current) clearTimeout(at.current.timer)
    at.current = null
  }
  useEffect(() => stop, [])
  return {
    /** 这一下点击是长按带出来的 */
    took() {
      const yes = fired.current
      fired.current = false
      return yes
    },
    on: {
      onPointerDown(e: PointerEvent) {
        fired.current = false
        if (e.pointerType !== "touch" || !act) return
        if ((e.target as HTMLElement).closest(OWN)) return
        const timer = window.setTimeout(() => {
          fired.current = true
          at.current = null
          act()
        }, HOLD)
        at.current = { x: e.clientX, y: e.clientY, timer }
      },
      onPointerMove(e: PointerEvent) {
        const from = at.current
        if (from && Math.hypot(e.clientX - from.x, e.clientY - from.y) > DRIFT)
          stop()
      },
      onPointerUp: stop,
      onPointerCancel: stop,
      onContextMenu(e: MouseEvent) {
        if (at.current || fired.current) e.preventDefault()
      },
    },
  }
}

/** 卡里自己接点击的件 */
const OWN =
  'button, a, [role="checkbox"], [role="slider"], [role="button"], [role="menu"]'

/** 画面能直接拖到桌面或别的输入框 */
function dragOut(e: DragEvent, of: Media) {
  if (!of.src) return
  const url = new URL(of.src, location.href).href
  const type = { image: "image/png", video: "video/mp4", audio: "audio/mpeg" }
  // DownloadURL 用冒号分三段，名字里不能再有
  const file = of.name.replace(/[:/\\]/g, "-")
  e.dataTransfer.effectAllowed = "copy"
  e.dataTransfer.setData("DownloadURL", `${type[of.kind]}:${file}:${url}`)
  e.dataTransfer.setData("text/uri-list", url)
  e.dataTransfer.setData("text/plain", url)
}

/** 素材卡：整张就是画面，压在上面的最多两行。上面平时是资产标签、来源，悬停时换成动作键、勾选框；下面名字、小签、数 */
export function MediaCard({
  of,
  keys = [],
  current,
  picked,
  picking,
  onPick,
  onOpen,
  onDetail,
  actionId = "media",
}: {
  of: Media
  keys?: MediaKey[]
  /** 抽屉里开着的就是这一张 */
  current?: boolean
  picked?: boolean
  /** 这一片里已经有勾上的：点卡就是勾或取消 */
  picking?: boolean
  /** range 是按着 Shift */
  onPick?: (range: boolean) => void
  /** 点卡、按回车。在做的、没做成的也调它 */
  onOpen?: () => void
  onDetail?: () => void
  /** 卡和卡上的键的编号的第一段 */
  actionId?: string
}) {
  const { work, run } = useForward(of.work)
  const [seen, setSeen] = useState<string>()
  const [over, setOver] = useState(false)
  const [sound, setSound] = useState(false)
  const [playing, setPlaying] = useState(false)
  const press = useLongPress(onDetail)

  const running =
    work?.is === "making" || work?.is === "receiving" ? work : undefined
  // 做完以后圈还留着，等画面真出来
  const [ring, setRing] = useState(!!running)
  if (running && !ring) setRing(true)
  if (work && !running && ring) setRing(false)
  const ringGone = useCallback(() => setRing(false), [])

  const film = of.kind === "video" && !work
  const live = !!onOpen || (!!picking && !!onPick)
  // 编号跟着这一刻点卡会怎样走。平时按着 Shift 点是选中，属性分不出来，记成 open
  const tap =
    onPick && (picking || !onOpen) ? "select" : onOpen ? "open" : undefined
  const pictured = !work && of.kind !== "audio" && !!of.thumb && !!seen
  const { name } = of

  const acts: Act[] = [
    ...(film && of.src && !TOUCH
      ? [
          {
            id: "sound",
            icon: sound ? VolumeIcon : VolumeXIcon,
            name: sound ? "静音" : "出声",
            sound: true,
            onClick: () => setSound(!sound),
          },
        ]
      : []),
    ...(work ? [] : keys),
  ].slice(0, MOST_KEYS)
  function click(e: MouseEvent<HTMLElement>) {
    const at = e.target as HTMLElement
    // 提示、浮层挂在别处，点击照样冒上来，不算点卡
    if (press.took() || !e.currentTarget.contains(at) || at.closest(OWN)) return
    if (onPick && (picking || e.shiftKey)) onPick(e.shiftKey)
    else onOpen?.()
  }
  function key(e: KeyboardEvent<HTMLElement>) {
    if (e.target !== e.currentTarget || e.metaKey || e.ctrlKey || e.altKey)
      return
    const does = {
      Enter: onOpen,
      " ": onPick && (() => onPick(e.shiftKey)),
      i: onDetail,
      I: onDetail,
    }[e.key]
    if (!does) return
    e.preventDefault()
    does()
  }

  return (
    <div
      data-slot="media-card"
      // 有动作键、不在多选：悬停时上面那一行换成键
      data-swap={(acts.length > 0 && !picking && !picked) || undefined}
      data-kind={of.kind}
      data-over={pictured ? of.kind : undefined}
      data-open={live ? "" : undefined}
      data-action-id={tap && `${actionId}.${tap}`}
      data-user-content
      data-state={current ? "selected" : undefined}
      data-picked={picked || undefined}
      data-playing={playing || undefined}
      role="group"
      aria-label={name}
      tabIndex={0}
      onClick={click}
      onKeyDown={key}
      onPointerEnter={(e) => e.pointerType === "mouse" && setOver(true)}
      onPointerLeave={() => {
        setOver(false)
        setSound(false)
      }}
      {...press.on}
    >
      <div
        className="absolute inset-0"
        draggable={canOpen(of)}
        onDragStart={(e) => dragOut(e, of)}
      >
        {!work && of.kind === "audio" && (
          <div data-slot="audio-face">
            <span data-slot="audio-glyph">
              {of.voice === "speech" ? <SpeechIcon /> : <MusicIcon />}
            </span>
            <Wave peaks={of.peaks} bars={28} />
          </div>
        )}
        {!work && of.kind !== "audio" && (
          <Picture
            src={of.thumb}
            tiny={of.tiny}
            onSeen={() => setSeen(of.id)}
            actionId={`${actionId}-picture`}
          />
        )}
      </div>
      {film && over && of.src && (
        <CardClip
          src={of.src}
          sound={sound}
          onPlaying={setPlaying}
          actionId={actionId}
        />
      )}

      <div data-slot="media-center">
        {ring && (running || !work) && (
          <GenRing
            key={run}
            work={running}
            seen={!!seen || of.kind === "audio"}
            onGone={ringGone}
          />
        )}
        <WorkMark work={work} />
        {film && pictured && !ring && (
          <span data-slot="media-play">
            <PlayIcon />
          </span>
        )}
      </div>

      <Tags of={of} acts={acts} actionId={actionId}>
        {onPick && (
          <Checkbox
            aria-label={`勾选${name}`}
            data-action-id={`${actionId}.select`}
            checked={!!picked}
            onCheckedChange={(_, { event }) =>
              onPick("shiftKey" in event && !!event.shiftKey)
            }
          />
        )}
      </Tags>

      <div data-slot="media-foot">
        <div data-slot="media-bar">
          <span data-slot="media-name">
            <Clip full={fullName(of)}>{name}</Clip>
          </span>
          {work && (
            <WorkChip
              work={work}
              kind={of.kind}
              actionId={`${actionId}-work`}
            />
          )}
          <Figures of={of} work={work} />
        </div>
      </div>
    </div>
  )
}

export type Folder = {
  id: string
  name: string
  /** 它的分类色 */
  tone: Tone
  /** 露出来的小图，最多三张 */
  peeks: string[]
  images: number
  videos: number
  done: number
  total: number
  failed?: number
}
const FOLDER_TONES = [
  { tone: "violet", name: "紫" },
  { tone: "info", name: "蓝" },
  { tone: "cyan", name: "青" },
  { tone: "pink", name: "粉" },
] as const

/** 合集卡：分类色的文件夹。点哪都是打开，换颜色的圆键除外 */
export function FolderCard({
  of,
  onOpen,
  onTone,
  actionId = "folder",
}: {
  of: Folder
  onOpen: () => void
  onTone?: (tone: Tone) => void
  /** 卡和卡上的键的编号的第一段 */
  actionId?: string
}) {
  const [choosing, setChoosing] = useState(false)
  const { failed = 0, done, total, images, videos } = of
  const words = failed
    ? `${failed} 张失败`
    : done < total
      ? `完成 ${done}/${total}`
      : "全部完成"
  const holds = [
    images && `${count(images)} 张图片`,
    videos && `${count(videos)} 条视频`,
  ].filter(Boolean)
  return (
    <div
      data-slot="media-card"
      data-open
      data-action-id={`${actionId}.open`}
      data-user-content
      role="group"
      tabIndex={0}
      aria-label={`合集${of.name}`}
      onClick={(e) => {
        const at = e.target as HTMLElement
        if (e.currentTarget.contains(at) && !at.closest("button")) onOpen()
      }}
      onKeyDown={(e) => {
        if (e.target !== e.currentTarget || !["Enter", " "].includes(e.key))
          return
        e.preventDefault()
        onOpen()
      }}
    >
      <div data-slot="folder" data-tone={of.tone}>
        <span data-slot="folder-back" />
        {of.peeks.slice(0, 3).map((src, i) => (
          <span
            key={src}
            data-slot="folder-peek"
            style={{ "--i": i } as CSSProperties}
          >
            <Picture src={src} actionId={`${actionId}-picture`} />
          </span>
        ))}
        <div data-slot="folder-front">
          <LayersIcon />
          <span data-slot="folder-name">
            <Clip>{of.name}</Clip>
          </span>
          <Hint
            tip={holds.join(" · ") || "空的"}
            render={<span data-slot="folder-sum" />}
          >
            {images > 0 && (
              <>
                <ImageIcon />
                {count(images)}
              </>
            )}
            {videos > 0 && (
              <>
                <VideoIcon />
                {count(videos)}
              </>
            )}
          </Hint>
          <div data-slot="folder-foot">
            <span>
              {failed || done >= total ? (
                <Dot tone={failed ? "destructive" : "success"} />
              ) : (
                <i data-slot="dot" data-running />
              )}
              <Clip>{words}</Clip>
            </span>
            {onTone && (
              <Popover open={choosing} onOpenChange={setChoosing}>
                <IconTip name="换颜色">
                  <PopoverTrigger
                    data-action-id={`${actionId}.tone`}
                    render={<Button variant="ghost" size="icon-xs" />}
                  />
                </IconTip>
                <PopoverContent align="end" className="w-auto p-1.5">
                  <div
                    data-slot="folder-colors"
                    role="group"
                    aria-label="颜色"
                  >
                    {FOLDER_TONES.map(({ tone, name }) => (
                      <IconTip key={tone} name={name}>
                        <Button
                          variant="ghost"
                          size="icon-sm"
                          data-action-id={`${actionId}.tone.${tone}`}
                          aria-pressed={tone === of.tone}
                          className="aria-pressed:bg-accent"
                          onClick={() => {
                            onTone(tone)
                            setChoosing(false)
                          }}
                        >
                          <Dot tone={tone} />
                        </Button>
                      </IconTip>
                    ))}
                  </div>
                </PopoverContent>
              </Popover>
            )}
          </div>
        </div>
      </div>
    </div>
  )
}

/** 卡是方的或横的：合集卡正面矮，放不下最上面那个图标 */
const flat = (ratio: string | undefined) => {
  const [wide, tall = 1] = (ratio ?? "9 / 16").split("/").map(Number)
  return wide >= tall
}

/* 卡多大。最小、最大同 design/素材.md 的 media-card、media-card-max，对不上时 registry/build.mjs 报错 */
const MIN = 132
const MAX = 212
const inRange = (n: number) => Math.min(MAX, Math.max(MIN, Math.round(n) || MIN))

/** 一个网格的卡多大，记在这台机器上。放在页面外的一个小仓里：拖的时候只改网格上的一个变量，页面和卡都不重画 */
function cardSize(key: string) {
  const at = `kit-cards:${key}`
  const watchers = new Set<() => void>()
  let now = { size: MIN, columns: 0 }
  try {
    now.size = inRange(Number(localStorage.getItem(at)))
  } catch {
    // 存不了就每次从最小的开始
  }
  const put = (more: Partial<typeof now>) => {
    now = { ...now, ...more }
    watchers.forEach((tell) => tell())
  }
  return {
    get: () => now,
    watch(tell: () => void) {
      watchers.add(tell)
      return () => void watchers.delete(tell)
    },
    resize(to: number) {
      const size = inRange(to)
      if (size === now.size) return
      put({ size })
      try {
        localStorage.setItem(at, String(size))
      } catch {
        // 同上
      }
    },
    laid: (columns: number) => columns !== now.columns && put({ columns }),
  }
}
export type CardSize = ReturnType<typeof cardSize>

/** key 每个网格一个，各记各的。同一份给 SizeSlider 和 MediaGrid */
export const useCardSize = (key: string) => useState(() => cardSize(key))[0]

/** 拖卡的大小，放顶栏右边。方向键 1，按住 Shift 10，滚轮 2，双击回最小 */
export function SizeSlider({
  of,
  actionId = "media",
}: {
  of: CardSize
  /** 编号的第一段 */
  actionId?: string
}) {
  const { size, columns } = useSyncExternalStore(of.watch, of.get)
  return (
    <Hint
      tip={`${columns} 列`}
      render={
        <div
          data-slot="media-zoom"
          role="group"
          aria-label="卡片大小"
          onDoubleClick={() => of.resize(MIN)}
          onWheel={(e) =>
            // 按着 Shift 滚时浏览器把它算成横的
            of.resize(size - 2 * Math.sign(e.deltaY || e.deltaX))
          }
        />
      }
    >
      <Slider
        data-action-id={`${actionId}.zoom`}
        value={[size]}
        min={MIN}
        max={MAX}
        step={1}
        largeStep={10}
        onValueChange={(next) => of.resize([next].flat()[0])}
      />
    </Hint>
  )
}

type Spot = { left: number; top: number; width: number; height: number }

/** 同一批新卡一张比一张晚，最多晚几张 */
const CARD_LATE = 5

/** 卡增删时怎么动：走的淡出下移，留下的滑到新位置，新来的一张接一张从下面淡入。第一次出来时不动 */
function useMoves(
  grid: RefObject<HTMLDivElement | null>,
  items: Media[],
  folders: Folder[]
) {
  const spots = useRef<Map<string, Spot> | null>(null)
  const known = useRef(new Map<string, Media>())
  const [gone, setGone] = useState<{ of: Media; at: Spot }[]>([])
  const ids = [...folders, ...items].map((one) => one.id).join("\n")

  const read = useCallback(() => {
    const cells =
      grid.current?.querySelectorAll<HTMLElement>(":scope > [data-id]") ?? []
    return new Map(
      [...cells].map((el) => [
        el.dataset.id!,
        {
          left: el.offsetLeft,
          top: el.offsetTop,
          width: el.offsetWidth,
          height: el.offsetHeight,
        },
      ])
    )
  }, [grid])

  useLayoutEffect(() => {
    const el = grid.current!
    const before = spots.current
    const now = read()
    spots.current = now
    const view = el.closest('[data-slot="scroll-area-viewport"]')
    const top = view?.scrollTop ?? 0
    const bottom = top + (view?.clientHeight ?? innerHeight)
    const inView = (at: Spot) => at.top < bottom && at.top + at.height > top
    if (before) {
      const css = getComputedStyle(el)
      const timing = {
        duration: paceOf(css, "--card-pace"),
        easing: css.getPropertyValue("--ease-out").trim() || "ease-out",
      }
      const from = calm() ? "0 0" : `0 ${css.getPropertyValue("--card-in")}`
      const step = calm() ? 0 : paceOf(css, "--card-step")
      let late = 0
      for (const cell of el.querySelectorAll<HTMLElement>(
        ":scope > [data-id]"
      )) {
        const at = now.get(cell.dataset.id!)!
        const was = before.get(cell.dataset.id!)
        if (!inView(at) && !(was && inView(was))) continue
        if (!was)
          cell.animate(
            [
              { opacity: 0, translate: from },
              { opacity: 1, translate: "0 0" },
            ],
            {
              ...timing,
              delay: Math.min(late++, CARD_LATE) * step,
              fill: "backwards",
            }
          )
        else if (!calm() && (was.left !== at.left || was.top !== at.top))
          cell.animate(
            [
              { translate: `${was.left - at.left}px ${was.top - at.top}px` },
              { translate: "0 0" },
            ],
            timing
          )
      }
      const left = [...before].flatMap(([id, at]) => {
        const of = known.current.get(id)
        return of && !now.has(id) && inView(at) ? [{ of, at }] : []
      })
      if (left.length)
        setGone((old) => [
          ...old.filter((one) => !left.some((l) => l.of.id === one.of.id)),
          ...left,
        ])
    }
    known.current = new Map(items.map((one) => [one.id, one]))
    // 内容变了、次序没变的不算增删
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ids, grid, read])

  // 拖大小、窗口变宽以后位置都变了，下次增删从新的位置起
  useEffect(() => {
    const watch = new ResizeObserver(() => (spots.current = read()))
    watch.observe(grid.current!)
    return () => watch.disconnect()
  }, [grid, read])

  const drop = (id: string) =>
    setGone((old) => old.filter((one) => one.of.id !== id))
  return { gone, drop }
}

const sleep = (ms: number) => new Promise((done) => setTimeout(done, ms))

/** 离底不到一屏就取下一批，一次只取一批；没成先自己重取两次 */
function useMore(
  more: (() => Promise<unknown>) | undefined,
  left: boolean,
  size: number
) {
  const end = useRef<HTMLDivElement>(null)
  const busy = useRef(false)
  const [is, setIs] = useState<"idle" | "busy" | "failed">("idle")

  async function take() {
    if (!more || busy.current) return
    busy.current = true
    setIs("busy")
    let got = false
    for (const wait of [0, ...RETRY]) {
      if (wait) await sleep(wait)
      got = await more().then(
        () => true,
        () => false
      )
      if (got) break
    }
    busy.current = false
    setIs(got ? "idle" : "failed")
  }
  const latest = useRef(take)
  useEffect(() => {
    latest.current = take
  })

  useEffect(() => {
    if (!left || is !== "idle") return
    const eye = new IntersectionObserver(
      (seen) => seen.at(-1)?.isIntersecting && latest.current(),
      {
        root: end.current!.closest('[data-slot="scroll-area-viewport"]'),
        rootMargin: "0px 0px 100% 0px",
      }
    )
    eye.observe(end.current!)
    return () => eye.disconnect()
  }, [left, is, size])

  return { end, is, take }
}

const NONE: ReadonlySet<string> = new Set()
/** 灰块卡画几张：够铺满一屏，多的裁掉 */
const BONES = 160

/** 网格的公共部分：量列数、跟着滑块变大小 */
function useSized(grid: RefObject<HTMLDivElement | null>, size: CardSize) {
  useLayoutEffect(() => {
    const el = grid.current!
    const lay = () => {
      el.style.setProperty("--media-card", `${size.get().size}px`)
      size.laid(getComputedStyle(el).gridTemplateColumns.split(" ").length)
    }
    lay()
    const stop = size.watch(lay)
    const watch = new ResizeObserver(lay)
    watch.observe(el)
    return () => {
      stop()
      watch.disconnect()
    }
  }, [grid, size])
}

type GridProps = {
  /** 读屏念的名字 */
  name: string
  items: Media[]
  /** 排在素材前面的合集 */
  folders?: Folder[]
  onFolder?: (id: string) => void
  onFolderTone?: (id: string, tone: Tone) => void
  size: CardSize
  /** 一个网格同一个比例，宽比高 */
  ratio?: string
  /** 素材库要看原样：整张放下、四周露底；不写是铺满裁边 */
  fit?: "contain"
  picked?: ReadonlySet<string>
  onPicked?: (next: ReadonlySet<string>) => void
  /** 抽屉里开着的那一张，和表里开着的那一行同一种标法。开的是预览就不给 */
  openId?: string | null
  /** 点开一张。在做的、没做成的也调它，它们没有画面可预览：照 canOpen 分，开什么由页面定 */
  onOpen?: (id: string) => void
  onDetail?: (id: string) => void
  /** 画面上的动作，最多四个 */
  keysOf?: (of: Media) => MediaKey[]
  /** 网格里的键的编号的第一段；一页有两个网格时各写各的 */
  actionId?: string
}

const Cells = memo(function Cells({
  name,
  items,
  folders = [],
  onFolder,
  onFolderTone,
  size,
  ratio,
  fit,
  picked = NONE,
  picking,
  bar,
  onPicked,
  openId,
  onOpen,
  onDetail,
  keysOf,
  actionId = "media",
}: GridProps & {
  /** 看得见的里面有勾着的 */
  picking: boolean
  /** 这一页接了批量条 */
  bar: boolean
}) {
  const grid = useRef<HTMLDivElement>(null)
  useSized(grid, size)
  const { gone, drop } = useMoves(grid, items, folders)
  const anchor = useRef<string>(undefined)

  function pick(id: string, range: boolean) {
    const next = new Set(picked)
    const ids = items.map((one) => one.id)
    const [a, b] = [ids.indexOf(anchor.current ?? ""), ids.indexOf(id)]
    if (range && a >= 0)
      for (const one of ids.slice(Math.min(a, b), Math.max(a, b) + 1))
        next.add(one)
    else if (!next.delete(id)) next.add(id)
    anchor.current = id
    onPicked!(next)
  }

  return (
    <div
      ref={grid}
      data-slot="media-grid"
      data-fit={fit}
      data-flat={flat(ratio) || undefined}
      data-picking={picking || undefined}
      data-bulk={(bar && picking) || undefined}
      role="group"
      aria-label={name}
      style={ratio ? ({ "--ratio": ratio } as CSSProperties) : undefined}
    >
      {folders.map((of) => (
        <div key={of.id} data-slot="media-cell" data-id={of.id}>
          <FolderCard
            of={of}
            onOpen={() => onFolder?.(of.id)}
            onTone={onFolderTone && ((tone) => onFolderTone(of.id, tone))}
            actionId={`${actionId}-folder`}
          />
        </div>
      ))}
      {items.map((of) => (
        <div key={of.id} data-slot="media-cell" data-id={of.id}>
          <MediaCard
            of={of}
            keys={keysOf?.(of)}
            current={of.id === openId}
            picked={picked.has(of.id)}
            picking={picking}
            onPick={onPicked && ((range) => pick(of.id, range))}
            onOpen={onOpen && (() => onOpen(of.id))}
            onDetail={onDetail && (() => onDetail(of.id))}
            actionId={actionId}
          />
        </div>
      ))}
      {gone.map(({ of, at }) => (
        <div
          key={`gone:${of.id}`}
          data-slot="media-cell"
          data-gone
          inert
          style={at}
          onAnimationEnd={(e) =>
            e.target === e.currentTarget && drop(of.id)
          }
        >
          <MediaCard of={of} />
        </div>
      ))}
    </div>
  )
})

const Bones = ({
  size,
  ratio,
  count,
}: {
  size: CardSize
  ratio: string | undefined
  /** 已经知道有几张就画几张 */
  count: number
}) => {
  const grid = useRef<HTMLDivElement>(null)
  useSized(grid, size)
  return (
    <div
      ref={grid}
      data-slot="media-grid"
      data-bones
      role="status"
      aria-label="在取"
      style={ratio ? ({ "--ratio": ratio } as CSSProperties) : undefined}
    >
      {Array.from({ length: Math.min(count, BONES) }, (_, i) => (
        <div key={i} data-slot="media-cell">
          {/* 每张卡都有的才画：左上的标签、卡底的名字 */}
          <div data-slot="media-bone">
            <Skeleton />
            <Skeleton />
          </div>
        </div>
      ))}
    </div>
  )
}

/** 素材网格：铺满主区，自己滚；底下一行写取了几张。
    勾上一张就进多选：点卡是勾或取消，Shift 连着选，Esc 全清，给了 bulk 就浮出批量条 */
export function MediaGrid({
  load = "ready",
  onRetry,
  total,
  onMore,
  empty,
  bulk,
  ...grid
}: GridProps & {
  load?: "loading" | "error" | "ready"
  onRetry?: () => void
  /** 一共几张；比 items 多，滚到快到底时调 onMore。在取时已经知道的也给，照它画灰块卡；还不知道别给 */
  total?: number
  /** 取下一批，取到以后 items 要变多；没取到就抛 */
  onMore?: () => Promise<unknown>
  /** 空状态里的键 */
  empty?: ReactNode
  /** 勾中的能做什么，和表格的批量条是同一条。筛掉的勾还留着，但不算在内，也不算在多选 */
  bulk?: (chosen: Media[]) => BulkKey[]
}) {
  const { items, folders = [], size, ratio, name, actionId = "media" } = grid
  const { picked = NONE, onPicked } = grid
  const ready = load === "ready"
  const chosen = ready ? items.filter((of) => picked.has(of.id)) : []
  const picking = chosen.length > 0
  const all = total ?? items.length
  const { end, is, take } = useMore(
    onMore,
    ready && items.length > 0 && items.length < all,
    items.length
  )
  if (load === "error")
    return (
      <Empty>
        <Failed onRetry={onRetry} actionId={actionId} />
      </Empty>
    )
  // 在取时已经知道是 0 张的，直接是空的样子，不画了灰块再换掉
  if ((ready || total === 0) && !items.length && !folders.length)
    return (
      <Empty>
        <EmptyHeader>
          <EmptyMedia className="text-muted-foreground">
            <AssetsIcon />
          </EmptyMedia>
          <EmptyTitle>没有{name}</EmptyTitle>
        </EmptyHeader>
        {empty}
      </Empty>
    )
  return (
    <>
      <div
        data-slot="media-view"
        // 批量条也在这一层里，焦点在条上一样清。浮层收走的那一下不算
        onKeyDown={(e) => {
          if (e.key !== "Escape" || !picking || e.defaultPrevented) return
          e.stopPropagation()
          onPicked?.(NONE)
        }}
      >
        {ready ? (
          <ScrollArea className="size-full">
            <Cells {...grid} picking={picking} bar={Boolean(bulk)} />
            <div ref={end} className="h-px" aria-hidden />
          </ScrollArea>
        ) : (
          <Bones
            size={size}
            ratio={ratio}
            count={total === undefined ? BONES : total + folders.length}
          />
        )}
        {bulk && (
          <BulkBar
            chosen={chosen.length}
            keys={bulk(chosen)}
            onClear={() => onPicked?.(NONE)}
            actionId={actionId}
          />
        )}
      </div>
      <div data-slot="table-foot">
        {!ready && <None is="loading" className="w-32" />}
        {ready && (
          <>
            已加载 {count(items.length)} / 共 {count(all)} 条
            <div className="ml-auto flex">
              {is === "busy" && <Spinner className="size-4" />}
              {is === "failed" && (
                <Failed onRetry={take} actionId={`${actionId}-more`} />
              )}
            </div>
          </>
        )}
      </div>
    </>
  )
}
