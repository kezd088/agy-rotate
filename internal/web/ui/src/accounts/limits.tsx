import { useState } from "react"

import { api, type Account } from "@/api"
import { DialogForm } from "@/components/kit/form-dialog"
import { Field, FieldDescription, FieldError, FieldGroup, FieldLabel } from "@/components/ui/field"
import { InputGroup, InputGroupAddon, InputGroupInput } from "@/components/ui/input-group"
import { reloadPool } from "@/store"

const PRIORITY_MAX = 999
const CONCURRENCY_MAX = 100

/** 不是 0 到 max 的整数就返回提示 */
function whyOf(text: string, max: number): string | null {
  const value = text.trim()
  if (!/^\d+$/.test(value) || Number(value) > max) return `0 到 ${max} 的整数`
  return null
}

/** 账号的调度：优先级和最大并发。0 并发表示跟随全局上限 */
export function EditLimits({ of, onClose }: { of: Account; onClose: () => void }) {
  const was = {
    priority: of.priority ?? 0,
    concurrency: of.max_concurrency ?? 0,
  }
  const [priority, setPriority] = useState(String(was.priority))
  const [concurrency, setConcurrency] = useState(String(was.concurrency))
  const [tried, setTried] = useState(false)
  const badPriority = whyOf(priority, PRIORITY_MAX)
  const badConcurrency = whyOf(concurrency, CONCURRENCY_MAX)
  return (
    <DialogForm
      submit="保存"
      dirty={
        priority.trim() !== String(was.priority) || concurrency.trim() !== String(was.concurrency)
      }
      onSubmit={() => {
        setTried(true)
        if (badPriority || badConcurrency) return false
        return api("POST", `/api/accounts/${encodeURIComponent(of.email)}/limits`, {
          priority: Number(priority),
          maxConcurrency: Number(concurrency),
        }).then(() => void reloadPool())
      }}
      onDone={onClose}
    >
      <FieldGroup>
        <Field data-invalid={tried && !!badPriority} data-user-content>
          <div className="flex h-5 items-center justify-between gap-2">
            <FieldLabel htmlFor="limits-priority">优先级</FieldLabel>
            <FieldError>{tried ? badPriority : null}</FieldError>
          </div>
          <InputGroup className="w-28">
            <InputGroupInput
              id="limits-priority"
              inputMode="numeric"
              autoComplete="off"
              aria-invalid={tried && !!badPriority}
              className="tabular-nums"
              value={priority}
              onChange={(e) => setPriority(e.target.value)}
            />
          </InputGroup>
          <FieldDescription>数字越小越先被选中，默认 0</FieldDescription>
        </Field>
        <Field data-invalid={tried && !!badConcurrency} data-user-content>
          <div className="flex h-5 items-center justify-between gap-2">
            <FieldLabel htmlFor="limits-concurrency">最大并发</FieldLabel>
            <FieldError>{tried ? badConcurrency : null}</FieldError>
          </div>
          <InputGroup className="w-28">
            <InputGroupInput
              id="limits-concurrency"
              inputMode="numeric"
              autoComplete="off"
              aria-invalid={tried && !!badConcurrency}
              className="tabular-nums"
              value={concurrency}
              onChange={(e) => setConcurrency(e.target.value)}
            />
            <InputGroupAddon align="inline-end">个</InputGroupAddon>
          </InputGroup>
          <FieldDescription>这个号同时在跑的推理请求最多几个；0 是跟随全局上限</FieldDescription>
        </Field>
      </FieldGroup>
    </DialogForm>
  )
}
