import { Menu as MenuPrimitive } from "@base-ui/react/menu"
import {
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent,
  type ReactNode,
  type RefObject,
  type SyntheticEvent,
} from "react"

import { IconKey, IconTip } from "@/components/kit/icon-key"
import {
  AlertIcon,
  LoadingIcon,
  MaximizeIcon,
  MinimizeIcon,
  PauseIcon,
  PlayIcon,
  ReplayIcon,
  VolumeIcon,
  VolumeXIcon,
} from "@/components/kit/icons"
import { Broken } from "@/components/kit/media-picture"
import { Wait, clock } from "@/components/kit/media-state"
import { stay } from "@/components/kit/stay"
import { Clip } from "@/components/kit/values"
import { Button } from "@/components/ui/button"
import {
  DropdownMenu,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu"
import { Slider } from "@/components/ui/slider"

const START = {
  playing: false,
  waiting: false,
  ended: false,
  ready: false,
  broken: false,
  muted: false,
  /** 0 到 100；静音时留着静音前的数 */
  volume: 100,
  rate: 1,
  at: 0,
  loaded: 0,
  length: 0,
}

/** 从头来，静音、音量、倍速跟着播放器走 */
const fresh = (el: HTMLMediaElement) => ({
  ...START,
  muted: el.muted,
  volume: Math.round(el.volume * 100),
  rate: el.defaultPlaybackRate,
})

/** 播放状态全照浏览器报的走，不自己猜。of 摊到 video、audio 上 */
function usePlayback(media: RefObject<HTMLMediaElement | null>) {
  const [now, setNow] = useState(START)
  const put = (more: Partial<typeof START>) =>
    setNow((was) => ({ ...was, ...more }))
  const measure = (e: SyntheticEvent<HTMLMediaElement>) => {
    const { duration, buffered, currentTime } = e.currentTarget
    put({
      at: currentTime,
      length: Number.isFinite(duration) ? duration : 0,
      loaded: buffered.length ? buffered.end(buffered.length - 1) : 0,
    })
  }
  const of = {
    // 换了地址、重试：浏览器扔掉旧的那条，这里也从头来
    onEmptied: (e: SyntheticEvent<HTMLMediaElement>) =>
      setNow(fresh(e.currentTarget)),
    onLoadedMetadata: measure,
    onDurationChange: measure,
    onTimeUpdate: measure,
    onSeeked: measure,
    onProgress: measure,
    onLoadedData: () => put({ ready: true }),
    onPlay: () => put({ playing: true, ended: false }),
    onPause: () => put({ playing: false }),
    onWaiting: () => put({ waiting: true }),
    onPlaying: () => put({ waiting: false }),
    onCanPlay: () => put({ waiting: false }),
    onEnded: () => put({ playing: false, ended: true }),
    onError: () => put({ broken: true, playing: false, waiting: false }),
    onVolumeChange: (e: SyntheticEvent<HTMLMediaElement>) =>
      put({
        muted: e.currentTarget.muted,
        volume: Math.round(e.currentTarget.volume * 100),
      }),
    onRateChange: (e: SyntheticEvent<HTMLMediaElement>) =>
      put({ rate: e.currentTarget.playbackRate }),
  }
  const resume = useRef(false)
  /** 上一次停在多大声：拖到 0 以后点喇叭回到这里 */
  const loud = useRef(1)
  const act = {
    play: () => void media.current?.play().catch(() => {}),
    toggle() {
      const el = media.current
      if (!el) return
      if (el.paused) act.play()
      else el.pause()
    },
    seek(to: number) {
      const el = media.current
      if (!el || !now.length) return
      el.currentTime = Math.min(now.length, Math.max(0, to))
      put({ at: el.currentTime, ended: false })
    },
    mute() {
      const el = media.current
      if (!el) return
      el.muted = !el.muted
      if (!el.muted) el.volume = loud.current
    },
    /** 调音量，0 到 100。0 就是静音，拖起来就出声 */
    turn(to: number) {
      const el = media.current
      if (!el) return
      el.muted = to === 0
      el.volume = to / 100
      // 浏览器隔一会儿才报音量变了，连着按方向键等不了
      put({ muted: el.muted, volume: to })
    },
    /** 松手了才算停在这么大声，拖过去的路上不算 */
    turned(to: number) {
      if (to) loud.current = to / 100
    },
    /** 默认倍速一起改，换一条接着用 */
    speed(to: number) {
      const el = media.current
      if (!el) return
      el.defaultPlaybackRate = to
      el.playbackRate = to
    },
    again() {
      const el = media.current
      if (!el) return
      setNow(fresh(el))
      el.load()
    },
    /** 拖进度：按下先停，松手接着原来的状态 */
    hold() {
      resume.current = !!media.current && !media.current.paused
      media.current?.pause()
    },
    drop() {
      if (resume.current) act.play()
      resume.current = false
    },
  }
  return { now, of, act }
}
type Act = ReturnType<typeof usePlayback>["act"]

const STEP = 5
const TYPING =
  'input, textarea, select, [contenteditable]:not([contenteditable="false"]), [role="listbox"], [role="menu"]'

/** 指针在上面，或焦点在里面时管用；正在打字时不抢 */
function useKeys(
  box: RefObject<HTMLElement | null>,
  { act, at, length }: { act: Act; at: number; length: number },
  {
    always,
    arrows = true,
    full,
  }: { always?: boolean; arrows?: boolean; full?: () => void }
) {
  useEffect(() => {
    function press(e: KeyboardEvent) {
      if (e.metaKey || e.ctrlKey || e.altKey || e.defaultPrevented) return
      const el = box.current
      const target = e.target as HTMLElement
      if (!el || target.closest?.(TYPING)) return
      if (!always && !el.matches(":hover") && !el.contains(target)) return
      // 焦点在键上时，空格归那个键
      if (e.key === " " && target.closest("button, a")) return
      const does: Record<string, (() => void) | undefined> = {
        " ": act.toggle,
        k: act.toggle,
        m: act.mute,
        f: full,
        Home: () => act.seek(0),
        End: () => act.seek(length),
        ArrowLeft: arrows ? () => act.seek(at - STEP) : undefined,
        ArrowRight: arrows ? () => act.seek(at + STEP) : undefined,
      }
      const run = does[e.key.length === 1 ? e.key.toLowerCase() : e.key]
      if (!run) return
      e.preventDefault()
      run()
    }
    window.addEventListener("keydown", press)
    return () => window.removeEventListener("keydown", press)
  })
}

/** 进度条。children 给了就用它当轨（音频的波形） */
export function Scrub({
  at,
  length,
  loaded = 0,
  onSeek,
  onHold,
  onDrop,
  children,
  "data-action-id": actionId = "scrub.seek",
}: {
  at: number
  length: number
  loaded?: number
  onSeek: (to: number) => void
  onHold?: () => void
  onDrop?: () => void
  children?: ReactNode
  "data-action-id"?: string
}) {
  const [tip, setTip] = useState<number | null>(null)
  const [held, setHeld] = useState(false)
  const part = (n: number) =>
    `${length ? Math.min(100, Math.max(0, (n / length) * 100)) : 0}%`

  const under = (e: PointerEvent<HTMLElement>) => {
    const { left, width } = e.currentTarget.getBoundingClientRect()
    return Math.min(1, Math.max(0, (e.clientX - left) / width)) * length
  }
  function drop() {
    if (!held) return
    setHeld(false)
    onDrop?.()
  }
  function press(e: ReactKeyboardEvent) {
    const to = {
      ArrowLeft: at - STEP,
      ArrowDown: at - STEP,
      ArrowRight: at + STEP,
      ArrowUp: at + STEP,
      Home: 0,
      End: length,
    }[e.key]
    if (to === undefined) return
    e.preventDefault()
    // 预览里左右键是换张，焦点在进度条上时归进度条
    e.stopPropagation()
    onSeek(to)
  }

  return (
    <div
      data-slot="scrub"
      data-action-id={actionId}
      data-held={held || undefined}
      role="slider"
      tabIndex={0}
      aria-label="播放进度"
      aria-valuemin={0}
      aria-valuemax={Math.round(length)}
      aria-valuenow={Math.round(at)}
      aria-valuetext={`${clock(at)} / ${clock(length)}`}
      style={
        {
          "--at": part(at),
          "--loaded": part(loaded),
          "--tip": part(tip ?? at),
        } as CSSProperties
      }
      onKeyDown={press}
      onPointerDown={(e) => {
        if (e.button || !length) return
        e.currentTarget.setPointerCapture(e.pointerId)
        setHeld(true)
        onHold?.()
        onSeek(under(e))
      }}
      onPointerMove={(e) => {
        const to = under(e)
        setTip(to)
        if (held) onSeek(to)
      }}
      onPointerUp={drop}
      onPointerCancel={drop}
      onLostPointerCapture={drop}
      onPointerLeave={() => setTip(null)}
    >
      <span data-track>
        <i data-loaded />
        <i data-played />
      </span>
      {children}
      <span data-knob />
      {(tip !== null || held) && length > 0 && (
        <span data-tip aria-hidden>
          {clock(tip ?? at)}
        </span>
      )}
    </div>
  )
}

/** 喇叭键和它左边的音量条：指针停到、键盘走到时原地展开，收放在主题里。往左展开，喇叭键不动 */
function Sound({
  muted,
  volume,
  act,
  actionId,
}: {
  muted: boolean
  volume: number
  act: Act
  actionId: string
}) {
  const label = useId()
  const silent = muted || volume === 0
  return (
    <span data-slot="player-sound">
      <span data-slot="player-volume">
        <span id={label} className="sr-only">
          音量
        </span>
        <Slider
          aria-labelledby={label}
          data-action-id={`${actionId}.volume`}
          value={[silent ? 0 : volume]}
          step={5}
          largeStep={20}
          onValueChange={(next) => act.turn([next].flat()[0])}
          onValueCommitted={(next) => act.turned([next].flat()[0])}
        />
      </span>
      <IconKey
        icon={silent ? VolumeXIcon : VolumeIcon}
        name={silent ? "出声" : "静音"}
        data-action-id={`${actionId}.mute`}
        onClick={act.mute}
      />
    </span>
  )
}

const RATES = [0.5, 0.75, 1, 1.25, 1.5, 2]
/** 编号里不放数，写成词 */
const RATE_ID = ["half", "slower", "normal", "faster", "fast", "double"]
/** 菜单里挪着选的键，不漏给预览去换张 */
const PICKS = /^(Arrow|Home$|End$)/

/** 倍速：键上写现在几倍，点开选。全屏时浏览器只画播放器里面的，菜单也放进去 */
function Rate({
  rate,
  size,
  inside,
  open,
  onOpen,
  onRate,
  actionId,
}: {
  rate: number
  size: "md" | "lg"
  inside?: RefObject<HTMLElement | null>
  open: boolean
  onOpen: (yes: boolean) => void
  onRate: (to: number) => void
  actionId: string
}) {
  return (
    <DropdownMenu open={open} onOpenChange={onOpen}>
      <IconTip name={`倍速 ${rate}×`}>
        <DropdownMenuTrigger
          data-action-id={`${actionId}.rate`}
          render={
            <Button variant="ghost" size="xs" data-slot="player-rate" />
          }
        >
          {rate}×
        </DropdownMenuTrigger>
      </IconTip>
      <MenuPrimitive.Portal container={inside}>
        <MenuPrimitive.Positioner
          side="top"
          align="end"
          // 从键算起，抬过控件条的上沿再空 4
          sideOffset={size === "lg" ? 12 : 8}
          className="isolate z-50 outline-none"
        >
          <MenuPrimitive.Popup
            data-slot="dropdown-menu-content"
            data-shade
            className="outline-none"
            onKeyDown={(e) => PICKS.test(e.key) && e.stopPropagation()}
          >
            <DropdownMenuRadioGroup
              aria-label="倍速"
              value={rate}
              onValueChange={onRate}
            >
              {RATES.map((one, i) => (
                <DropdownMenuRadioItem
                  key={one}
                  value={one}
                  closeOnClick
                  data-action-id={`${actionId}.rate.${RATE_ID[i]}`}
                >
                  {one}×
                </DropdownMenuRadioItem>
              ))}
            </DropdownMenuRadioGroup>
          </MenuPrimitive.Popup>
        </MenuPrimitive.Positioner>
      </MenuPrimitive.Portal>
    </DropdownMenu>
  )
}

/** 视频播放器。md 是对话、侧栏、抽屉里的小视频，lg 是预览和整块的视频位；卡片里的在 MediaCard 里 */
export function Player({
  src,
  poster,
  size = "md",
  ratio,
  autoPlay,
  inPreview,
  actionId = "player",
}: {
  src: string
  /** 一定带封面，视频没到先垫着 */
  poster: string
  size?: "md" | "lg"
  /** 宽比高，如 "9 / 16"；不写是 16 比 9 */
  ratio?: string
  autoPlay?: boolean
  /** 预览里：键盘一直归它，左右键留给换张 */
  inPreview?: boolean
  /** 键的编号的第一段 */
  actionId?: string
}) {
  const box = useRef<HTMLDivElement>(null)
  const video = useRef<HTMLVideoElement>(null)
  const { now, of, act } = usePlayback(video)
  const [held, setHeld] = useState(false)
  const [awake, setAwake] = useState(false)
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined)
  const [full, setFull] = useState(false)
  const [rating, setRating] = useState(false)

  useEffect(() => () => clearTimeout(timer.current), [])
  useEffect(() => {
    const changed = () => setFull(document.fullscreenElement === box.current)
    document.addEventListener("fullscreenchange", changed)
    return () => document.removeEventListener("fullscreenchange", changed)
  }, [])

  function wake() {
    clearTimeout(timer.current)
    setAwake(true)
    timer.current = setTimeout(() => setAwake(false), stay("player-hide"))
  }
  function toggleFull() {
    if (document.fullscreenElement) void document.exitFullscreen()
    else void box.current?.requestFullscreen?.().catch(() => {})
  }
  useKeys(
    box,
    { act, at: now.at, length: now.length },
    { always: inPreview, arrows: !inPreview, full: toggleFull }
  )

  const { playing, broken, ended } = now
  return (
    <div
      ref={box}
      data-slot="player"
      data-action-id={`${actionId}.screen`}
      data-size={size}
      data-idle={(playing && !awake && !held && !rating) || undefined}
      data-broken={broken || undefined}
      style={ratio ? ({ "--ratio": ratio } as CSSProperties) : undefined}
      onPointerMove={wake}
      onPointerLeave={() => {
        clearTimeout(timer.current)
        setAwake(false)
      }}
      onClick={(e) => {
        const at = e.target as HTMLElement
        if (
          !broken &&
          !at.closest('[data-slot="player-bar"], [role="menu"], button')
        )
          act.toggle()
      }}
    >
      <img src={poster} alt="" draggable={false} />
      <video
        ref={video}
        src={src}
        autoPlay={autoPlay}
        playsInline
        preload="metadata"
        data-ready={(now.ready && !broken) || undefined}
        {...of}
      />
      <Wait on={now.waiting && playing} />
      <div data-slot="player-center">
        {broken ? (
          <Broken onRetry={act.again} actionId={actionId} />
        ) : (
          !playing &&
          !held && (
            <IconKey
              icon={ended ? ReplayIcon : PlayIcon}
              name={ended ? "重播" : "播放"}
              data-action-id={`${actionId}.play`}
              onClick={act.play}
            />
          )
        )}
      </div>
      {/* 点条上的空处什么都不做，另写一个编号，不算成点画面 */}
      <div data-slot="player-bar" data-action-id={`${actionId}.bar`}>
        <IconKey
          icon={playing ? PauseIcon : PlayIcon}
          name={playing ? "暂停" : "播放"}
          data-action-id={`${actionId}.toggle`}
          onClick={act.toggle}
        />
        <Scrub
          at={now.at}
          length={now.length}
          loaded={now.loaded}
          data-action-id={`${actionId}.seek`}
          onSeek={act.seek}
          onHold={() => {
            setHeld(true)
            act.hold()
          }}
          onDrop={() => {
            setHeld(false)
            act.drop()
          }}
        />
        <span
          data-slot="player-time"
          data-long={now.length >= 3600 || undefined}
        >
          <span>
            {clock(now.at)} <span data-total>/ {clock(now.length)}</span>
          </span>
        </span>
        <Sound
          muted={now.muted}
          volume={now.volume}
          act={act}
          actionId={actionId}
        />
        <Rate
          rate={now.rate}
          size={size}
          inside={full ? box : undefined}
          open={rating}
          onOpen={setRating}
          onRate={act.speed}
          actionId={actionId}
        />
        <IconKey
          icon={full ? MinimizeIcon : MaximizeIcon}
          name={full ? "退出全屏" : "全屏"}
          data-action-id={`${actionId}.fullscreen`}
          onClick={toggleFull}
        />
      </div>
    </div>
  )
}

/** 竖条波形。peaks 是后端算好的 0 到 1 一串，并成 bars 根；没有就画一条线 */
export function Wave({
  peaks = [],
  bars,
  part,
}: {
  peaks?: number[]
  bars: number
  /** 放到几成了，0 到 1；不放的不给 */
  part?: number
}) {
  const heights = useMemo(() => {
    const n = Math.min(bars, peaks.length)
    return Array.from({ length: n }, (_, i) => {
      const group = peaks.slice(
        Math.floor((i * peaks.length) / n),
        Math.floor(((i + 1) * peaks.length) / n)
      )
      return Math.max(...group)
    })
  }, [peaks, bars])
  const on = part === undefined ? 0 : Math.round(part * heights.length)
  return (
    <span data-slot="wave" role="img" aria-hidden>
      {heights.map((v, i) => (
        <i
          key={i}
          data-on={i < on || undefined}
          style={{ "--v": v } as CSSProperties}
        />
      ))}
    </span>
  )
}

const AUDIO_BARS = 64

/** 音频播放条：播放键、名字、波形、时间 */
export function AudioPlayer({
  src,
  name,
  peaks,
  autoPlay,
  inPreview,
  actionId = "audio",
}: {
  src: string
  name: string
  peaks?: number[]
  autoPlay?: boolean
  inPreview?: boolean
  /** 键的编号的第一段 */
  actionId?: string
}) {
  const box = useRef<HTMLDivElement>(null)
  const audio = useRef<HTMLAudioElement>(null)
  const { now, of, act } = usePlayback(audio)
  useKeys(
    box,
    { act, at: now.at, length: now.length },
    { always: inPreview, arrows: !inPreview }
  )
  const { playing, broken } = now
  return (
    <div ref={box} data-slot="player-audio" data-user-content>
      <audio
        ref={audio}
        src={src}
        autoPlay={autoPlay}
        preload="metadata"
        {...of}
      />
      <IconKey
        icon={
          broken
            ? AlertIcon
            : now.waiting && playing
              ? LoadingIcon
              : playing
                ? PauseIcon
                : PlayIcon
        }
        name={broken ? "没取到，重试" : playing ? "暂停" : "播放"}
        data-action-id={`${actionId}.${broken ? "retry" : "toggle"}`}
        variant={broken ? "ghost" : "default"}
        size="icon"
        className={
          broken
            ? "text-destructive"
            : now.waiting && playing
              ? "[&_svg]:animate-spin"
              : undefined
        }
        onClick={broken ? act.again : act.toggle}
      />
      <Clip className="max-w-40">{name}</Clip>
      <Scrub
        at={now.at}
        length={now.length}
        loaded={now.loaded}
        data-action-id={`${actionId}.seek`}
        onSeek={act.seek}
        onHold={act.hold}
        onDrop={act.drop}
      >
        <Wave
          peaks={peaks}
          bars={AUDIO_BARS}
          part={now.length ? now.at / now.length : 0}
        />
      </Scrub>
      <span
        data-slot="audio-time"
        data-long={now.length >= 3600 || undefined}
        className="text-muted-foreground"
      >
        {clock(now.at)} <span data-total>/ {clock(now.length)}</span>
      </span>
    </div>
  )
}

/** 卡片里的视频：指针移上来才有，从头循环放，默认静音；底边一条能拖的细进度条 */
export function CardClip({
  src,
  sound,
  onPlaying,
  actionId = "clip",
}: {
  src: string
  sound: boolean
  onPlaying: (yes: boolean) => void
  /** 进度条的编号的第一段 */
  actionId?: string
}) {
  const video = useRef<HTMLVideoElement>(null)
  const { now, of, act } = usePlayback(video)
  const told = useRef(onPlaying)
  useEffect(() => {
    told.current = onPlaying
  })
  useEffect(() => () => told.current(false), [])
  return (
    <>
      <video
        ref={video}
        data-slot="media-clip"
        data-ready={(now.ready && !now.broken) || undefined}
        src={src}
        muted={!sound}
        autoPlay
        loop
        playsInline
        {...of}
        onLoadedData={() => {
          of.onLoadedData()
          onPlaying(true)
        }}
      />
      {now.ready && !now.broken && (
        <Scrub
          at={now.at}
          length={now.length}
          data-action-id={`${actionId}.seek`}
          onSeek={act.seek}
          onHold={act.hold}
          onDrop={act.drop}
        />
      )}
    </>
  )
}
