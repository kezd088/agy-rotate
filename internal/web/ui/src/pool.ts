import type { Account, Bucket, Group } from "@/api"
import type { State, Tone } from "@/components/kit/values"

export const GROUPS: { id: Group; name: string; tone: Tone }[] = [
  { id: "gemini", name: "Gemini", tone: "info" },
  { id: "3p", name: "Claude/GPT", tone: "violet" },
]
export const groupName = (id: string) =>
  GROUPS.find((group) => group.id === id)?.name ?? id
export const groupTone = (id: string): Tone =>
  GROUPS.find((group) => group.id === id)?.tone ?? "neutral"

export const WINDOWS = [
  { id: "5h", name: "5h" },
  { id: "weekly", name: "7d" },
] as const

const STATUS: Record<string, { name: string; tone: State }> = {
  active: { name: "可用", tone: "success" },
  validation_required: { name: "需验证", tone: "pending" },
  reauth_required: { name: "需重新授权", tone: "destructive" },
  tos_suspended: { name: "被谷歌停用", tone: "destructive" },
  error: { name: "检查失败", tone: "destructive" },
}
export const STATUSES = Object.keys(STATUS)
export const statusOf = (id: string) =>
  STATUS[id] ?? { name: id || "未知", tone: "neutral" as const }

export const isUsable = (a: Account) => a.enabled && a.status === "active"
export const labelOf = (a: Account) => a.note || a.email

export const timeOf = (value: string | undefined) => {
  const at = value ? Date.parse(value) : NaN
  // Go 的零值是公元 1 年，不是一个真的时间
  return Number.isNaN(at) || at <= 0 ? null : at
}

/** 到了重置时间就当满的 */
export function leftOf(bucket: Bucket, now: number) {
  const reset = timeOf(bucket.resetTime)
  if (reset !== null && reset <= now) return 1
  return Math.min(1, Math.max(0, Number(bucket.remaining) || 0))
}

export type Left = { left: number; resetAt: number | null }
/** 这个号这一组这个窗口还剩多少；没有数据是 null */
export function quotaOf(
  a: Account,
  group: Group,
  window: string,
  now: number
): Left | null {
  const bucket = a.quota?.groups
    ?.find((one) => one.group === group)
    ?.buckets?.find((one) => one.window === window)
  if (!bucket) return null
  const reset = timeOf(bucket.resetTime)
  return {
    left: leftOf(bucket, now),
    resetAt: reset !== null && reset > now ? reset : null,
  }
}
/** 一组里最紧的那个窗口 */
export function groupLeft(a: Account, group: Group, now: number) {
  const buckets = a.quota?.groups?.find((one) => one.group === group)?.buckets
  return buckets
    ? buckets.reduce((least, one) => Math.min(least, leftOf(one, now)), 1)
    : null
}

/** 低于 30% 或换号阈值是偏低，两个里取高的 */
export const levelOf = (left: number, threshold: number) =>
  left <= 0 ? "over" : left < Math.max(0.3, threshold) ? "warn" : undefined

export function pct(left: number) {
  const n = Math.floor(left * 100)
  return left > 0 && n === 0 ? "<1%" : `${n}%`
}

const MINUTE = 60_000
/** 还有多久 */
export function until(at: number, now: number) {
  const minutes = Math.max(1, Math.round((at - now) / MINUTE))
  if (minutes < 60) return `${minutes}m`
  if (minutes < 48 * 60) return `${Math.round(minutes / 60)}h`
  return `${Math.round(minutes / 60 / 24)}d`
}

/** 850ms、2.1s */
export const took = (ms: number) => (ms < 1000 ? `${ms}ms` : `${(ms / 1000).toFixed(1)}s`)

/** 1.2K、3.4M */
export function short(n: number) {
  for (const [unit, size] of [
    ["B", 1e9],
    ["M", 1e6],
    ["K", 1e3],
  ] as const)
    if (n >= size) {
      const value = n / size
      return `${value >= 100 ? Math.floor(value) : Math.floor(value * 10) / 10}${unit}`
    }
  return String(n)
}

/** 上游给的网址只认 http、https */
export function safeUrl(value: string | undefined) {
  if (!value) return null
  try {
    const url = new URL(value, location.href)
    return ["http:", "https:"].includes(url.protocol) ? url.href : null
  } catch {
    return null
  }
}
export const openTab = (url: string) => window.open(url, "_blank", "noopener")
