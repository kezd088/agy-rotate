import {
  useEffect,
  useRef,
  useState,
  type ComponentProps,
  type CSSProperties,
  type MouseEvent,
  type PointerEvent,
  type WheelEvent,
} from "react"
import { Dialog as DialogPrimitive } from "@base-ui/react/dialog"
import { ScrollArea as ScrollAreaPrimitive } from "@base-ui/react/scroll-area"

import { IconKey } from "@/components/kit/icon-key"
import {
  ChevronLeftIcon,
  ChevronRightIcon,
  PlayIcon,
  VolumeIcon,
  XIcon,
} from "@/components/kit/icons"
import { canOpen, type Media } from "@/components/kit/media"
import { Picture, oneThumb } from "@/components/kit/media-picture"
import { AudioPlayer, Player } from "@/components/kit/media-player"
import { ScrollArea, ScrollBar } from "@/components/ui/scroll-area"

/** 最多放大几倍 */
const MOST = 8
/** 挪过这么多才算拖 */
const DRIFT = 3
const REST = { k: 1, x: 0, y: 0 }

/** 滚轮以指针为中心缩放，放大后能拖，拖到边就停。摊到铺满取景框的那一层上 */
function useZoom() {
  const [view, setView] = useState(REST)
  const from = useRef<{ x: number; y: number } | null>(null)
  const start = useRef({ x: 0, y: 0 })
  const dragged = useRef(false)

  function put(el: HTMLElement, k: number, x: number, y: number) {
    const stage = el.closest<HTMLElement>('[data-slot="preview-stage"]')!
    const most = {
      x: Math.max(0, (el.offsetWidth * k - stage.clientWidth) / 2),
      y: Math.max(0, (el.offsetHeight * k - stage.clientHeight) / 2),
    }
    setView({
      k,
      x: Math.min(most.x, Math.max(-most.x, x)),
      y: Math.min(most.y, Math.max(-most.y, y)),
    })
  }
  const leave = () => {
    from.current = null
  }

  return {
    "data-zoomed": view.k > 1 || undefined,
    style: {
      "--k": view.k,
      "--x": `${view.x}px`,
      "--y": `${view.y}px`,
    } as CSSProperties,
    onWheel(e: WheelEvent<HTMLElement>) {
      const el = e.currentTarget
      // 倍速菜单挂在别处，事件照样冒上来；全屏时不缩放
      if (!el.contains(e.target as Node) || document.fullscreenElement) return
      const k = Math.min(MOST, Math.max(1, view.k * Math.exp(-e.deltaY / 400)))
      if (k === view.k) return
      const frame = el
        .closest('[data-slot="preview-frame"]')!
        .getBoundingClientRect()
      const grow = 1 - k / view.k
      // 指针底下的那一点不动
      const dx = e.clientX - (frame.left + frame.width / 2 + view.x)
      const dy = e.clientY - (frame.top + frame.height / 2 + view.y)
      put(el, k, view.x + dx * grow, view.y + dy * grow)
    },
    onPointerDown(e: PointerEvent<HTMLElement>) {
      dragged.current = false
      const at = e.target as HTMLElement
      if (view.k === 1 || e.button || !e.currentTarget.contains(at)) return
      if (document.fullscreenElement) return
      // 按住的还是画面自己：没挪就松手，照样是点了一下画面
      at.setPointerCapture(e.pointerId)
      start.current = { x: e.clientX, y: e.clientY }
      from.current = { x: e.clientX - view.x, y: e.clientY - view.y }
    },
    onPointerMove(e: PointerEvent<HTMLElement>) {
      if (!from.current) return
      const { x, y } = start.current
      if (Math.hypot(e.clientX - x, e.clientY - y) > DRIFT)
        dragged.current = true
      put(
        e.currentTarget,
        view.k,
        e.clientX - from.current.x,
        e.clientY - from.current.y
      )
    },
    onPointerUp: leave,
    onPointerCancel: leave,
    /** 拖完松手跟着来的那一下不算点画面 */
    onClickCapture(e: MouseEvent) {
      if (dragged.current) e.stopPropagation()
      dragged.current = false
    },
  }
}

/** 一张图：大图没到先把已有的小图放大垫着，不模糊 */
function Still({ of, actionId }: { of: Media; actionId: string }) {
  const zoom = useZoom()
  const low = oneThumb(of.thumb) ?? of.tiny
  return (
    <div data-slot="preview-still" {...zoom}>
      {low && <img src={low} alt="" draggable={false} />}
      <Picture src={of.src} fit="contain" wait={!low} actionId={actionId} />
    </div>
  )
}

/** 一条视频：只放大画面，放大了控件条收起，点画面照样播停 */
function Film(player: ComponentProps<typeof Player>) {
  const zoom = useZoom()
  return (
    <div data-slot="preview-film" {...zoom}>
      <Player {...player} size="lg" inPreview />
    </div>
  )
}

/** 缩略条：竖着的滚轮横着走 */
function sideways(e: WheelEvent<HTMLElement>) {
  // 本来就横着的（触控板、按住 Shift）浏览器自己会滚
  if (Math.abs(e.deltaY) <= Math.abs(e.deltaX)) return
  const view = e.currentTarget.querySelector(
    '[data-slot="scroll-area-viewport"]'
  )
  view?.scrollBy({ left: e.deltaMode ? e.deltaY * 16 : e.deltaY })
}

/** 宽比高：给了尺寸照尺寸，没给从小图量，再没有按竖屏 */
function useRatio(of: Media | undefined) {
  const low = oneThumb(of?.thumb)
  const [read, setRead] = useState<{ low: string; ratio: number }>()
  const given = of?.width && of.height ? of.width / of.height : undefined
  useEffect(() => {
    if (given || !low) return
    const img = new Image()
    img.onload = () =>
      img.naturalHeight &&
      setRead({ low, ratio: img.naturalWidth / img.naturalHeight })
    img.src = low
    return () => {
      img.onload = null
    }
  }, [given, low])
  return given ?? (read && read.low === low ? read.ratio : 9 / 16)
}

/** 点开看。同一组的能前后翻，下面一条缩略图；open 是开着的那张的 id，null 是关上 */
export function MediaPreview({
  items,
  open,
  onOpen,
  actionId = "preview",
}: {
  /** 同一组的，照网格里的次序；还没有结果的自动跳过 */
  items: Media[]
  open: string | null
  onOpen: (id: string | null) => void
  /** 键的编号的第一段 */
  actionId?: string
}) {
  const popup = useRef<HTMLDivElement>(null)
  const strip = useRef<HTMLDivElement>(null)
  // 关的时候还在淡出，内容留着刚才那张
  const [last, setLast] = useState(open)
  if (open !== null && open !== last) setLast(open)
  const group = items.filter(canOpen)
  const at = group.findIndex((one) => one.id === last)
  const of = group[at] as Media | undefined
  const ratio = useRatio(of)
  const step = (by: number) => {
    const next = group[at + by] as Media | undefined
    if (at >= 0 && next) onOpen(next.id)
  }

  useEffect(() => {
    strip.current
      ?.querySelector("[aria-current]")
      ?.scrollIntoView({ block: "nearest", inline: "nearest" })
    // 翻到头，刚按的那个箭头没了，焦点落空：接回预览，方向键接着能用
    if (document.activeElement === document.body) popup.current?.focus()
  }, [last])

  // 一关就停，不等淡完卸掉
  useEffect(() => {
    if (open !== null) return
    popup.current
      ?.querySelectorAll<HTMLMediaElement>("video, audio")
      .forEach((el) => el.pause())
  }, [open])

  const poster = (of && (oneThumb(of.thumb) ?? of.tiny)) ?? ""
  return (
    <DialogPrimitive.Root
      open={open !== null && !!of}
      onOpenChange={(next) => !next && onOpen(null)}
    >
      <DialogPrimitive.Portal>
        <DialogPrimitive.Backdrop
          data-slot="preview-shade"
          className="fixed inset-0 z-50"
        />
        <DialogPrimitive.Popup
          ref={popup}
          initialFocus={popup}
          data-slot="preview"
          data-action-id={`${actionId}.backdrop`}
          data-user-content
          data-group={group.length > 1 || undefined}
          aria-label={of?.name}
          className="fixed inset-0 z-50 outline-none!"
          onKeyDown={(e) => {
            const by = { ArrowLeft: -1, ArrowRight: 1 }[e.key]
            if (!by || e.defaultPrevented) return
            e.preventDefault()
            step(by)
          }}
          // 点媒体、键、滚动条以外的地方关
          onClick={(e) =>
            !(e.target as HTMLElement).closest(
              '[data-slot="preview-frame"], [data-slot="scroll-area-scrollbar"], button'
            ) &&
            e.currentTarget.contains(e.target as Node) &&
            onOpen(null)
          }
        >
          {of && (
            <div data-slot="preview-stage">
              {/* 点画面不关，另写一个编号，不算成点空白处 */}
              <div
                key={of.id}
                data-slot="preview-frame"
                data-action-id={`${actionId}.frame`}
                data-audio={of.kind === "audio" || undefined}
                style={{ "--ratio": ratio } as CSSProperties}
              >
                {of.kind === "image" && (
                  <Still of={of} actionId={`${actionId}-picture`} />
                )}
                {of.kind === "video" && (
                  <Film
                    src={of.src!}
                    poster={poster}
                    ratio={String(ratio)}
                    actionId={`${actionId}-player`}
                    autoPlay={open !== null}
                  />
                )}
                {of.kind === "audio" && (
                  <AudioPlayer
                    src={of.src!}
                    name={of.name}
                    peaks={of.peaks}
                    actionId={`${actionId}-audio`}
                    autoPlay={open !== null}
                    inPreview
                  />
                )}
                <span data-slot="preview-close">
                  <IconKey
                    data-on-media
                    icon={XIcon}
                    name="关闭"
                    data-action-id={`${actionId}.close`}
                    onClick={() => onOpen(null)}
                  />
                </span>
              </div>
              {/* 翻到头，那一边的不出 */}
              {([-1, 1] as const)
                .filter((by) => group[at + by])
                .map((by) => (
                  <span key={by} data-slot="preview-step" data-by={by}>
                    <IconKey
                      data-on-media
                      icon={by < 0 ? ChevronLeftIcon : ChevronRightIcon}
                      name={by < 0 ? "上一张" : "下一张"}
                      data-action-id={`${actionId}.${by < 0 ? "prev" : "next"}`}
                      onClick={() => step(by)}
                    />
                  </span>
                ))}
            </div>
          )}
          {group.length > 1 && (
            <div ref={strip} data-slot="preview-strip" onWheel={sideways}>
              <ScrollArea className="size-full">
                <ScrollAreaPrimitive.Content data-slot="preview-thumbs">
                  {group.map((one) => (
                    <button
                      key={one.id}
                      type="button"
                      data-action-id={`${actionId}.pick`}
                      aria-label={one.name}
                      aria-current={one.id === last || undefined}
                      onClick={() => onOpen(one.id)}
                    >
                      {one.kind === "audio" ? (
                        <VolumeIcon />
                      ) : (
                        <Picture src={one.tiny ?? one.thumb} still />
                      )}
                      {one.kind === "video" && <PlayIcon />}
                    </button>
                  ))}
                </ScrollAreaPrimitive.Content>
                <ScrollBar orientation="horizontal" />
              </ScrollArea>
            </div>
          )}
        </DialogPrimitive.Popup>
      </DialogPrimitive.Portal>
    </DialogPrimitive.Root>
  )
}
