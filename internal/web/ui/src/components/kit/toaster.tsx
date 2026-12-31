import {
  isValidElement,
  useEffect,
  useRef,
  type ComponentProps,
  type FocusEvent,
  type MouseEvent,
  type ReactNode,
} from "react"
import { toast, useSonner, type Action, type ToastT } from "sonner"

import { IconKey } from "@/components/kit/icon-key"
import {
  CopyIcon,
  DownloadIcon,
  ExternalIcon,
  RefreshIcon,
  UndoIcon,
  XIcon,
  type LucideIcon,
} from "@/components/kit/icons"
import { useRoom } from "@/components/kit/room"
import { stay } from "@/components/kit/stay"
import { Button } from "@/components/ui/button"
import { Toaster as Stage } from "@/components/ui/sonner"

/* 页面照常写 sonner 的 toast.success("已导出")。官方件只画台上那一条，这里定谁上台：
   屏幕上最多一条；不带键的被新的原位换掉，带键的占着台，后来的排队（design/浮层.md「轻提示」） */

declare module "sonner" {
  interface Action {
    /** 这个键的编号，整个写，比如 member.undo；不写照 ICONS 里的，没有的是 toast.action、toast.cancel。
        action、cancel 直接给 JSX 按钮的，这里代写不了，自己在按钮上写 data-action-id */
    actionId?: string
  }
}

const STAGE = "kit"

/** 有对应图标的动作只放图标，别的写字。id 是编号的最后一段 */
const ICONS: Record<string, { icon: LucideIcon; id: string }> = {
  撤销: { icon: UndoIcon, id: "undo" },
  重试: { icon: RefreshIcon, id: "retry" },
  打开: { icon: ExternalIcon, id: "open" },
  复制: { icon: CopyIcon, id: "copy" },
  下载: { icon: DownloadIcon, id: "download" },
}

/** 官方件按调的是哪个函数定图标 */
const SAY: Record<string, typeof toast.success | undefined> = {
  success: toast.success,
  info: toast.info,
  warning: toast.warning,
  error: toast.error,
  loading: toast.loading,
}

const hasKeys = (t: ToastT) => !!(t.action || t.cancel)

type OnStage = {
  /** 官方件里那一条的 id */
  id: string
  of: ToastT
  /** 带过键：撤销后换成的「已恢复」也占着台，收完才轮到下一条 */
  holds: boolean
  duration: number
}

/** asked 从新到旧。带键的照来的先后各出一次，不带键的只留最新一条，排在后面 */
function pick(asked: ToastT[], was: OnStage | null) {
  const held = was?.holds && asked.find((t) => t.id === was.of.id)
  return held || asked.findLast(hasKeys) || asked.at(0)
}

export function Toaster(props: ComponentProps<typeof Stage>) {
  const { toasts } = useSonner()
  // 订着：有抽屉时让到它左边的标记才有人写
  useRoom()
  const stage = useRef<OnStage | null>(null)
  const serial = useRef(0)

  useEffect(() => {
    const asked = toasts.filter((t) => t.toasterId !== STAGE)
    const was = stage.current
    const next = pick(asked, was)
    const latest = asked.find((t) => !hasKeys(t))
    for (const t of asked)
      if (t !== next && !hasKeys(t) && (t !== latest || t === was?.of))
        toast.dismiss(t.id)
    if (next === was?.of) return
    if (!next) {
      stage.current = null
      if (was) toast.dismiss(was.id)
      return
    }

    const keyed = hasKeys(next)
    const base = keyed
      ? Math.max(next.duration ?? 0, stay("toast-act"))
      : (next.duration ?? stay("toast"))
    // 同一句连着来只重新计时：官方件要时长变了才重新计，所以差 1 毫秒
    const again =
      !!was &&
      !was.holds &&
      !keyed &&
      was.of.title === next.title &&
      was.of.type === next.type
    const now: OnStage = {
      id: again ? was.id : `${STAGE}-${serial.current++}`,
      of: next,
      holds: keyed || (was?.of.id === next.id && was.holds),
      duration: again && was.duration === base ? base + 1 : base,
    }
    stage.current = now

    // 台上这一条自己收了，才算这件事完了；被换下去的不算
    const leave = (told?: (t: ToastT) => void) => {
      if (stage.current !== now) return
      told?.(next)
      toast.dismiss(next.id)
    }
    // toast.promise 的转圈和结果照普通的一条画；取消键和动作键一起由 Keys 画
    const plain = { ...next, promise: undefined, cancel: undefined }
    const say = SAY[next.type ?? ""] ?? toast.message
    const play = (duration: number) =>
      say(next.title, {
        ...plain,
        id: now.id,
        toasterId: STAGE,
        className: was && !again ? "toast-swap" : undefined,
        duration,
        icon: keyed ? <Ring key={duration} lasts={duration} /> : next.icon,
        action: keyed ? (
          <Keys
            of={next}
            onClose={() => leave(next.onDismiss)}
            onHold={() => play(Infinity)}
            onResume={() => stage.current === now && play(now.duration)}
          />
        ) : undefined,
        onAutoClose: () => leave(next.onAutoClose),
        onDismiss: () => leave(next.onDismiss),
      })
    play(now.duration)
    if (was && !again) toast.dismiss(was.id)
  }, [toasts])

  return (
    <Stage
      id={STAGE}
      position="top-right"
      containerAriaLabel="提示"
      // 官方的快捷键一按就不再计时，要鼠标划过才恢复，台上那条会一直占着
      hotkey={[]}
      {...props}
    />
  )
}

/** 还剩多久能撤回：一圈走完就收 */
const Ring = ({ lasts }: { lasts: number }) => (
  <svg data-slot="toast-ring" viewBox="0 0 16 16" aria-hidden>
    <circle cx="8" cy="8" r="7" />
    <circle
      cx="8"
      cy="8"
      r="7"
      pathLength="1"
      style={
        Number.isFinite(lasts)
          ? { animationDuration: `${lasts}ms` }
          : { animationName: "none" }
      }
    />
  </svg>
)

const isAction = (one: Action | ReactNode): one is Action =>
  !!one && typeof one === "object" && !isValidElement(one) && "label" in one

const nameOf = (one: Action) =>
  typeof one.label === "string" ? one.label : ""

const idOf = (one: Action | ReactNode, is: "action" | "cancel") =>
  isAction(one)
    ? (one.actionId ?? `toast.${ICONS[nameOf(one)]?.id ?? is}`)
    : undefined

function Keys({
  of,
  onClose,
  onHold,
  onResume,
}: {
  of: ToastT
  onClose: () => void
  onHold: () => void
  onResume: () => void
}) {
  const keyOf = (one: Action | ReactNode, is: "action" | "cancel") => {
    if (!isAction(one)) return one
    const name = nameOf(one)
    const press = (e: MouseEvent<HTMLButtonElement>) => {
      one.onClick(e)
      if (!e.defaultPrevented) onClose()
    }
    const known = ICONS[name]
    const own = idOf(one, is)!
    // 两个键的编号一样时，取消那个最后一段换成 cancel
    const actionId =
      is === "cancel" && own === idOf(of.action, "action")
        ? own.replace(/[^.]*$/, "cancel")
        : own
    return known ? (
      <IconKey
        icon={known.icon}
        name={name}
        data-action-id={actionId}
        onClick={press}
      />
    ) : (
      <Button
        variant="ghost"
        size="xs"
        data-action-id={actionId}
        onClick={press}
      >
        {one.label}
      </Button>
    )
  }
  const outside = (e: FocusEvent) =>
    !e.currentTarget.contains(e.relatedTarget as Node | null)
  return (
    <div
      data-slot="toast-keys"
      // 键盘走到键上就不计时，走开重新计
      onFocus={(e) =>
        outside(e) && e.target.matches(":focus-visible") && onHold()
      }
      onBlur={(e) => outside(e) && onResume()}
      // 先于键上的提示拿到，只收这一条，不关底下的抽屉、对话框
      onKeyDownCapture={(e) => {
        if (e.key !== "Escape") return
        e.stopPropagation()
        onClose()
      }}
    >
      {keyOf(of.cancel, "cancel")}
      {keyOf(of.action, "action")}
      <IconKey
        icon={XIcon}
        name="关闭"
        data-action-id="toast.close"
        onClick={onClose}
      />
    </div>
  )
}

/** 能撤回的事直接做，做完调它：轻提示带「撤销」，点了照 undo 放回去，原地换成「已恢复」。
    actionId 是撤销键的编号，整个写 */
export function toastUndo(
  text: string,
  undo: () => void,
  actionId = "toast.undo"
) {
  const id = toast.success(text, {
    action: {
      label: "撤销",
      actionId,
      onClick(e) {
        e.preventDefault()
        undo()
        toast.success("已恢复", {
          id,
          action: undefined,
          duration: stay("toast-undone"),
        })
      },
    },
  })
}
