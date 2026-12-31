import { memo, useMemo, useRef, useState } from "react"

import type { Counts, KeyUsage } from "@/api"
import { copyAndTell } from "@/components/kit/copy"
import { Drawer, DrawerHead, KeyNums, Line, Section, SmallTable } from "@/components/kit/drawer"
import {
  AlertIcon,
  CalendarIcon,
  ChartIcon,
  ClockIcon,
  CopyIcon,
  KeyIcon,
  LayersIcon,
  TerminalIcon,
} from "@/components/kit/icons"
import { inOrder, type Sorting } from "@/components/kit/sort-key"
import { DataTable, NONE_PICKED, type Column, type Picked } from "@/components/kit/table"
import { TopBar } from "@/components/kit/topbar"
import {
  Ago,
  Bone,
  Clip,
  Figure,
  Hint,
  More,
  None,
  Num,
  Pair,
  Tag,
  count,
} from "@/components/kit/values"
import { short, timeOf } from "@/pool"
import { useAway } from "@/stage"
import { loadPool, useNow, useStore } from "@/store"

const PERIODS = [
  { id: "today", name: "今日" },
  { id: "week", name: "近 7 天" },
  { id: "total", name: "累计" },
] as const

const YIELDS = ["key", "today"]
const NONE: KeyUsage[] = []
const idOf = (k: KeyUsage) => k.keyId
const labelOf = (k: KeyUsage) => k.name || k.key
const modelOf = (m: { model: string }) => m.model || "未知模型"

/** 请求数，后面浅一档写 tokens；悬停看输入、输出 */
const Spend = ({ of }: { of: Counts }) => (
  <Hint
    tip={`输入 ${count(of.promptTokens)} · 输出 ${count(of.completionTokens)} · 合计 ${count(of.totalTokens)} tokens`}
    render={<span className="flex gap-2 tabular-nums" />}
  >
    <span className="w-14 text-right">
      <Num>{count(of.requests)}</Num>
    </span>
    <span className="w-11 text-right text-muted-foreground">
      <Num>{short(of.totalTokens)}</Num>
    </span>
  </Hint>
)

const columnsOf = (now: number): Column<KeyUsage>[] => [
  {
    id: "name",
    name: "名称",
    icon: KeyIcon,
    size: 176,
    sort: labelOf,
    cell: (k) => (
      <span data-user-content>
        <Clip className={k.active ? "text-foreground" : "text-muted-foreground"}>{labelOf(k)}</Clip>
      </span>
    ),
    bone: <Bone.Text className="w-24" />,
  },
  {
    id: "key",
    name: "Key",
    icon: TerminalIcon,
    size: 120,
    // 已移除的，后端把名字也填在这里，不重写一遍
    cell: (k) =>
      k.active ? (
        <span className="block min-w-0 font-mono text-xs">
          <Clip>{k.key}</Clip>
        </span>
      ) : (
        <None />
      ),
    bone: <Bone.Text className="w-20" />,
  },
  ...PERIODS.map(
    ({ id, name }): Column<KeyUsage> => ({
      id,
      name,
      icon: id === "total" ? ChartIcon : CalendarIcon,
      size: 136,
      sort: (k) => k[id].requests,
      sum: { hows: ["合计", "最大"], of: (k) => k[id].requests },
      cell: (k) => <Spend of={k[id]} />,
      bone: <Bone.Usage />,
    })
  ),
  {
    id: "errors",
    name: "7d 错误",
    icon: AlertIcon,
    size: 104,
    sort: (k) => k.week.errors,
    text: (k) => count(k.week.errors),
    sum: { hows: ["合计", "最大"], of: (k) => k.week.errors },
    cell: (k) => (
      <Figure level={k.week.errors ? "over" : undefined}>{count(k.week.errors)}</Figure>
    ),
    bone: <Bone.Count />,
  },
  {
    id: "models",
    name: "主要模型",
    icon: LayersIcon,
    size: 160,
    sort: (k) => k.models[0] && modelOf(k.models[0]),
    cell: (k) =>
      k.models.length ? (
        <Pair>
          <Clip>{modelOf(k.models[0])}</Clip>
          {k.models.length > 1 && (
            <More
              of={k.models
                .slice(1)
                .map((m) => `${modelOf(m)} · ${count(m.requests)} 次 · ${short(m.totalTokens)}`)}
            />
          )}
        </Pair>
      ) : (
        <None />
      ),
    bone: <Bone.Text className="w-28" />,
  },
  {
    id: "used",
    name: "最近使用",
    icon: ClockIcon,
    size: 108,
    sort: (k) => timeOf(k.lastUsedAt),
    cell: (k) => {
      const at = timeOf(k.lastUsedAt)
      return at === null ? <None /> : <Ago at={at} now={now} />
    },
    bone: <Bone.Count />,
  },
]

export const KeysPage = memo(function KeysPage() {
  const { pool, load } = useStore()
  const now = useNow()
  const away = useAway()
  const [query, setQuery] = useState("")
  const [sorting, setSorting] = useState<Sorting>(null)
  const [picked, setPicked] = useState<Picked>(NONE_PICKED)
  const [openId, setOpenId] = useState<string | null>(null)
  const table = useRef<HTMLTableElement>(null)
  const keys = pool?.keyUsage ?? NONE
  const columns = useMemo(() => columnsOf(now), [now])
  const rows = useMemo(() => {
    const words = query.trim().toLowerCase()
    return keys.filter(
      (k) =>
        !words ||
        `${k.name} ${k.key} ${k.models.map(modelOf).join(" ")}`.toLowerCase().includes(words)
    )
  }, [keys, query])

  return (
    <>
      <TopBar
        icon={KeyIcon}
        name="调用方 Key"
        search={{ label: "搜 Key", value: query, onChange: setQuery }}
        disabled={!pool}
      />
      <DataTable
        ref={table}
        columns={columns}
        yields={YIELDS}
        numbered
        all={keys}
        rows={rows}
        rowId={idOf}
        labelOf={labelOf}
        unit="个"
        sumsKey="keys"
        actionId="keys"
        state={load}
        onRetry={loadPool}
        none={{ icon: KeyIcon, title: "没有调用方 Key" }}
        onClearFilter={() => setQuery("")}
        sorting={sorting}
        onSortingChange={setSorting}
        picked={picked}
        onPickedChange={setPicked}
        bulk={(chosen) => [
          {
            id: "copy",
            icon: CopyIcon,
            name: "复制用量",
            onClick: () =>
              copyAndTell(
                [
                  ["名称", "Key", ...PERIODS.flatMap(({ name }) => [`${name}请求`, `${name} tokens`]), "近 7 天错误"],
                  ...chosen.map((k) => [
                    k.name,
                    k.key,
                    ...PERIODS.flatMap(({ id }) => [k[id].requests, k[id].totalTokens]),
                    k.week.errors,
                  ]),
                ]
                  .map((line) => line.join("\t"))
                  .join("\n")
              ),
          },
        ]}
        openId={openId}
        onOpen={(k) => setOpenId(k?.keyId ?? null)}
      />
      <Drawer
        wide
        trail="调用方 Key"
        of={away ? null : (keys.find((k) => k.keyId === openId) ?? null)}
        among={inOrder(rows, columns, sorting)}
        onStep={(k) => setOpenId(k.keyId)}
        onClose={() => setOpenId(null)}
        table={table}
        actionId="key-drawer"
      >
        {(k) => {
          const used = timeOf(k.lastUsedAt)
          return (
            <div data-user-content>
              <DrawerHead mark={null} name={labelOf(k)} sub={k.name ? k.key : null}>
                <Tag tone={k.active ? "success" : "neutral"} dot>
                  {k.active ? "在用" : "已移除"}
                </Tag>
              </DrawerHead>
              {PERIODS.map(({ id, name }) => (
                <Section key={id} name={name}>
                  <KeyNums
                    of={[
                      { name: "请求", text: count(k[id].requests) },
                      { name: "错误", text: count(k[id].errors) },
                      { name: "输入", text: short(k[id].promptTokens) },
                      { name: "输出", text: short(k[id].completionTokens) },
                    ]}
                  />
                </Section>
              ))}
              <Section>
                <Line name="最近使用">
                  {used === null ? <None /> : <Ago at={used} now={now} />}
                </Line>
              </Section>
              <Section name="近 7 天模型">
                <SmallTable
                  unit="个"
                  actionId="key-models"
                  rows={k.models}
                  rowId={(m) => m.model}
                  columns={[
                    { id: "model", name: "模型", ch: 22, sort: modelOf, cell: (m) => <Clip>{modelOf(m)}</Clip> },
                    { id: "requests", name: "请求", ch: 7, sort: (m) => m.requests, cell: (m) => count(m.requests) },
                    { id: "tokens", name: "tokens", ch: 7, sort: (m) => m.totalTokens, cell: (m) => short(m.totalTokens) },
                  ]}
                />
              </Section>
            </div>
          )
        }}
      </Drawer>
    </>
  )
})
