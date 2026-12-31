import { useSyncExternalStore } from "react"

/** 地址栏 # 后面的名字，和旧页面一样 */
export const PAGES = [
  "overview",
  "accounts",
  "machines",
  "keys",
  "requests",
  "docs",
  "events",
  "settings",
] as const
export type Page = (typeof PAGES)[number]

export const PAGE_NAME: Record<Page, string> = {
  overview: "总览",
  accounts: "账号池",
  machines: "接入机器",
  keys: "调用方 Key",
  requests: "请求明细",
  docs: "接口文档",
  events: "事件日志",
  settings: "设置",
}

export const pageNow = (): Page =>
  PAGES.find((page) => page === location.hash.slice(1)) ?? "overview"
export const hrefOf = (page: Page) => `#${page}`

const watch = (tell: () => void) => {
  window.addEventListener("hashchange", tell)
  return () => window.removeEventListener("hashchange", tell)
}
export const usePage = () => useSyncExternalStore(watch, pageNow)

/** 从别的页点过来，要账号池先筛成什么、打开谁 */
export type Ask = { n: number; range?: "usable" | "attention" | "disabled"; status?: string; email?: string }
/** 要请求明细先筛成什么 */
export type CallAsk = { n: number; key?: string; result?: "ok" | "failed" }
let ask: Ask = { n: 0 }
let callAsk: CallAsk = { n: 0 }
const asked = new Set<() => void>()
const listen = (tell: () => void) => {
  asked.add(tell)
  return () => asked.delete(tell)
}
export function goAccounts(next: Omit<Ask, "n">) {
  ask = { ...next, n: ask.n + 1 }
  for (const tell of asked) tell()
  location.hash = "accounts"
}
export function goCalls(next: Omit<CallAsk, "n">) {
  callAsk = { ...next, n: callAsk.n + 1 }
  for (const tell of asked) tell()
  location.hash = "requests"
}
export const useAsk = () => useSyncExternalStore(listen, () => ask)
export const useCallAsk = () => useSyncExternalStore(listen, () => callAsk)
