import { StrictMode, useState, type FormEvent } from "react"
import { createRoot } from "react-dom/client"

import "./app.css"
import "./fonts"
import { api, whyOf } from "@/api"
import { LoadingIcon } from "@/components/kit/icons"
import { Button } from "@/components/ui/button"
import { Field, FieldError, FieldLabel } from "@/components/ui/field"
import { Input } from "@/components/ui/input"
import symbolDark from "@/symbol-reverse.svg"
import symbol from "@/symbol.svg"

function LoginPage() {
  const [password, setPassword] = useState("")
  const [why, setWhy] = useState<string | null>(null)
  const [sending, setSending] = useState(false)

  async function send(e: FormEvent) {
    e.preventDefault()
    if (sending) return
    if (!password) {
      setWhy("没填密码")
      return
    }
    setSending(true)
    setWhy(null)
    try {
      await api("POST", "/api/auth/login", { password })
      location.href = "/"
    } catch (error) {
      setWhy(whyOf(error))
      setSending(false)
    }
  }

  return (
    <main className="grid min-h-svh place-items-center bg-sidebar p-page">
      <form
        noValidate
        onSubmit={send}
        className="flex w-full max-w-80 flex-col gap-6 rounded-xl border bg-card p-6"
      >
        <h1 className="flex items-center gap-2 text-lg text-foreground">
          <img src={symbol} alt="" className="size-6 dark:hidden" />
          <img src={symbolDark} alt="" className="hidden size-6 dark:block" />
          agy-rotate
        </h1>
        <Field data-invalid={!!why}>
          <FieldLabel htmlFor="password">管理员密码</FieldLabel>
          <Input
            id="password"
            type="password"
            autoComplete="current-password"
            autoFocus
            aria-invalid={!!why}
            value={password}
            onChange={(e) => setPassword(e.target.value)}
          />
          <FieldError>{why}</FieldError>
        </Field>
        <Button type="submit" data-action-id="login.submit" aria-busy={sending}>
          {sending && <LoadingIcon className="animate-spin" />}
          登录
        </Button>
      </form>
    </main>
  )
}

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <LoginPage />
  </StrictMode>
)
