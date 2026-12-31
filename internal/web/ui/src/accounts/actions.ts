import { useSyncExternalStore } from "react"
import { toast } from "sonner"

import { api, whyOf, type Account } from "@/api"
import { toastUndo } from "@/components/kit/toaster"
import { reloadPool } from "@/store"

export type Act = "current" | "refresh" | "recheck" | "enabled" | "remove"

const pathOf = (a: Account) => `/api/accounts/${encodeURIComponent(a.email)}`

/** 正在做的：邮箱加动作 */
let busy: ReadonlySet<string> = new Set()
const heard = new Set<() => void>()
function mark(keys: string[], on: boolean) {
  const next = new Set(busy)
  for (const key of keys) if (on) next.add(key)
    else next.delete(key)
  busy = next
  for (const tell of heard) tell()
}
const keyOf = (a: Account, act: Act) => `${act}:${a.email}`

export const useBusy = () =>
  useSyncExternalStore(
    (tell) => {
      heard.add(tell)
      return () => heard.delete(tell)
    },
    () => busy
  )
export const isBusy = (now: ReadonlySet<string>, a: Account, act: Act) =>
  now.has(keyOf(a, act))

/** 一次最多同时发几个 */
const AT_ONCE = 4

/** 对一个或几个号做同一件事。返回没做成的原因，都成了是空的 */
async function run(who: Account[], act: Act, send: (a: Account) => Promise<unknown>) {
  const todo = who.filter((a) => !busy.has(keyOf(a, act)))
  mark(todo.map((a) => keyOf(a, act)), true)
  const failed: string[] = []
  const line = [...todo]
  await Promise.all(
    Array.from({ length: Math.min(AT_ONCE, line.length) }, async () => {
      for (let a = line.shift(); a; a = line.shift()) {
        try {
          await send(a)
        } catch (error) {
          failed.push(whyOf(error))
        } finally {
          mark([keyOf(a, act)], false)
        }
      }
    })
  )
  await reloadPool()
  return failed
}

function tell(done: string, name: string, who: Account[], failed: string[]) {
  if (!failed.length) toast.success(who.length > 1 ? `${done} ${who.length} 个` : done)
  else if (who.length === 1) toast.error(`${name}失败：${failed[0]}`)
  else toast.error(`${name}：${failed.length} 个失败，${failed[0]}`)
}

export async function setCurrent(a: Account) {
  tell("已设为当前", "设为当前", [a], await run([a], "current", (one) =>
    api("POST", `${pathOf(one)}/current`)))
}
export async function refresh(who: Account[]) {
  tell("额度已刷新", "刷新额度", who, await run(who, "refresh", (one) =>
    api("POST", `${pathOf(one)}/refresh`)))
}
export async function recheck(a: Account) {
  tell("已重新检查", "重新检查", [a], await run([a], "recheck", (one) =>
    api("POST", `${pathOf(one)}/recheck`)))
}
const switchTo = (who: Account[], enabled: boolean) =>
  run(who, "enabled", (one) => api("POST", `${pathOf(one)}/enabled`, { enabled }))
/** 能撤回，直接做 */
export async function setEnabled(who: Account[], enabled: boolean) {
  const name = enabled ? "启用" : "禁用"
  const failed = await switchTo(who, enabled)
  if (failed.length) return tell(`已${name}`, name, who, failed)
  toastUndo(
    who.length > 1 ? `已${name} ${who.length} 个` : `已${name}`,
    () => {
      switchTo(who, !enabled).then((bad) => bad.length && tell("", "撤销", who, bad))
    },
    "account.undo"
  )
}
export async function remove(who: Account[]) {
  tell("已删除", "删除", who, await run(who, "remove", (one) =>
    api("DELETE", pathOf(one))))
}
