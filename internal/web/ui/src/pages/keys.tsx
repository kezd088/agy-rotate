import { memo, useMemo, useRef, useState } from "react"

import { toast } from "sonner"

import { api, whyOf, type Counts, type KeyUsage, type NewKey } from "@/api"
import { CommandLine } from "@/command"
import { Drawer, DrawerHead, KeyNums, Line, Section, SmallTable } from "@/components/kit/drawer"
import { DialogForm, FormDialog } from "@/components/kit/form-dialog"
import {
  ActivityIcon,
  AlertIcon,
  CalendarIcon,
  ChartIcon,
  ClockIcon,
  KeyIcon,
  LayersIcon,
  PlayIcon,
  PlusIcon,
  StopIcon,
  TerminalIcon,
  TrashIcon,
} from "@/components/kit/icons"
import { inOrder, type Sorting } from "@/components/kit/sort-key"
import { DataTable, type Column } from "@/components/kit/table"
import { toastUndo } from "@/components/kit/toaster"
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
  fullTime,
} from "@/components/kit/values"
import { Button } from "@/components/ui/button"
import { DialogClose, DialogFooter } from "@/components/ui/dialog"
import { Field, FieldDescription, FieldError, FieldGroup, FieldLabel } from "@/components/ui/field"
import { Input } from "@/components/ui/input"
import { RemoveDialog } from "@/confirm"
import { short, timeOf } from "@/pool"
import { useAway } from "@/stage"
import { loadPool, useNow, useStore } from "@/store"

const PERIODS = [
  { id: "today", name: "今日" },
  { id: "week", name: "近 7 天" },
  { id: "total", name: "累计" },
] as const

const YIELDS = ["key", "today"]
const NAME_MAX = 40
const NONE: KeyUsage[] = []
const idOf = (k: KeyUsage) => k.keyId
const labelOf = (k: KeyUsage) => k.name || k.key
const pathOf = (k: KeyUsage) => `/api/keys/${encodeURIComponent(k.keyId)}`
/** 停用的还在，能再启用；已移除的只剩用量 */
const isGone = (k: KeyUsage) => !k.active && !k.managed
const modelOf = (m: { model: string }) => m.model || "未知模型"

const StatusTag = ({ k }: { k: KeyUsage }) => (
  <Tag tone={k.active ? "success" : "neutral"} dot>
    {k.active ? "在用" : isGone(k) ? "已移除" : "已停用"}
  </Tag>
)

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
    id: "status",
    name: "状态",
    icon: ActivityIcon,
    size: 96,
    sort: (k) => (k.active ? 0 : isGone(k) ? 2 : 1),
    cell: (k) => <StatusTag k={k} />,
    bone: <Bone.Tag />,
  },
  {
    id: "key",
    name: "Key",
    icon: TerminalIcon,
    size: 120,
    // 已移除的，后端把名字也填在这里，不重写一遍
    cell: (k) =>
      !isGone(k) ? (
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

const switchTo = (k: KeyUsage, enabled: boolean) =>
  api("POST", `${pathOf(k)}/enabled`, { enabled })

async function setEnabled(k: KeyUsage, enabled: boolean) {
  const name = enabled ? "启用" : "停用"
  try {
    await switchTo(k, enabled)
    toastUndo(
      `已${name}`,
      () => {
        switchTo(k, !enabled)
          .catch((error) => toast.error(`撤销失败：${whyOf(error)}`))
          .finally(loadPool)
      },
      "key.undo"
    )
  } catch (error) {
    toast.error(`${name}失败：${whyOf(error)}`)
  }
  await loadPool()
}
async function remove(k: KeyUsage) {
  try {
    await api("DELETE", pathOf(k))
    toast.success("已删除")
  } catch (error) {
    toast.error(`删除失败：${whyOf(error)}`)
  }
  await loadPool()
}

function NameForm({ onMade }: { onMade: (made: NewKey) => void }) {
  const [name, setName] = useState("")
  const [tried, setTried] = useState(false)
  const got = useRef<NewKey>(null)
  const shown = tried && !name.trim() ? "没填" : null
  return (
    <DialogForm
      submit="新建"
      dirty={!!name.trim()}
      onSubmit={() => {
        setTried(true)
        if (!name.trim()) return false
        return api<NewKey>("POST", "/api/keys", { name: name.trim() }).then((made) => {
          got.current = made
          loadPool()
        })
      }}
      onDone={() => got.current && onMade(got.current)}
    >
      <FieldGroup>
        <Field data-invalid={!!shown} data-user-content>
          <div className="flex h-5 items-center justify-between gap-2">
            <FieldLabel htmlFor="key-name">名称</FieldLabel>
            <FieldError>{shown}</FieldError>
          </div>
          <Input
            id="key-name"
            autoComplete="off"
            maxLength={NAME_MAX}
            aria-invalid={!!shown}
            value={name}
            onChange={(e) => setName(e.target.value)}
          />
        </Field>
      </FieldGroup>
    </DialogForm>
  )
}

/** 完整的 Key 只在这里出现一次，关了就只剩打码的 */
const MadeKey = ({ made }: { made: NewKey }) => (
  <div className="flex flex-col gap-6">
    <FieldGroup>
      <Field>
        <span className="text-foreground">Key</span>
        <CommandLine actionId="key-new.key">{made.key}</CommandLine>
        <FieldDescription>只显示这一次，关掉前先复制</FieldDescription>
      </Field>
      <Field>
        <span className="text-foreground">接口地址</span>
        <CommandLine actionId="key-new.base">{`${location.origin}/v1`}</CommandLine>
      </Field>
    </FieldGroup>
    <DialogFooter>
      <DialogClose data-action-id="key-new.done" render={<Button />}>
        完成
      </DialogClose>
    </DialogFooter>
  </div>
)

function NewKeyFlow() {
  const [made, setMade] = useState<NewKey | null>(null)
  return made ? <MadeKey made={made} /> : <NameForm onMade={setMade} />
}

export const KeysPage = memo(function KeysPage() {
  const { pool, load } = useStore()
  const now = useNow()
  const away = useAway()
  const [query, setQuery] = useState("")
  const [sorting, setSorting] = useState<Sorting>(null)
  const [openId, setOpenId] = useState<string | null>(null)
  const [removing, setRemoving] = useState<KeyUsage | null>(null)
  const [removeOpen, setRemoveOpen] = useState(false)
  const [newOpen, setNewOpen] = useState(false)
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

  const newKey = (actionId: string, size?: "sm") => (
    <Button size={size} data-action-id={actionId} disabled={!pool} onClick={() => setNewOpen(true)}>
      <PlusIcon />
      新建 Key
    </Button>
  )

  return (
    <>
      <TopBar
        icon={KeyIcon}
        name="调用方 Key"
        search={{ label: "搜 Key", value: query, onChange: setQuery }}
        disabled={!pool}
      >
        {newKey("key.new", "sm")}
      </TopBar>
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
        none={{ icon: KeyIcon, title: "没有调用方 Key", action: newKey("key.new-empty") }}
        onClearFilter={() => setQuery("")}
        sorting={sorting}
        onSortingChange={setSorting}
        openId={openId}
        onOpen={(k) => setOpenId(k?.keyId ?? null)}
      />
      <Drawer
        wide
        trail="调用方 Key"
        of={away ? null : (keys.find((k) => k.keyId === openId) ?? null)}
        among={inOrder(rows, columns, sorting)}
        onStep={(k) => setOpenId(k.keyId)}
        onClose={() => !removeOpen && setOpenId(null)}
        table={table}
        actionId="key-drawer"
        keys={(k) =>
          k.managed
            ? [
                {
                  id: "remove",
                  icon: TrashIcon,
                  name: "删除",
                  danger: true,
                  onClick: () => {
                    setRemoving(k)
                    setRemoveOpen(true)
                  },
                },
              ]
            : []
        }
      >
        {(k) => {
          const used = timeOf(k.lastUsedAt)
          const created = timeOf(k.createdAt)
          return (
            <div data-user-content>
              <DrawerHead
                mark={null}
                name={labelOf(k)}
                sub={k.name ? k.key : null}
                actionId="key"
                keys={
                  k.managed
                    ? [
                        {
                          id: "enabled",
                          icon: k.active ? StopIcon : PlayIcon,
                          name: k.active ? "停用" : "启用",
                          onClick: () => setEnabled(k, !k.active),
                        },
                      ]
                    : undefined
                }
              >
                <StatusTag k={k} />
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
                {!isGone(k) && (
                  <Line name="来源">{k.managed ? "网页新建" : "服务器配置，网页上不能改"}</Line>
                )}
                {created !== null && <Line name="创建于">{fullTime(created)}</Line>}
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
      <RemoveDialog
        open={removeOpen}
        onOpenChange={setRemoveOpen}
        title="删除 Key"
        names={removing ? [labelOf(removing)] : []}
        actionId="key-remove"
        onRemove={() => removing && remove(removing)}
      />
      <FormDialog
        open={newOpen && !away}
        onOpenChange={setNewOpen}
        title="新建 Key"
        actionId="key-new"
      >
        <NewKeyFlow />
      </FormDialog>
    </>
  )
})
