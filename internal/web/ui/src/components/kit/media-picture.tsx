import { useEffect, useRef, useState } from "react"

import { IconTip } from "@/components/kit/icon-key"
import { ImageBrokenIcon, RefreshIcon } from "@/components/kit/icons"
import { Wait } from "@/components/kit/media-state"

/** 没取到先自己重取两次，各隔这么久 */
export const RETRY = [1000, 3000]
/** 看得见以后过这么久还没到，算一次没取到 */
const STALL = 15_000

/** 小图的三档，卡片只取这三档 */
export type Thumbs = string | Partial<Record<256 | 512 | 1024, string>>

const tiers = (thumbs: Thumbs) =>
  typeof thumbs === "string"
    ? []
    : Object.entries(thumbs).map(([width, src]) => ({ width, src }))

/** 单要一张时取中间那档 */
export const oneThumb = (thumbs: Thumbs | undefined) =>
  !thumbs || typeof thumbs === "string"
    ? thumbs
    : (thumbs[512] ?? thumbs[256] ?? thumbs[1024])

/** 没取到：灰裂图，悬停换成刷新，不写字 */
export const Broken = ({
  onRetry,
  actionId = "picture",
}: {
  onRetry: () => void
  /** 键的编号的第一段 */
  actionId?: string
}) => (
  <IconTip name="没取到，重试">
    <button
      type="button"
      data-slot="media-broken"
      data-action-id={`${actionId}.retry`}
      onClick={onRetry}
    >
      <ImageBrokenIcon />
      <RefreshIcon />
    </button>
  </IconTip>
)

/** 一个画面位：铺满外面那一层。先垫小图，原图到了淡入；没取到自己重取，再不行放裂图。
    没有地址时什么都不画 */
export function Picture({
  src,
  tiny,
  fit,
  wait,
  onSeen,
  actionId,
  still,
}: {
  src: Thumbs | undefined
  /** 最小的那张小图，放大模糊垫底 */
  tiny?: string
  /** 整张放下、四周露底；不写是铺满裁边 */
  fit?: "contain"
  /** 单看的大图：没有小图可垫时，等一会儿出小转圈 */
  wait?: boolean
  /** 真画出来了 */
  onSeen?: () => void
  /** 重试键的编号的第一段 */
  actionId?: string
  /** 自己放在一个键里面（预览的缩略条）：没取到只放裂图，不带重试键，键里不能再套键 */
  still?: boolean
}) {
  const url = oneThumb(src)
  const START = { url, tried: 0, is: "wait" as "wait" | "again" | "in" | "failed" }
  const [now, setNow] = useState(START)
  if (now.url !== url) setNow(START)
  const { is, tried } = now
  const box = useRef<HTMLSpanElement>(null)

  const miss = () =>
    setNow((at) =>
      at.is !== "wait"
        ? at
        : { ...at, is: at.tried < RETRY.length ? "again" : "failed" }
    )

  useEffect(() => {
    if (is !== "again") return
    const timer = setTimeout(
      () => setNow((at) => ({ ...at, tried: at.tried + 1, is: "wait" })),
      RETRY[tried]
    )
    return () => clearTimeout(timer)
  }, [is, tried])

  // 滚到看得见才开始取，也从那时起算
  useEffect(() => {
    if (is !== "wait" || !url) return
    let timer: ReturnType<typeof setTimeout> | undefined
    const eye = new IntersectionObserver((seen) => {
      if (!seen.some((one) => one.isIntersecting)) return
      eye.disconnect()
      timer = setTimeout(miss, STALL)
    })
    eye.observe(box.current!)
    return () => {
      eye.disconnect()
      clearTimeout(timer)
    }
  }, [is, tried, url])

  if (!url) return null
  const sizes = tiers(src!)
  return (
    <span ref={box} data-slot="media-picture" data-is={is} data-fit={fit}>
      {tiny && is !== "failed" && (
        <img data-tiny src={tiny} alt="" draggable={false} />
      )}
      {(is === "wait" || is === "in") && (
        <img
          key={tried}
          alt=""
          draggable={false}
          loading="lazy"
          decoding="async"
          sizes={sizes.length ? "212px" : undefined}
          srcSet={
            sizes.map((one) => `${one.src} ${one.width}w`).join(", ") ||
            undefined
          }
          src={url}
          onLoad={() => {
            setNow((at) => ({ ...at, is: "in" }))
            onSeen?.()
          }}
          onError={miss}
        />
      )}
      {wait && !tiny && <Wait on={is === "wait" || is === "again"} />}
      {is === "failed" &&
        (still ? (
          <span data-slot="media-broken" data-still>
            <ImageBrokenIcon />
          </span>
        ) : (
          <Broken onRetry={() => setNow(START)} actionId={actionId} />
        ))}
    </span>
  )
}
