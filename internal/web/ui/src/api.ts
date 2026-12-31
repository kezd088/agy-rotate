export type Group = "gemini" | "3p"
export type Counts = {
  requests: number
  errors: number
  promptTokens: number
  completionTokens: number
  totalTokens: number
}
export type Bucket = {
  bucketId?: string
  window?: string
  remaining: number
  resetTime?: string
}
export type Account = {
  email: string
  note?: string
  status: string
  statusDetail?: string
  validationUrl?: string
  enabled: boolean
  tierName?: string
  paidTier?: string
  quota?: { fetchedAt?: string; groups?: { group: Group; buckets?: Bucket[] }[] }
  cooldowns?: { group: Group; until: string; reason?: string }[]
  currentFor?: Group[]
  checkedAt?: string
  lastUsedAt?: string
  requests24h?: { total: number; errors: number }
  inflight?: number
  /** 实际生效的单号并发上限（账号自己的，没设就是全局的） */
  max_concurrent?: number
  /** 账号自己设的最大并发；0 是跟随全局 */
  max_concurrency?: number
  /** 调度优先级，越小越先被选中；默认 0 */
  priority?: number
  /** 调度权重，至少 1；越大分到的流量越多 */
  weight?: number
  /** 负载系数；0 表示按最大并发数 */
  load_factor?: number
  /** true 表示不参与路由（仍检查、刷新额度） */
  routing_off?: boolean
}
export type PoolEvent = {
  id: number
  time: string
  kind: string
  email?: string
  group?: Group
  detail: string
}
export type KeyUsage = {
  name: string
  key: string
  keyId: string
  /** 现在能不能用来调用 */
  active: boolean
  /** 这里新建的，能停用、删除；服务器配置里的和已删除的是 false */
  managed: boolean
  /** 分组路径，用 / 分上下级；空是未分组 */
  group: string
  createdAt?: string
  today: Counts
  week: Counts
  total: Counts
  lastUsedAt?: string
  models: ({ model: string } & Counts)[]
}
/** 一次对话请求；不含提问和回答 */
export type Call = {
  id: number
  time: string
  keyId: string
  model: string
  email?: string
  status: number
  failed: boolean
  durationMs: number
  /** 多久开始有内容；没有内容是 0 */
  firstMs: number
  promptTokens: number
  completionTokens: number
  totalTokens: number
  error?: string
}
/** total、errors 不受「只看成功、失败」影响；calls 是最新的那一段 */
export type CallPage = { calls: Call[]; total: number; errors: number }
export type CallHour = { time: string; requests: number; errors: number; firstMs: number }
export type PoolState = {
  now: string
  /** 每组最近一次成功用的账号 */
  lastUsed: Partial<Record<Group, { email: string; time: string }>>
  threshold: number
  current: Partial<Record<Group, string>>
  accounts: Account[]
  events: PoolEvent[]
  keyUsage: KeyUsage[]
}
export type Machine = {
  id: string
  name?: string
  enabled: boolean
  tokenPrefix?: string
  createdAt?: string
  lastSeenAt?: string
  clientVersion?: string
  lastIp?: string
  note?: string
}
export type Session = { machineId: string; sessionId: string; releasedAt?: string }
/** manual：授权完不会自己跳回来，要把页面上的授权码贴回来 */
export type Login = { url: string; state: string; manual?: boolean }
export type NewKey = { key: string; keyId: string }
export type LoginResult = { done: boolean; error?: string; account?: Account }

export class ApiError extends Error {
  status: number
  constructor(message: string, status: number) {
    super(message)
    this.status = status
  }
}

const { authEnabled, proxyAddr, publicUrl, models } = document.body.dataset
/** 没启用管理员登录时，登录、退出和机器这几个接口都不存在 */
export const AUTH = authEnabled !== "false"
/** 对外的地址，以服务器配置为准：从别的地址打开看板时，地址栏里的那个给不了别人用 */
export const SITE = publicUrl || location.origin
/** 模型接口的地址，填到调用方的 base_url */
export const API_BASE = `${SITE}/v1`
export const MODELS = models ? models.split(",") : []
/** 本机代理的地址，服务端写在页面上 */
export const PROXY = `http://${proxyAddr || "<代理地址>"}`

const csrfToken = () =>
  decodeURIComponent(
    document.cookie
      .split(";")
      .map((one) => one.trim())
      .find((one) => one.startsWith("agy_rotate_csrf="))
      ?.slice("agy_rotate_csrf=".length) ?? ""
  )

export async function api<T = unknown>(
  method: "GET" | "POST" | "DELETE",
  path: string,
  body?: unknown
): Promise<T> {
  const headers: Record<string, string> = { "X-Agy-Rotate": "1" }
  if (body !== undefined) headers["Content-Type"] = "application/json"
  if (method !== "GET") headers["X-Agy-CSRF"] = csrfToken()
  let response: Response
  try {
    response = await fetch(path, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
      cache: "no-store",
    })
  } catch {
    throw new ApiError("连不上服务", 0)
  }
  const data = await response.json().catch(() => null)
  if (response.status === 401 && !path.startsWith("/api/auth/")) {
    location.href = "/login"
    throw new ApiError("登录已过期", 401)
  }
  if (!response.ok)
    throw new ApiError(data?.error || `HTTP ${response.status}`, response.status)
  return data as T
}

export const whyOf = (error: unknown) =>
  error instanceof Error ? error.message : String(error)
