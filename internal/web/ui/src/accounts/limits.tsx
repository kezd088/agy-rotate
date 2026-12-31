import { useState } from "react"

import { api, type Account } from "@/api"
import { DialogForm } from "@/components/kit/form-dialog"
import { Button } from "@/components/ui/button"
import { Field, FieldDescription, FieldError, FieldGroup, FieldLabel } from "@/components/ui/field"
import { InputGroup, InputGroupAddon, InputGroupInput } from "@/components/ui/input-group"
import { reloadPool } from "@/store"

const PRIORITY_MAX = 999
const CONCURRENCY_MAX = 100
const WEIGHT_MAX = 1000
const LOAD_FACTOR_MAX = 1000

/** 不是 min 到 max 的整数就返回提示 */
function whyInt(text: string, min: number, max: number): string | null {
  const value = text.trim()
  if (!/^\d+$/.test(value) || Number(value) < min || Number(value) > max) {
    return `${min} 到 ${max} 的整数`
  }
  return null
}

/** 空着当 0；否则是 0 或 0.1 到 max 的小数 */
function whyFactor(text: string): string | null {
  const value = text.trim()
  if (!value) return null
  if (!/^\d+(\.\d+)?$/.test(value)) return `0 到 ${LOAD_FACTOR_MAX} 的数字`
  const n = Number(value)
  if (n === 0) return null
  if (n < 0.1 || n > LOAD_FACTOR_MAX) return `0，或 0.1 到 ${LOAD_FACTOR_MAX}`
  return null
}

/** 账号的调度：优先级、最大并发、权重、负载系数、路由开关 */
export function EditLimits({ of, onClose }: { of: Account; onClose: () => void }) {
  const was = {
    priority: of.priority ?? 0,
    concurrency: of.max_concurrency ?? 0,
    weight: of.weight ?? 1,
    factor: of.load_factor ?? 0,
    routingOff: of.routing_off ?? false,
  }
  const [priority, setPriority] = useState(String(was.priority))
  const [concurrency, setConcurrency] = useState(String(was.concurrency))
  const [weight, setWeight] = useState(String(was.weight))
  const [factor, setFactor] = useState(was.factor ? String(was.factor) : "")
  const [routingOff, setRoutingOff] = useState(was.routingOff)
  const [tried, setTried] = useState(false)
  const badPriority = whyInt(priority, 0, PRIORITY_MAX)
  const badConcurrency = whyInt(concurrency, 0, CONCURRENCY_MAX)
  const badWeight = whyInt(weight, 1, WEIGHT_MAX)
  const badFactor = whyFactor(factor)
  const next = {
    priority: Number(priority.trim()),
    concurrency: Number(concurrency.trim()),
    weight: Number(weight.trim()),
    factor: factor.trim() ? Number(factor.trim()) : 0,
  }
  // 填 0 时用全局上限；当前本来就跟随全局时才知道那个数是多少
  const limit =
    next.concurrency > 0 ? next.concurrency : was.concurrency === 0 ? (of.max_concurrent ?? 0) : 0
  const base = !badFactor && next.factor > 0 ? next.factor : limit
  const capacity =
    !badWeight && !badFactor && base > 0 ? Math.round(base * next.weight * 1000) / 1000 : 0
  const num = (n: number) => String(Math.round(n * 1000) / 1000)
  const dirty =
    next.priority !== was.priority ||
    next.concurrency !== was.concurrency ||
    next.weight !== was.weight ||
    next.factor !== was.factor ||
    routingOff !== was.routingOff
  return (
    <DialogForm
      submit="保存"
      dirty={dirty}
      onSubmit={() => {
        setTried(true)
        if (badPriority || badConcurrency || badWeight || badFactor) return false
        return api("POST", `/api/accounts/${encodeURIComponent(of.email)}/limits`, {
          priority: next.priority,
          maxConcurrency: next.concurrency,
          weight: next.weight,
          loadFactor: next.factor,
          routingOff,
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
        <Field data-invalid={tried && !!badWeight} data-user-content>
          <div className="flex h-5 items-center justify-between gap-2">
            <FieldLabel htmlFor="limits-weight">权重</FieldLabel>
            <FieldError>{tried ? badWeight : null}</FieldError>
          </div>
          <InputGroup className="w-28">
            <InputGroupInput
              id="limits-weight"
              inputMode="numeric"
              autoComplete="off"
              aria-invalid={tried && !!badWeight}
              className="tabular-nums"
              value={weight}
              onChange={(e) => setWeight(e.target.value)}
            />
          </InputGroup>
          <FieldDescription>
            同优先级之间按份数分流量，默认 1；2 就是别的号的两倍
            {capacity > 0 && `；有效容量 ${num(capacity)}（${num(base)} × ${next.weight}）`}
          </FieldDescription>
        </Field>
        <Field data-invalid={tried && !!badFactor} data-user-content>
          <div className="flex h-5 items-center justify-between gap-2">
            <FieldLabel htmlFor="limits-factor">负载系数</FieldLabel>
            <FieldError>{tried ? badFactor : null}</FieldError>
          </div>
          <InputGroup className="w-28">
            <InputGroupInput
              id="limits-factor"
              inputMode="decimal"
              autoComplete="off"
              placeholder="按最大并发"
              aria-invalid={tried && !!badFactor}
              className="tabular-nums"
              value={factor}
              onChange={(e) => setFactor(e.target.value)}
            />
          </InputGroup>
          <FieldDescription>
            {badFactor
              ? "算这个号有多满时用的容量，不改变最大并发；空着或 0 就是按最大并发数算"
              : next.factor > 0
                ? `按 ${num(next.factor)} 算，不改变最大并发`
                : limit > 0
                  ? `空着或 0 就按最大并发 ${limit} 算，不改变最大并发`
                  : "空着或 0 就按全局最大并发算，不改变最大并发"}
          </FieldDescription>
        </Field>
        <Field data-user-content>
          <FieldLabel>路由开关</FieldLabel>
          <div className="flex gap-2">
            {[
              { off: false, name: "可调度" },
              { off: true, name: "不参与路由" },
            ].map(({ off, name }) => (
              <Button
                key={name}
                type="button"
                size="sm"
                variant={routingOff === off ? "secondary" : "outline"}
                aria-pressed={routingOff === off}
                data-action-id="account-limits.routing"
                onClick={() => setRoutingOff(off)}
              >
                {name}
              </Button>
            ))}
          </div>
          <FieldDescription>不参与路由的号不会接到新请求，仍然检查和刷新额度</FieldDescription>
        </Field>
      </FieldGroup>
    </DialogForm>
  )
}
