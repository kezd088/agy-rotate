import { useEffect, useSyncExternalStore } from "react"

import {
  AUTH,
  ApiError,
  api,
  whyOf,
  type Machine,
  type PoolState,
  type Session,
} from "@/api"
import { pageNow } from "@/route"

const POLL = 10_000

export type Load = "loading" | "error" | "ready"
type Snapshot = {
  pool: PoolState | null
  load: Load
  /** 上一次没取到的原因；取到了是 null */
  why: string | null
  /** 上一次取到是什么时候 */
  updatedAt: number | null
  /** 没取过是 null；没取到时留着上一次的 */
  machines: Machine[] | null
  sessions: Session[] | null
  machineLoad: Load
}

let snap: Snapshot = {
  pool: null,
  load: "loading",
  why: null,
  updatedAt: null,
  machines: AUTH ? null : [],
  sessions: AUTH ? null : [],
  machineLoad: AUTH ? "loading" : "ready",
}
/** 服务器的钟减这台机器的钟 */
let skew = 0
const heard = new Set<() => void>()
const subscribe = (tell: () => void) => {
  heard.add(tell)
  return () => heard.delete(tell)
}
function put(part: Partial<Snapshot>) {
  snap = { ...snap, ...part }
  for (const tell of heard) tell()
}

/** 没变的那几条沿用上一次的对象，表里就不重画它们 */
function reuse<Row>(was: Row[], now: Row[], idOf: (row: Row) => string | number) {
  const old = new Map(was.map((row) => [idOf(row), row]))
  const kept = now.map((row) => {
    const before = old.get(idOf(row))
    return before && JSON.stringify(before) === JSON.stringify(row) ? before : row
  })
  return kept.length === was.length && kept.every((row, i) => row === was[i])
    ? was
    : kept
}

let loading: Promise<void> | null = null
export function loadPool() {
  loading ??= readPool().finally(() => (loading = null))
  return loading
}
async function readPool() {
  try {
    const got = await api<PoolState>("GET", "/api/state")
    skew = Date.parse(got.now) - Date.now() || 0
    const was = snap.pool
    put({
      pool: {
        ...got,
        current: got.current ?? {},
        lastUsed: got.lastUsed ?? {},
        accounts: reuse(was?.accounts ?? [], got.accounts ?? [], (a) => a.email),
        events: reuse(was?.events ?? [], got.events ?? [], (e) => e.id),
        keyUsage: reuse(was?.keyUsage ?? [], got.keyUsage ?? [], (k) => k.keyId),
      },
      load: "ready",
      why: null,
      updatedAt: Date.now(),
    })
  } catch (error) {
    put({ load: "error", why: whyOf(error) })
  }
}
/** 改完以后再取：正在取的那一次可能是改之前的，等它完了重新取一次 */
export async function reloadPool() {
  await loading
  await loadPool()
}

let turn = 0
export async function loadMachines() {
  if (!AUTH) return
  const mine = ++turn
  const [machines, sessions] = await Promise.allSettled([
    api<Machine[] | null>("GET", "/api/admin/machines"),
    api<Session[] | null>("GET", "/api/admin/sessions"),
  ])
  // 后发的已经回来了，这一份是旧的
  if (mine !== turn) return
  // 没开网关管理的部署没有这个接口，当作一台都没有
  const missing =
    machines.status === "rejected" &&
    machines.reason instanceof ApiError &&
    machines.reason.status === 404
  put({
    ...(machines.status === "fulfilled" && {
      machines: reuse(snap.machines ?? [], machines.value ?? [], (m) => m.id),
    }),
    ...(missing && { machines: snap.machines ?? [] }),
    ...(sessions.status === "fulfilled" && { sessions: sessions.value ?? [] }),
    machineLoad: machines.status === "fulfilled" || missing ? "ready" : "error",
  })
}

const wantsMachines = () => ["overview", "machines"].includes(pageNow())

/** 隔 10 秒取一次；页面在后台时不取，切回来马上取 */
export function usePolling() {
  useEffect(() => {
    const refresh = () => {
      if (document.hidden) return
      loadPool()
      if (wantsMachines()) loadMachines()
    }
    const turned = () => wantsMachines() && loadMachines()
    refresh()
    const timer = setInterval(refresh, POLL)
    document.addEventListener("visibilitychange", refresh)
    window.addEventListener("hashchange", turned)
    return () => {
      clearInterval(timer)
      document.removeEventListener("visibilitychange", refresh)
      window.removeEventListener("hashchange", turned)
    }
  }, [])
}

export const useStore = () => useSyncExternalStore(subscribe, () => snap)

const STEP = 30_000
let clock = Date.now()
const watchClock = (tell: () => void) => {
  const timer = setInterval(() => {
    clock = Date.now()
    tell()
  }, STEP)
  const stop = subscribe(tell)
  return () => {
    clearInterval(timer)
    stop()
  }
}
/** 服务器那边现在几点，半分钟走一下 */
export const useNow = () =>
  useSyncExternalStore(watchClock, () => Math.floor((clock + skew) / STEP) * STEP)
