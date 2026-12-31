import type { CSSProperties } from "react"

import { Figure, Hint, None, fullTime } from "@/components/kit/values"
import { levelOf, pct, until, type Left } from "@/pool"

/** 额度还剩多少：条、百分数、多久后重置。KIT 的用量条画的是「已用」，这里画「剩余」，用同一根条 */
export function QuotaLeft({
  name,
  of,
  threshold,
  now,
  full,
}: {
  /** 读屏念的名字 */
  name: string
  of: Left | null
  threshold: number
  now: number
  /** 抽屉、总览里：重置写到几点几分 */
  full?: boolean
}) {
  if (!of) return <None />
  const { left, resetAt } = of
  const level = levelOf(left, threshold)
  const parts = (
    <>
      <span
        data-slot="meter"
        data-level={level}
        role="meter"
        aria-label={name}
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={Math.ceil(left * 100)}
        aria-valuetext={`剩 ${pct(left)}`}
        style={{ "--value": Math.ceil(left * 100) } as CSSProperties}
      />
      <span className="w-9 shrink-0 text-right">
        <Figure level={level}>{pct(left)}</Figure>
      </span>
      <span className={`shrink-0 text-muted-foreground tabular-nums ${full ? "w-28" : ""}`}>
        {resetAt !== null && (full ? `${until(resetAt, now)} · ${fullTime(resetAt).slice(5)}` : until(resetAt, now))}
      </span>
    </>
  )
  if (full || resetAt === null) return <span data-slot="pair">{parts}</span>
  return (
    <Hint
      tip={`${fullTime(resetAt)} 重置`}
      render={<span data-slot="pair" />}
    >
      {parts}
    </Hint>
  )
}
