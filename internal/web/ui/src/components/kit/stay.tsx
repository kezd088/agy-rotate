import { useEffect, useState } from "react"

/** 停多久再收、再关，单位毫秒。数在 design/动效.md 的 motion 里，由主题带过来 */
export const stay = (
  name:
    | "toast"
    | "toast-act"
    | "toast-undone"
    | "dialog-done"
    | "save-done"
    | "spin-wait"
    | "spin-least"
    | "player-hide"
) =>
  Number(
    getComputedStyle(document.documentElement).getPropertyValue(
      `--stay-${name}`
    )
  )

/** 主题里写的一段时长，换成毫秒。打包会把 300ms 改写成 .3s，不能直接拿数 */
export function paceOf(style: CSSStyleDeclaration, name: string) {
  const value = style.getPropertyValue(name).trim()
  return Number.parseFloat(value) * (value.endsWith("ms") ? 1 : 1000) || 0
}

/** 眼前已经有内容时怎么等：过了 300 毫秒还没回来才叫 show，出了至少留 500 毫秒再交结果，快的不闪一下 */
export async function waitFor<T>(job: Promise<T>, show: () => void) {
  let since: number | null = null
  const timer = setTimeout(() => {
    since = performance.now()
    show()
  }, stay("spin-wait"))
  try {
    return await job
  } finally {
    clearTimeout(timer)
    if (since !== null) {
      const left = stay("spin-least") - (performance.now() - since)
      if (left > 0) await new Promise((done) => setTimeout(done, left))
    }
  }
}

/** 同一个等法，给只知道「在不在等」的地方：返回等待的样子这时该不该在 */
export function useWaiting(busy: boolean) {
  const [since, setSince] = useState<number | null>(null)
  useEffect(() => {
    if (busy === (since !== null)) return
    const left = busy
      ? stay("spin-wait")
      : stay("spin-least") - (performance.now() - since!)
    const timer = setTimeout(
      () => setSince(busy ? performance.now() : null),
      Math.max(0, left)
    )
    return () => clearTimeout(timer)
  }, [busy, since])
  return since !== null
}
