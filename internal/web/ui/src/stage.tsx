import {
  Activity,
  createContext,
  useContext,
  useEffect,
  useRef,
  useState,
  type ReactNode,
} from "react"
import { cn } from "cn"

const Away = createContext(false)
/** 这一页正在淡出或已经换走。抽屉、对话框挂在页面外面，不跟着淡，照它关上 */
export const useAway = () => useContext(Away)

/** 主区换页：旧页盖在新页上原地淡出，新页跟着原地显出来，外壳不动。
    页面建一次就留着，回来时筛选、滚动都在；淡到一半又点别的、又点回来，从当时的深浅接着走 */
export function Stage<Page extends string>({
  page,
  warm,
  children,
}: {
  page: Page
  /** 内容重的页：首屏出来以后先在后台建好，第一次点也不等 */
  warm: Page[]
  children: (page: Page) => ReactNode
}) {
  const [built, setBuilt] = useState([page])
  // 从下到上叠着的页，平时只有一张
  const [stack, setStack] = useState([page])
  if (!built.includes(page)) setBuilt([...built, page])
  if (!stack.includes(page)) setStack([page, ...stack])
  const at = stack.indexOf(page)

  useEffect(() => {
    setBuilt((now) => [...now, ...warm.filter((name) => !now.includes(name))])
  }, [warm])

  const box = useRef<HTMLDivElement>(null)
  // 旧页淡完、它的抽屉也滑完了，才把旧页收起来
  useEffect(() => {
    if (stack.length === 1) return
    let stale = false
    const moving = () =>
      [
        ...(box.current?.children ?? []),
        ...document.querySelectorAll('[data-slot="sheet-content"]'),
      ].flatMap((el) => el.getAnimations())
    async function settle() {
      for (let all = moving(); all.length && !stale; all = moving())
        await Promise.allSettled(all.map((one) => one.finished))
      if (!stale) setStack([page])
    }
    settle()
    return () => {
      stale = true
    }
  }, [page, stack])

  return (
    <div ref={box} className="relative min-h-0 flex-1">
      {built.map((name) => {
        const level = stack.indexOf(name)
        return (
          <Activity key={name} mode={level < 0 ? "hidden" : "visible"}>
            <div
              data-slot="page-layer"
              inert={name !== page}
              style={{ zIndex: level }}
              className={cn(
                "absolute inset-0 isolate flex flex-col bg-background transition-opacity ease-in-out",
                level > at && "opacity-0"
              )}
            >
              <Away value={name !== page}>{children(name)}</Away>
            </div>
          </Activity>
        )
      })}
    </div>
  )
}
