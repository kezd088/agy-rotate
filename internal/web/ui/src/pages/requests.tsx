import { memo, useEffect, useMemo, useRef, useState } from "react"

import { api, type Call, type CallPage, type KeyUsage } from "@/api"
import { copyAndTell } from "@/components/kit/copy"
import { Drawer, DrawerHead, KeyNums, Line, Section } from "@/components/kit/drawer"
import {
  ActivityIcon,
  AlertIcon,
  ClockIcon,
  CopyIcon,
  HourglassIcon,
  KeyIcon,
  LayersIcon,
  TokensIcon,
  UserIcon,
} from "@/components/kit/icons"
import { inOrder, type Sorting } from "@/components/kit/sort-key"
import { DataTable, type Column } from "@/components/kit/table"
import { FilterPick, TopBar } from "@/components/kit/topbar"
import { Ago, Bone, Clip, Face, Figure, None, Tag, count, fullTime } from "@/components/kit/values"
import { Button } from "@/components/ui/button"
import { labelOf as accountLabel, short, took } from "@/pool"
import { useCallAsk } from "@/route"
import { useAway } from "@/stage"
import { useNow, useStore, type Load } from "@/store"

type Result = "all" | "ok" | "failed"
/** 一次多取几条；服务器最多给 5000 */
const STEP = 500
const MOST = 5000

/** 先收谁：状态、账号、时间一直在 */
const YIELDS = ["output", "input", "first", "key", "why"]
const NONE: Call[] = []
const NO_KEYS: KeyUsage[] = []
const idOf = (c: Call) => String(c.id)
const labelOf = (c: Call) => c.model || "未知模型"
const timeOf = (c: Call) => Date.parse(c.time)
const Outcome = ({ of }: { of: Call }) => (
  <Tag tone={of.failed ? "destructive" : "success"} dot>
    {of.failed ? "失败" : "成功"}
  </Tag>
)
const Took = ({ ms }: { ms: number }) => (ms ? <Figure>{took(ms)}</Figure> : <None />)

type Names = { key: (id: string) => string; account: (email: string) => string }

const columnsOf = (now: number, names: Names): Column<Call>[] => [
  {
    id: "model",
    name: "模型",
    icon: LayersIcon,
    size: 208,
    sort: (c) => c.model || undefined,
    cell: (c) => (c.model ? <Clip className="text-foreground">{c.model}</Clip> : <None />),
    bone: <Bone.Text className="w-32" />,
  },
  {
    id: "result",
    name: "状态",
    icon: ActivityIcon,
    size: 88,
    sort: (c) => (c.failed ? 1 : 0),
    cell: (c) => <Outcome of={c} />,
    bone: <Bone.Tag />,
  },
  {
    id: "why",
    name: "原因",
    icon: AlertIcon,
    size: 200,
    cell: (c) => (c.failed ? <Clip>{c.error || "没有说明"}</Clip> : <None />),
    bone: <Bone.Text className="w-24" />,
  },
  {
    id: "account",
    name: "账号",
    icon: UserIcon,
    size: 176,
    sort: (c) => (c.email ? names.account(c.email) : undefined),
    cell: (c) =>
      c.email ? (
        <span data-user-content className="flex min-w-0 items-center gap-2">
          <Face seed={c.email} />
          <Clip>{names.account(c.email)}</Clip>
        </span>
      ) : (
        <None />
      ),
    bone: <Bone.Text className="w-24" />,
  },
  {
    id: "key",
    name: "Key",
    icon: KeyIcon,
    size: 152,
    sort: (c) => names.key(c.keyId),
    cell: (c) => <Clip>{names.key(c.keyId)}</Clip>,
    bone: <Bone.Text className="w-20" />,
  },
  {
    id: "took",
    name: "耗时",
    icon: ClockIcon,
    size: 88,
    sort: (c) => c.durationMs,
    text: (c) => took(c.durationMs),
    cell: (c) => <Took ms={c.durationMs} />,
    bone: <Bone.Count />,
  },
  {
    id: "first",
    name: "首字",
    icon: HourglassIcon,
    size: 88,
    sort: (c) => c.firstMs || undefined,
    text: (c) => took(c.firstMs),
    cell: (c) => <Took ms={c.firstMs} />,
    bone: <Bone.Count />,
  },
  {
    id: "input",
    name: "输入",
    icon: TokensIcon,
    size: 88,
    sort: (c) => c.promptTokens,
    text: (c) => short(c.promptTokens),
    cell: (c) => <Figure>{short(c.promptTokens)}</Figure>,
    bone: <Bone.Count />,
  },
  {
    id: "output",
    name: "输出",
    icon: TokensIcon,
    size: 88,
    sort: (c) => c.completionTokens,
    text: (c) => short(c.completionTokens),
    cell: (c) => <Figure>{short(c.completionTokens)}</Figure>,
    bone: <Bone.Count />,
  },
  {
    id: "time",
    name: "时间",
    icon: ClockIcon,
    size: 88,
    sort: timeOf,
    cell: (c) => <Ago at={timeOf(c)} now={Math.max(now, timeOf(c))} />,
    bone: <Bone.Count />,
  },
]

/** 搜索、筛选都由服务器在全部记录里查；这一页开着时跟着号池一起重取 */
function useCalls(ask: string) {
  const { updatedAt } = useStore()
  const away = useAway()
  const [page, setPage] = useState<CallPage | null>(null)
  const [load, setLoad] = useState<Load>("loading")
  const [turn, setTurn] = useState(0)
  useEffect(() => {
    if (away) return
    let gone = false
    api<CallPage>("GET", `/api/calls?${ask}`).then(
      (got) => {
        if (gone) return
        // 记录写了就不变，同一条沿用原来的对象，表里不重画
        setPage((was) => {
          const old = new Map(was?.calls.map((c) => [c.id, c]))
          return { ...got, calls: got.calls.map((c) => old.get(c.id) ?? c) }
        })
        setLoad("ready")
      },
      () => !gone && setLoad("error")
    )
    return () => {
      gone = true
    }
  }, [ask, away, updatedAt, turn])
  return { page, load, retry: () => setTurn((n) => n + 1) }
}

/** 停手一会儿才算打完 */
function useSettled(value: string) {
  const [settled, setSettled] = useState(value)
  useEffect(() => {
    const timer = setTimeout(() => setSettled(value), 250)
    return () => clearTimeout(timer)
  }, [value])
  return settled
}

export const RequestsPage = memo(function RequestsPage() {
  const { pool } = useStore()
  const now = useNow()
  const away = useAway()
  const from = useCallAsk()
  const [query, setQuery] = useState("")
  const [result, setResult] = useState<Result>("all")
  const [keys, setKeys] = useState<string[]>([])
  const [models, setModels] = useState<string[]>([])
  const [limit, setLimit] = useState(STEP)
  const [sorting, setSorting] = useState<Sorting>(null)
  const [openId, setOpenId] = useState<string | null>(null)
  const table = useRef<HTMLTableElement>(null)

  // 从别的页带着条件过来：条件收进对应的筛选里，别的清掉
  const [heard, setHeard] = useState(0)
  if (heard !== from.n) {
    setHeard(from.n)
    setQuery("")
    setResult(from.result ?? "all")
    setKeys(from.key ? [from.key] : [])
    setModels([])
    setOpenId(null)
  }

  const words = useSettled(query.trim())
  const ask = useMemo(() => {
    const q = new URLSearchParams({ limit: String(limit) })
    if (words) q.set("q", words)
    if (result !== "all") q.set("result", result)
    for (const key of keys) q.append("key", key)
    for (const model of models) q.append("model", model)
    return q.toString()
  }, [words, result, keys, models, limit])
  const { page, load, retry } = useCalls(ask)
  const calls = page?.calls ?? NONE

  const usage = pool?.keyUsage ?? NO_KEYS
  const accounts = pool?.accounts
  const names = useMemo<Names>(() => {
    const byKey = new Map(usage.map((k) => [k.keyId, k.name || k.key]))
    const byEmail = new Map(accounts?.map((a) => [a.email, accountLabel(a)]))
    return { key: (id) => byKey.get(id) ?? id, account: (email) => byEmail.get(email) ?? email }
  }, [usage, accounts])
  const columns = useMemo(() => columnsOf(now, names), [now, names])
  const modelNames = useMemo(
    () => [...new Set(usage.flatMap((k) => k.models.map((m) => m.model)).filter(Boolean))].sort(),
    [usage]
  )

  const waiting = !page && load === "loading"
  const tally = (n: (p: CallPage) => number) => (page ? n(page) : waiting ? "loading" : undefined)
  const matching = page ? (result === "failed" ? page.errors : result === "ok" ? page.total - page.errors : page.total) : 0
  const more = Math.min(matching, MOST) > limit

  return (
    <>
      <TopBar
        icon={ActivityIcon}
        name="请求明细"
        range={{
          label: "请求结果",
          value: result,
          onChange: setResult,
          items: [
            { id: "all", name: "全部", count: tally((p) => p.total) },
            { id: "ok", name: "成功", tone: "success", count: tally((p) => p.total - p.errors) },
            { id: "failed", name: "失败", tone: "destructive", count: tally((p) => p.errors) },
          ],
        }}
        search={{ label: "搜模型、账号、原因", value: query, onChange: setQuery }}
        picks={[
          <FilterPick
            key="key"
            actionId="filter-key"
            name="Key"
            value={keys}
            onChange={setKeys}
            options={usage.map((k) => ({ value: k.keyId, label: names.key(k.keyId) }))}
            disabled={!pool}
          />,
          <FilterPick
            key="model"
            actionId="filter-model"
            name="模型"
            value={models}
            onChange={setModels}
            options={modelNames.map((model) => ({ value: model, label: model }))}
            disabled={!pool}
          />,
        ]}
      >
        {/* 平时一次就取全了，记录多过 500 条才有这个键 */}
        {(more || limit > STEP) && (
          <Button
            variant="outline"
            size="sm"
            data-action-id="requests.more"
            disabled={!more}
            onClick={() => setLimit((n) => Math.min(n + STEP, MOST))}
          >
            {more ? `再取 ${STEP} 条` : "已取全"}
          </Button>
        )}
      </TopBar>
      <DataTable
        ref={table}
        columns={columns}
        yields={YIELDS}
        numbered
        all={calls}
        rows={calls}
        rowId={idOf}
        labelOf={labelOf}
        unit="次"
        actionId="requests"
        state={load}
        onRetry={retry}
        none={{ icon: ActivityIcon, title: "没有请求" }}
        onClearFilter={() => {
          setQuery("")
          setResult("all")
          setKeys([])
          setModels([])
        }}
        sorting={sorting}
        onSortingChange={setSorting}
        openId={openId}
        onOpen={(c) => setOpenId(c && idOf(c))}
      />
      <Drawer
        trail="请求明细"
        of={away ? null : (calls.find((c) => idOf(c) === openId) ?? null)}
        among={inOrder(calls, columns, sorting)}
        onStep={(c) => setOpenId(idOf(c))}
        onClose={() => setOpenId(null)}
        table={table}
        actionId="request-drawer"
        keys={(c) =>
          c.error ? [{ id: "copy", icon: CopyIcon, name: "复制原因", onClick: () => copyAndTell(c.error!) }] : []
        }
      >
        {(c) => (
          <div data-user-content>
            <DrawerHead mark={null} name={labelOf(c)} sub={fullTime(timeOf(c))}>
              <Outcome of={c} />
            </DrawerHead>
            {c.failed && (
              <Section name="原因">
                <p data-content className="break-words">
                  {c.error || "没有说明"}
                </p>
              </Section>
            )}
            <Section>
              <KeyNums
                of={[
                  { name: "耗时", text: took(c.durationMs) },
                  { name: "首字", text: c.firstMs ? took(c.firstMs) : "—" },
                  { name: "输入", text: short(c.promptTokens) },
                  { name: "输出", text: short(c.completionTokens) },
                ]}
              />
            </Section>
            <Section>
              <Line name="账号">{c.email ? <Clip>{names.account(c.email)}</Clip> : <None />}</Line>
              <Line name="Key">
                <Clip>{names.key(c.keyId)}</Clip>
              </Line>
              <Line name="HTTP 状态">
                <Figure>{String(c.status)}</Figure>
              </Line>
              <Line name="试号次数">
                <Figure>{count(c.tries)}</Figure>
              </Line>
              <Line name="返回方式">
                <Tag tone="neutral">{c.stream ? "流式" : "一次返回"}</Tag>
              </Line>
            </Section>
          </div>
        )}
      </Drawer>
    </>
  )
})
