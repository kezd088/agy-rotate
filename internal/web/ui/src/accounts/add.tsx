import { useEffect, useRef, useState } from "react"
import { toast } from "sonner"

import { api, whyOf, type Account, type Login, type LoginResult } from "@/api"
import { copyAndTell } from "@/components/kit/copy"
import { DialogForm, FormDialog } from "@/components/kit/form-dialog"
import { AlertIcon, ExternalIcon, LinkIcon, LoadingIcon } from "@/components/kit/icons"
import { Button } from "@/components/ui/button"
import { DialogClose, DialogFooter } from "@/components/ui/dialog"
import { Field, FieldError, FieldGroup, FieldLabel } from "@/components/ui/field"
import { Input } from "@/components/ui/input"
import { labelOf, openTab, safeUrl } from "@/pool"
import { useAway } from "@/stage"
import { reloadPool } from "@/store"

const LOGIN_POLL = 2000
const NOTE_MAX = 100

function finish(account: Account | undefined, onClose: () => void) {
  toast.success(account ? `已添加 ${labelOf(account)}` : "已添加")
  onClose()
  reloadPool()
}

/** 第一步：邮箱和备注都可以空着 */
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
            // 自动跳回来的那一种照旧直接打开；要贴授权码的，链接可能是发给号主的，由人点
            if (!login.manual) openTab(url)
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
        <Field data-user-content>
          <FieldLabel htmlFor="add-note">备注（可选）</FieldLabel>
          <Input
            id="add-note"
            autoComplete="off"
            maxLength={NOTE_MAX}
            value={note}
            onChange={(e) => setNote(e.target.value)}
          />
        </Field>
      </FieldGroup>
    </DialogForm>
  )
}

/** 授权链接的两个动作：自己打开，或复制了发给号主 */
const LinkKeys = ({ url }: { url: string }) => (
  <Field>
    <div className="flex h-5 items-center pr-8">
      <FieldLabel htmlFor="add-link">授权链接</FieldLabel>
    </div>
    <Input
      id="add-link"
      readOnly
      value={url}
      className="font-mono"
      onFocus={(e) => e.target.select()}
    />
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
  </Field>
)

/** 第二步，授权完要把授权码贴回来的：没成可以改了再交 */
function CodeForm({ login, onClose }: { login: Login; onClose: () => void }) {
  const [code, setCode] = useState("")
  const [tried, setTried] = useState(false)
  const added = useRef<Account>(undefined)
  const shown = tried && !code.trim() ? "没填" : null
  return (
    <DialogForm
      submit="添加"
      dirty={!!code.trim()}
      onSubmit={() => {
        setTried(true)
        if (!code.trim()) return false
        return api<LoginResult>(
          "POST",
          `/api/login/${encodeURIComponent(login.state)}/code`,
          { code: code.trim() }
        ).then((result) => {
          if (result.error || !result.done) throw new Error(result.error || "没加上")
          added.current = result.account
        })
      }}
      onDone={() => finish(added.current, onClose)}
    >
      <FieldGroup>
        <LinkKeys url={login.url} />
        <Field data-invalid={!!shown} data-user-content>
          <div className="flex h-5 items-center justify-between gap-2">
            <FieldLabel htmlFor="add-code">授权码</FieldLabel>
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
        </Field>
      </FieldGroup>
    </DialogForm>
  )
}

/** 第二步，授权完自己跳回来的：等着，成了就关 */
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
      <LinkKeys url={login.url} />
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

function AddFlow({ onClose }: { onClose: () => void }) {
  const [login, setLogin] = useState<Login | null>(null)
  if (!login) return <AskForm onLogin={setLogin} />
  return login.manual ? (
    <CodeForm login={login} onClose={onClose} />
  ) : (
    <WaitForm login={login} onAgain={() => setLogin(null)} onClose={onClose} />
  )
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
