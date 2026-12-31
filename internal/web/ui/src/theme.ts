import { useSyncExternalStore } from "react"

import { fadeTheme } from "@/components/kit/theme-fade"

export type Theme = "light" | "dark"

/** 和旧页面同一个名字，换前端以后各人选过的明暗还在 */
const KEY = "agy-rotate.theme"
const DARK = window.matchMedia("(prefers-color-scheme: dark)")
const heard = new Set<() => void>()

function kept(): Theme | null {
  try {
    const value = localStorage.getItem(KEY)
    return value === "light" || value === "dark" ? value : null
  } catch {
    return null
  }
}
/** 没选过的跟系统 */
const now = (): Theme => kept() ?? (DARK.matches ? "dark" : "light")
let theme = now()

function put(next: Theme) {
  if (next === theme) return
  fadeTheme(() => {
    theme = next
    const { classList } = document.documentElement
    classList.remove("light", "dark")
    classList.add(next)
    for (const tell of heard) tell()
  })
}

export function setTheme(next: Theme) {
  try {
    localStorage.setItem(KEY, next)
  } catch {
    // 存不了就只管这一次
  }
  put(next)
}

DARK.addEventListener("change", () => put(now()))
window.addEventListener("storage", (e) => e.key === KEY && put(now()))

export const useTheme = () =>
  useSyncExternalStore(
    (tell) => {
      heard.add(tell)
      return () => heard.delete(tell)
    },
    () => theme
  )
