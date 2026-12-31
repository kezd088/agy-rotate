import { useEffect, useRef, useState } from "react"
import { toast } from "sonner"

import { ApiError, api, whyOf, type Account, type Login, type LoginResult } from "@/api"
import { copyAndTell } from "@/components/kit/copy"
import { DialogForm, FormDialog } from "@/components/kit/form-dialog"
import { AlertIcon, ExternalIcon, LinkIcon, LoadingIcon } from "@/components/kit/icons"
import { Button } from "@/components/ui/button"
import { DialogClose, DialogFooter } from "@/components/ui/dialog"
import { Field, FieldDescription, FieldError, FieldGroup, FieldLabel } from "@/components/ui/field"
import { Input } from "@/components/ui/input"
import { labelOf, openTab, safeUrl } from "@/pool"
import { useAway } from "@/stage"
import { reloadPool } from "@/store"

const LOGIN_POLL = 2000
const NOTE_MAX = 100
/** 服务端一条链接留 15 分钟，提前一分钟就当过期 */
const LINK_TTL = 14 * 60_000

type Kept = Login & { until: number }
/** 没用掉的授权链接。复制给号主以后关了框再打开还是这一条，拿回来的授权码才对得上 */
let kept: Kept | null = null

async function newLogin(): Promise<Kept> {
  const until = Date.now() + LINK_TTL
  const login = await api<Login>("POST", "/api/login", {})
  const url = safeUrl(login.url)
  if (!url) throw new Error("授权链接无效")
  const made = { ...login, url, until }
  kept = login.manual ? made : null
  return made
}

const clockOf = (at: number) =>
  new Date(at).toLocaleTimeString("zh-CN", { hour: "2-digit", minute: "2-digit", hour12: false })

function finish(account: Account | undefined, onClose: () => void) {
  toast.success(account ? `已添加 ${labelOf(account)}` : "已添加")
  onClose()
  reloadPool()
}

const NoteField = ({ value, onChange }: { value: string; onChange: (note: string) => void }) => (
  <Field data-user-content>
    <FieldLabel htmlFor="add-note">备注（可选）</FieldLabel>
    <Input
      id="add-note"
      autoComplete="off"
      maxLength={NOTE_MAX}
      value={value}
      onChange={(e) => onChange(e.target.value)}
    />
  </Field>
)

/** 授权完会自己跳回来的（看板开在本机）：先填邮箱和备注，都可以空着 */
function AskForm({ onLogin }: { onLogin: (login: Login) => void }) {
  const [hint, setHint] = useState("")
  const [note, setNote] = useState("")
  const [tried, setTried] = useState(false)
  const got = useRef<Login>(null)
  const email = hint.trim()
  const wrong = !!email && !/^\S+@\S+\.\S+$/.test(email)
  const shown = tried && wrong ? "邮箱不对" : null
  return (
    <DialogForm
      submit="下一步"
      dirty={!!email || !!note.trim()}
      onSubmit={() => {
        setTried(true)
        if (wrong) return false
        return api<Login>("POST", "/api/login", { hint: email, note: note.trim() }).then(
          (login) => {
            const url = safeUrl(login.url)
            if (!url) throw new Error("授权链接无效")
            got.current = { ...login, url }
            openTab(url)
          }
        )
      }}
      onDone={() => got.current && onLogin(got.current)}
    >
      <FieldGroup>
        <Field data-invalid={!!shown} data-user-content>
          <div className="flex h-5 items-center justify-between gap-2 pr-8">
            <FieldLabel htmlFor="add-hint">邮箱（可选）</FieldLabel>
            <FieldError>{shown}</FieldError>
          </div>
          <Input
            id="add-hint"
            type="email"
            autoComplete="off"
            aria-invalid={!!shown}
            value={hint}
            onChange={(e) => setHint(e.target.value)}
          />
        </Field>
        <NoteField value={note} onChange={setNote} />
      </FieldGroup>
    </DialogForm>
  )
}

/** 授权链接的两个动作：自己打开，或复制了发给号主 */
const LinkButtons = ({ url }: { url: string }) => (
  <div className="flex gap-2">
    <Button
      type="button"
      variant="outline"
      data-action-id="account-add.open"
      onClick={() => openTab(url)}
    >
      <ExternalIcon />
      打开授权页
    </Button>
    <Button
      type="button"
      variant="outline"
      data-action-id="account-add.copy"
      onClick={() => copyAndTell(url)}
    >
      <LinkIcon />
      复制链接
    </Button>
  </div>
)

/** 要贴授权码的那一种，一个框做完：登录谷歌、贴授权码、备注 */
function CodeForm({
  login,
  onRenew,
  onClose,
}: {
  login: Kept
  onRenew: () => Promise<unknown>
  onClose: () => void
}) {
  const [code, setCode] = useState("")
  const [note, setNote] = useState("")
  const [tried, setTried] = useState(false)
  const added = useRef<Account>(undefined)
  const shown = tried && !code.trim() ? "没填" : null
  return (
    <DialogForm
      submit="添加"
      dirty={!!code.trim() || !!note.trim()}
      onSubmit={() => {
        setTried(true)
        if (!code.trim()) return false
        return api<LoginResult>("POST", `/api/login/${encodeURIComponent(login.state)}/code`, {
          code: code.trim(),
          note: note.trim(),
        }).then(
          (result) => {
            if (result.error || !result.done) throw new Error(result.error || "没加上")
            kept = null
            added.current = result.account
          },
          async (error) => {
            if (!(error instanceof ApiError && error.status === 404)) throw error
            await onRenew()
            setCode("")
            setTried(false)
            throw new Error("链接过期了，已换成新的，要重新登录一次")
          }
        )
      }}
      onDone={() => finish(added.current, onClose)}
    >
      <FieldGroup>
        <Field>
          <div className="flex h-5 items-center pr-8">
            <span className="text-foreground">1 登录谷歌</span>
          </div>
          <LinkButtons url={login.url} />
          <FieldDescription>
            用要添加的谷歌账号登录，链接 {clockOf(login.until)} 前有效
          </FieldDescription>
        </Field>
        <Field data-invalid={!!shown} data-user-content>
          <div className="flex h-5 items-center justify-between gap-2">
            <FieldLabel htmlFor="add-code">2 贴授权码</FieldLabel>
            <FieldError>{shown}</FieldError>
          </div>
          <Input
            id="add-code"
            autoComplete="off"
            spellCheck={false}
            className="font-mono"
            aria-invalid={!!shown}
            value={code}
            onChange={(e) => setCode(e.target.value)}
          />
          <FieldDescription>登录后页面上显示的那串，贴整条网址也行</FieldDescription>
        </Field>
        <NoteField value={note} onChange={setNote} />
      </FieldGroup>
    </DialogForm>
  )
}

/** 会自己跳回来的第二步：等着，成了就关 */
function WaitForm({
  login,
  onAgain,
  onClose,
}: {
  login: Login
  onAgain: () => void
  onClose: () => void
}) {
  const [why, setWhy] = useState<string | null>(null)
  const close = useRef(onClose)
  useEffect(() => {
    close.current = onClose
  })
  useEffect(() => {
    let stale = false
    const timer = setInterval(async () => {
      try {
        const result = await api<LoginResult>(
          "GET",
          `/api/login/${encodeURIComponent(login.state)}`
        )
        if (stale || !result.done) return
        clearInterval(timer)
        if (result.error) setWhy(result.error)
        else finish(result.account, () => close.current())
      } catch (error) {
        if (stale) return
        clearInterval(timer)
        setWhy(whyOf(error))
      }
    }, LOGIN_POLL)
    return () => {
      stale = true
      clearInterval(timer)
    }
  }, [login.state])
  return (
    <div className="flex flex-col gap-6">
      <Field>
        <div className="flex h-5 items-center pr-8">
          <span className="text-foreground">授权链接</span>
        </div>
        <LinkButtons url={login.url} />
      </Field>
      <p role="status" className="flex items-start gap-2 [&>svg]:mt-0.5 [&>svg]:size-4 [&>svg]:shrink-0">
        {why ? (
          <>
            <AlertIcon className="text-destructive" />
            <span data-content className="min-w-0 break-words text-destructive">
              {why}
            </span>
          </>
        ) : (
          <>
            <LoadingIcon className="animate-spin" />
            等待授权
          </>
        )}
      </p>
      <DialogFooter>
        <DialogClose
          data-action-id="account-add.cancel"
          render={<Button variant="outline" />}
        >
          取消
        </DialogClose>
        {why && (
          <Button data-action-id="account-add.again" onClick={onAgain}>
            重新授权
          </Button>
        )}
      </DialogFooter>
    </div>
  )
}

/** 打开就生成链接：要贴授权码的一个框做完，会自己跳回来的分两步 */
function AddFlow({ onClose }: { onClose: () => void }) {
  const [link, setLink] = useState<Kept | null>(() =>
    kept && Date.now() < kept.until ? kept : null
  )
  const [why, setWhy] = useState<string | null>(null)
  const [round, setRound] = useState(0)
  const [login, setLogin] = useState<Login | null>(null)
  const ready = !!link
  useEffect(() => {
    if (ready) return
    let stale = false
    newLogin().then(
      (made) => !stale && setLink(made),
      (error) => !stale && setWhy(whyOf(error))
    )
    return () => {
      stale = true
    }
  }, [ready, round])

  if (!link)
    return (
      <div className="flex flex-col gap-6">
        <p role="status" className="flex items-start gap-2 pr-8 [&>svg]:mt-0.5 [&>svg]:size-4 [&>svg]:shrink-0">
          {why ? (
            <>
              <AlertIcon className="text-destructive" />
              <span className="min-w-0 break-words text-destructive">{why}</span>
            </>
          ) : (
            <>
              <LoadingIcon className="animate-spin" />
              正在生成授权链接
            </>
          )}
        </p>
        {why && (
          <DialogFooter>
            <Button
              data-action-id="account-add.retry"
              onClick={() => {
                setWhy(null)
                setRound(round + 1)
              }}
            >
              重试
            </Button>
          </DialogFooter>
        )}
      </div>
    )
  if (link.manual)
    return <CodeForm login={link} onRenew={() => newLogin().then(setLink)} onClose={onClose} />
  if (!login) return <AskForm onLogin={setLogin} />
  return <WaitForm login={login} onAgain={() => setLogin(null)} onClose={onClose} />
}

export function AddDialog({
  open,
  onOpenChange,
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
}) {
  return (
    <FormDialog
      open={open && !useAway()}
      onOpenChange={onOpenChange}
      title="添加账号"
      flow
      actionId="account-add"
    >
      <AddFlow onClose={() => onOpenChange(false)} />
    </FormDialog>
  )
}
