import {
  createContext,
  useContext,
  useEffect,
  useRef,
  useState,
  type FormEvent,
  type ReactNode,
  type RefObject,
} from "react"

import { IconTip } from "@/components/kit/icon-key"
import { CheckIcon, LoadingIcon, XIcon } from "@/components/kit/icons"
import { stay, waitFor } from "@/components/kit/stay"
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog"
import { Button } from "@/components/ui/button"
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog"

type Guard = {
  /** 填了东西 */
  dirty: boolean
  /** 在提交，或者键上正停着对勾 */
  busy: boolean
}
const FREE: Guard = { dirty: false, busy: false }
const GuardOf = createContext<RefObject<Guard>>({ current: FREE })
/** 键的编号的第一段，DialogForm 跟着外面的 FormDialog 走 */
const ActionOf = createContext("dialog")

/** 要填几项的对话框，里面放一个 DialogForm。填了东西再关（Esc、点外面、取消），先问放弃还是继续填；提交着关不掉 */
export function FormDialog({
  open,
  onOpenChange,
  title,
  flow,
  actionId = "dialog",
  children,
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
  title: string
  /** 添加、导入这类流程面板：头上不放名字（只给读屏念），右上放关闭，打开第一眼就是输入。
      第一行右边给关闭键留 32 */
  flow?: boolean
  /** 键的编号的第一段；一页有两个对话框时各写各的 */
  actionId?: string
  children: ReactNode
}) {
  const guard = useRef(FREE)
  const [asking, setAsking] = useState(false)
  /** 第几次打开。没退完场又打开，也换一张新的表单，不接着上一张 */
  const [round, setRound] = useState({ open, n: 0 })
  if (round.open !== open) setRound({ open, n: round.n + (open ? 1 : 0) })
  return (
    <Dialog
      open={open}
      onOpenChange={(next, { event, cancel }) => {
        const { dirty, busy } = guard.current
        // 点轻提示不算点外面
        const onToast =
          event.target instanceof Element &&
          !!event.target.closest("[data-sonner-toaster]")
        if (next || !(dirty || busy || onToast)) return onOpenChange(next)
        cancel()
        if (dirty && !busy && !onToast) setAsking(true)
      }}
    >
      <DialogContent showCloseButton={false}>
        <DialogHeader className={flow ? "sr-only" : undefined}>
          <DialogTitle>{title}</DialogTitle>
        </DialogHeader>
        <GuardOf key={round.n} value={guard}>
          <ActionOf value={actionId}>{children}</ActionOf>
        </GuardOf>
        {/* 排在表单后面：打开时焦点落在第一个输入上，不落在它上面 */}
        {flow && (
          <IconTip name="关闭" side="bottom">
            <DialogClose
              data-slot="dialog-close"
              data-action-id={`${actionId}.close`}
              render={
                <Button
                  variant="ghost"
                  size="icon-sm"
                  className="absolute top-5 right-4.5"
                />
              }
            >
              <XIcon />
            </DialogClose>
          </IconTip>
        )}
        <AlertDialog open={open && asking} onOpenChange={setAsking}>
          <AlertDialogContent>
            <AlertDialogHeader>
              <AlertDialogTitle>放弃填的内容？</AlertDialogTitle>
            </AlertDialogHeader>
            <AlertDialogFooter>
              <AlertDialogCancel data-action-id={`${actionId}.keep`}>
                继续填
              </AlertDialogCancel>
              <AlertDialogAction
                data-action-id={`${actionId}.discard`}
                variant="destructive"
                onClick={() => {
                  setAsking(false)
                  onOpenChange(false)
                }}
              >
                放弃
              </AlertDialogAction>
            </AlertDialogFooter>
          </AlertDialogContent>
        </AlertDialog>
      </DialogContent>
    </Dialog>
  )
}

/** 对话框里的表单：几项加「取消」和提交键。成了先在键上换成对勾，停一拍再叫 onDone，由它关 */
export function DialogForm({
  submit,
  dirty,
  onSubmit,
  onDone,
  children,
}: {
  /** 提交键上的字 */
  submit: string
  /** 填了东西没有 */
  dirty: boolean
  /** 字段有错返回 false，错写在字段旁边；要等的返回 Promise，没成就抛 Error，message 写在键的上方 */
  onSubmit: () => boolean | Promise<unknown>
  /** 只管关。停那一拍里表单被别处关掉了，就不叫 */
  onDone: () => void
  children: ReactNode
}) {
  const guard = useContext(GuardOf)
  const actionId = useContext(ActionOf)
  const [at, setAt] = useState<
    "filling" | "sent" | "sending" | "done"
  >("filling")
  // sent 是交出去了、还没到要转圈的时候：键照旧，但关不掉、按不了第二次
  const [why, setWhy] = useState<string | null>(null)
  const busy = at !== "filling"

  useEffect(() => {
    guard.current = { dirty, busy }
    return () => {
      guard.current = FREE
    }
  }, [guard, dirty, busy])

  /** 提交那一刻的 onDone：停着时再改字段，不影响交出去的那一份 */
  const close = useRef(onDone)
  // 写成 effect，表单卸了计时就跟着取消；卸了以后才回来的结果也走不到这里
  useEffect(() => {
    if (at !== "done") return
    const timer = setTimeout(() => close.current(), stay("dialog-done"))
    return () => clearTimeout(timer)
  }, [at])

  async function send(e: FormEvent) {
    e.preventDefault()
    if (busy) return
    const sent = onSubmit()
    if (sent === false) return
    setWhy(null)
    if (sent !== true) {
      setAt("sent")
      try {
        await waitFor(sent, () => setAt("sending"))
      } catch (e) {
        setAt("filling")
        setWhy((e instanceof Error && e.message) || "没成")
        return
      }
    }
    close.current = onDone
    setAt("done")
  }

  return (
    <form noValidate className="flex flex-col gap-6" onSubmit={send}>
      {children}
      {why && (
        <p role="alert" className="text-destructive">
          {why}
        </p>
      )}
      <DialogFooter>
        <DialogClose
          data-action-id={`${actionId}.cancel`}
          render={<Button variant="outline" />}
        >
          取消
        </DialogClose>
        <Button
          type="submit"
          data-action-id={`${actionId}.submit`}
          data-at={at === "sent" ? "filling" : at}
          aria-busy={at === "sent" || at === "sending"}
        >
          <span>{submit}</span>
          {at === "sending" && <LoadingIcon className="animate-spin" />}
          {at === "done" && <CheckIcon aria-label="成了" />}
        </Button>
      </DialogFooter>
    </form>
  )
}
