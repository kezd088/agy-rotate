import { memo, useEffect, useMemo, useRef, useState } from "react"

import { toast } from "sonner"

import { api, whyOf, type CallPage, type Counts, type KeyUsage } from "@/api"
import { copyAndTell } from "@/components/kit/copy"
import { Drawer, DrawerHead, KeyNums, Line, Section, SmallTable } from "@/components/kit/drawer"
import { FormDialog } from "@/components/kit/form-dialog"
import {
  ActivityIcon,
  AlertIcon,
  CalendarIcon,
  ChartIcon,
  ClockIcon,
  CopyIcon,
  EditIcon,
  FolderIcon,
  KeyIcon,
  LayersIcon,
  MoreIcon,
  PlayIcon,
  PlusIcon,
  StopIcon,
  TerminalIcon,
  TrashIcon,
} from "@/components/kit/icons"
import { IconKey, IconTip } from "@/components/kit/icon-key"
import { type Sorting } from "@/components/kit/sort-key"
import { DataTable, NONE_PICKED, type Column, type Picked } from "@/components/kit/table"
import { toastUndo } from "@/components/kit/toaster"
import { TopBar } from "@/components/kit/topbar"
import {
  Ago,
  Bone,
  Clip,
  Dot,
  Failed,
  Figure,
  HELD,
  Hint,
  More,
  None,
  Num,
  Pair,
  PartOf,
  Tag,
  count,
  fullTime,
} from "@/components/kit/values"
import { Button } from "@/components/ui/button"
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu"
import { RemoveDialog } from "@/confirm"
import { EditGroup, EditKey, MoveKeys, NewKeyFlow } from "@/pages/key-forms"
import { depthOf, flatOf, leavesInOrder, leavesOf, pathsOf, treeOf, type Row } from "@/pages/key-tree"
import { short, timeOf } from "@/pool"
import { goCalls, usePage } from "@/route"
import { useAway } from "@/stage"
import { loadPool, useNow, useStore } from "@/store"

const PERIODS = [
  { id: "today", name: "今日" },
  { id: "week", name: "近 7 天" },
  { id: "total", name: "累计" },
] as const

const YIELDS = ["models", "today", "total", "group"]
const GROUPED = "agy-rotate.keys.grouped"
const NONE: KeyUsage[] = []
const idOf = (k: Row) => k.keyId
const childrenOf = (k: Row) => k.children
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

const Status = ({ k }: { k: Row }) => {
  if (!k.children) return <StatusTag k={k} />
  const all = leavesOf(k).filter((one) => !isGone(one))
  const on = all.filter((one) => one.active).length
  return (
    <Hint tip={`${all.length} 个里在用 ${on} 个`} render={<span className="tabular-nums" />}>
      {`${on}/${all.length}`}
    </Hint>
  )
}

const columnsOf = (
  now: number,
  grouped: boolean,
  copy: (k: KeyUsage) => void
): Column<Row>[] => [
  {
    id: "name",
    name: "名称",
    icon: KeyIcon,
    size: 200,
    sort: labelOf,
    mark: (k) =>
      k.kind === "group" ? (
        <FolderIcon className="size-4" />
      ) : k.kind === "loose" ? (
        <Dot tone="neutral" />
      ) : (
        <KeyIcon className="size-4 text-muted-foreground" />
      ),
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
    cell: (k) => <Status k={k} />,
    bone: <Bone.Tag />,
  },
  {
    id: "key",
    name: "Key",
    icon: TerminalIcon,
    size: 152,
    cell: (k) =>
      k.children || isGone(k) ? (
        <None />
      ) : (
        <span className="block min-w-0 pr-7 font-mono text-xs">
          <Clip>{k.key}</Clip>
          {/* 钉在格子右边，每一行的键对成一列；格子自己是定位的参照 */}
          <span {...HELD} className="absolute inset-y-0 right-3 flex items-center">
            <IconKey
              icon={CopyIcon}
              name="复制完整 Key"
              data-action-id="keys.copy"
              onClick={() => copy(k)}
            />
          </span>
        </span>
      ),
    bone: <Bone.Text className="w-20" />,
  },
  ...PERIODS.map(
    ({ id, name }): Column<Row> => ({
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
  ...(grouped
    ? [
        {
          id: "share",
          name: "占上级",
          icon: LayersIcon,
          size: 128,
          sort: (k) => (k.whole ? k.week.totalTokens / k.whole : 0),
          cell: (k) => (
            <PartOf share name="近 7 天 tokens 占上级" part={k.week.totalTokens} whole={k.whole} />
          ),
          bone: <Bone.Usage />,
        } satisfies Column<Row>,
      ]
    : [
        {
          id: "group",
          name: "分组",
          icon: FolderIcon,
          size: 160,
          sort: (k) => k.group || undefined,
          cell: (k) => (k.group ? <Clip>{k.group}</Clip> : <None />),
          bone: <Bone.Text className="w-20" />,
        } satisfies Column<Row>,
      ]),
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

/** 一把或几把做同一件事，返回没做成的原因 */
async function run(who: KeyUsage[], send: (k: KeyUsage) => Promise<unknown>) {
  const failed: string[] = []
  for (const got of await Promise.allSettled(who.map(send)))
    if (got.status === "rejected") failed.push(whyOf(got.reason))
  await loadPool()
  return failed
}
const failure = (name: string, who: KeyUsage[], failed: string[]) =>
  toast.error(
    who.length === 1 ? `${name}失败：${failed[0]}` : `${name}：${failed.length} 个失败，${failed[0]}`
  )
const told = (done: string, who: KeyUsage[]) => (who.length > 1 ? `${done} ${who.length} 个` : done)

const switchTo = (who: KeyUsage[], enabled: boolean) =>
  run(who, (k) => api("POST", `${pathOf(k)}/enabled`, { enabled }))

async function setEnabled(who: KeyUsage[], enabled: boolean) {
  const name = enabled ? "启用" : "停用"
  const failed = await switchTo(who, enabled)
  if (failed.length) return failure(name, who, failed)
  toastUndo(
    told(`已${name}`, who),
    () => {
      switchTo(who, !enabled).then((bad) => bad.length && failure("撤销", who, bad))
    },
    "key.undo"
  )
}
async function remove(who: KeyUsage[]) {
  const failed = await run(who, (k) => api("DELETE", pathOf(k)))
  if (failed.length) failure("删除", who, failed)
  else toast.success(told("已删除", who))
}
const putIn = (who: KeyUsage[], group: string) =>
  api("POST", "/api/key-groups/set", { ids: who.map((k) => k.keyId), group })
/** 撤销时各回各的分组 */
async function moveTo(who: KeyUsage[], group: string) {
  await putIn(who, group)
  await loadPool()
  toastUndo(
    told(group ? "已移动" : "已移出分组", who),
    async () => {
      try {
        for (const was of new Set(who.map((k) => k.group)))
          await putIn(who.filter((k) => k.group === was), was)
      } catch (error) {
        failure("撤销", who, [whyOf(error)])
      }
      await loadPool()
    },
    "key.undo-move"
  )
}

/** 近 7 天每次出错的时间、模型和原因；换一把 Key 就重新取 */
function Errors({ of, now }: { of: KeyUsage; now: number }) {
  const [page, setPage] = useState<CallPage | null>(null)
  const [why, setWhy] = useState<string | null>(null)
  const [turn, setTurn] = useState(0)
  useEffect(() => {
    let gone = false
    api<CallPage>("GET", `/api/calls?result=failed&days=7&key=${encodeURIComponent(of.keyId)}`).then(
      (got) => {
        if (gone) return
        setPage(got)
        setWhy(null)
      },
      (error) => !gone && setWhy(whyOf(error))
    )
    return () => {
      gone = true
    }
    // 又多了错误就重取
  }, [of.keyId, of.week.errors, turn])
  const calls = page?.calls
  if (why && !calls) return <Failed say why={why} onRetry={() => setTurn((n) => n + 1)} actionId="key-errors" />
  // 开始记原因之前出的错，只有次数
  const untold = page ? of.week.errors - page.errors : 0
  return (
    <>
      {(!calls || calls.length > 0) && (
        <SmallTable
          unit="次"
          actionId="key-errors"
          loading={calls ? undefined : Math.min(of.week.errors, 5)}
          rows={calls ?? []}
          rowId={(c) => String(c.id)}
          columns={[
            { id: "why", name: "原因", ch: 22, cell: (c) => <Clip>{`${c.status === 200 ? "" : `${c.status} `}${c.error || "没有说明"}`}</Clip> },
            { id: "model", name: "模型", ch: 12, sort: (c) => c.model, cell: (c) => (c.model ? <Clip>{c.model}</Clip> : <None />) },
            { id: "time", name: "时间", ch: 5, sort: (c) => Date.parse(c.time), cell: (c) => <Ago at={Date.parse(c.time)} now={Math.max(now, Date.parse(c.time))} /> },
          ]}
        />
      )}
      {untold > 0 && (
        <p className="text-muted-foreground">{`${page!.errors ? "另有 " : ""}${count(untold)} 次当时没记原因`}</p>
      )}
    </>
  )
}

export const KeysPage = memo(function KeysPage() {
  const { pool, load } = useStore()
  const now = useNow()
  const away = useAway()
  const page = usePage()
  const [query, setQuery] = useState("")
  const [sorting, setSorting] = useState<Sorting>(null)
  const [openId, setOpenId] = useState<string | null>(null)
  const [removing, setRemoving] = useState<KeyUsage[]>([])
  const [removeOpen, setRemoveOpen] = useState(false)
  const [newOpen, setNewOpen] = useState(false)
  const [picked, setPicked] = useState<Picked>(NONE_PICKED)
  const [moving, setMoving] = useState<KeyUsage[]>([])
  const [moveOpen, setMoveOpen] = useState(false)
  // 关上时还在淡出，内容留到动完，所以开合和内容分开记
  const [editing, setEditing] = useState<Row | null>(null)
  const [editOpen, setEditOpen] = useState(false)
  const [grouped, setGrouped] = useState(() => localStorage.getItem(GROUPED) === "1")
  /** 完整的 Key，按标识；开着这一页才取 */
  const secrets = useRef<Record<string, string>>({})
  const table = useRef<HTMLTableElement>(null)
  const keys = pool?.keyUsage ?? NONE
  const ids = keys.map((k) => k.keyId).join()
  useEffect(() => {
    if (page !== "keys" || !ids) return
    api<Record<string, string>>("GET", "/api/keys").then(
      (got) => (secrets.current = got),
      () => {} // 没取到的，点复制时再取
    )
  }, [page, ids])
  const columns = useMemo(
    () =>
      columnsOf(now, grouped, async (k) => {
        try {
          // 已经取到的在点的这一下里直接复制：先等了别的，http 地址下浏览器不让写剪贴板
          if (!secrets.current[k.keyId])
            secrets.current = await api<Record<string, string>>("GET", "/api/keys")
          await copyAndTell(secrets.current[k.keyId])
        } catch (error) {
          toast.error(`没复制上：${whyOf(error)}`)
        }
      }),
    [now, grouped]
  )
  const found = useMemo(() => {
    const words = query.trim().toLowerCase()
    return keys.filter(
      (k) =>
        !words ||
        `${k.name} ${k.group} ${k.key} ${k.models.map(modelOf).join(" ")}`.toLowerCase().includes(words)
    )
  }, [keys, query])
  const shape = grouped ? treeOf : flatOf
  const all = useMemo(() => shape(keys), [shape, keys])
  const rows = useMemo(() => shape(found), [shape, found])
  const paths = useMemo(() => pathsOf(keys), [keys])
  const among = leavesInOrder(rows, columns, sorting)
  const opened = [...paths.map((path) => `group:${path}`), "loose:"]

  function regroup() {
    localStorage.setItem(GROUPED, grouped ? "0" : "1")
    setGrouped(!grouped)
    if (sorting?.id === "share") setSorting(null)
  }
  function edit(k: Row) {
    setEditing(k)
    setEditOpen(true)
  }
  function askRemove(who: KeyUsage[]) {
    setRemoving(who)
    setRemoveOpen(true)
  }
  /** 对一行能做的事，删除另放 */
  const keysOf = (k: Row) =>
    k.kind === "loose" || (k.kind === "key" && isGone(k))
      ? []
      : [
          {
            id: "edit",
            icon: EditIcon,
            name: k.kind === "group" ? "改分组名" : "改名称、分组",
            onClick: () => edit(k),
          },
          ...(k.managed
            ? [
                {
                  id: "enabled",
                  icon: k.active ? StopIcon : PlayIcon,
                  name: k.active ? "停用" : "启用",
                  onClick: () => setEnabled([k], !k.active),
                },
              ]
            : []),
        ]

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
        <IconTip name={grouped ? "取消分组" : "按分组看"}>
          <Button
            variant={grouped ? "secondary" : "outline"}
            size="icon-sm"
            aria-pressed={grouped}
            data-action-id="key.grouped"
            disabled={!pool}
            onClick={regroup}
          >
            <FolderIcon />
          </Button>
        </IconTip>
        {newKey("key.new", "sm")}
      </TopBar>
      <DataTable
        // 换看法、多了少了分组时换一张新的：分组一上来都展开
        key={grouped ? opened.join() : "flat"}
        ref={table}
        columns={columns}
        yields={YIELDS}
        numbered={!grouped}
        tree={
          grouped
            ? { childrenOf, levels: Math.max(2, depthOf(all)), opened, reveal: !!query.trim(), folds: true }
            : undefined
        }
        menu={(k) => {
          const can = keysOf(k)
          if (!can.length) return null
          return (
            <DropdownMenu>
              <DropdownMenuTrigger
                data-action-id="key-menu.open"
                render={<Button variant="ghost" size="icon-xs" />}
                aria-label={`${labelOf(k)} 的操作`}
              >
                <MoreIcon />
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end">
                {can.map(({ id, icon: Icon, name, onClick }) => (
                  <DropdownMenuItem key={id} data-action-id={`key-menu.${id}`} onClick={onClick}>
                    <Icon />
                    {name}
                  </DropdownMenuItem>
                ))}
                {k.managed && (
                  <DropdownMenuItem
                    variant="destructive"
                    data-action-id="key-menu.remove"
                    onClick={() => askRemove([k])}
                  >
                    <TrashIcon />
                    删除
                  </DropdownMenuItem>
                )}
              </DropdownMenuContent>
            </DropdownMenu>
          )
        }}
        all={all}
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
        picked={picked}
        onPickedChange={setPicked}
        bulk={(chosen) => {
          // 已移除的只剩用量，什么都做不了；服务器配置里的只能移分组
          const here = chosen.filter((k) => !isGone(k))
          const own = here.filter((k) => k.managed)
          const off = own.filter((k) => !k.active)
          const on = own.filter((k) => k.active)
          const turn = (who: KeyUsage[], enabled: boolean) => {
            void setEnabled(who, enabled)
            setPicked(NONE_PICKED)
          }
          return [
            {
              id: "move",
              icon: FolderIcon,
              name: "移到分组",
              count: here.length,
              onClick: () => {
                setMoving(here)
                setMoveOpen(true)
              },
            },
            { id: "enable", icon: PlayIcon, name: "启用", count: off.length, onClick: () => turn(off, true) },
            { id: "disable", icon: StopIcon, name: "停用", count: on.length, onClick: () => turn(on, false) },
            {
              id: "remove",
              icon: TrashIcon,
              name: "删除",
              danger: true,
              count: own.length,
              onClick: () => askRemove(own),
            },
          ]
        }}
        openId={openId}
        onOpen={(k) => setOpenId(k?.keyId ?? null)}
      />
      <Drawer
        wide
        trail="调用方 Key"
        of={away ? null : (among.find((k) => k.keyId === openId) ?? null)}
        among={among}
        onStep={(k) => setOpenId(k.keyId)}
        onClose={() => !removeOpen && !editOpen && setOpenId(null)}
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
                  onClick: () => askRemove([k]),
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
                keys={[
                  ...keysOf(k),
                  { id: "calls", icon: ActivityIcon, name: "请求明细", onClick: () => goCalls({ key: k.keyId }) },
                ]}
              >
                <StatusTag k={k} />
              </DrawerHead>
              {k.week.errors > 0 && (
                <Section name="近 7 天错误">
                  <Errors key={k.keyId} of={k} now={now} />
                </Section>
              )}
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
                <Line name="分组">{k.group ? <Clip>{k.group}</Clip> : <None />}</Line>
                {!isGone(k) && (
                  <Line name="来源">{k.managed ? "网页新建" : "服务器配置，网页上不能停用、删除"}</Line>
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
        names={removing.map(labelOf)}
        actionId="key-remove"
        onRemove={() => {
          setPicked(NONE_PICKED)
          remove(removing)
        }}
      />
      <FormDialog
        open={newOpen && !away}
        onOpenChange={setNewOpen}
        title="新建 Key"
        actionId="key-new"
      >
        <NewKeyFlow groups={paths} />
      </FormDialog>
      <FormDialog
        open={moveOpen && !away}
        onOpenChange={setMoveOpen}
        title={`移到分组 · ${moving.length} 个`}
        actionId="key-move"
      >
        <MoveKeys
          groups={paths}
          onMove={(group) => moveTo(moving, group)}
          onDone={() => {
            setMoveOpen(false)
            setPicked(NONE_PICKED)
          }}
        />
      </FormDialog>
      <FormDialog
        open={editOpen && !away}
        onOpenChange={setEditOpen}
        title={editing?.kind === "group" ? "改分组名" : "编辑 Key"}
        actionId="key-edit"
      >
        {editing?.kind === "group" ? (
          <EditGroup from={editing.group} onClose={() => setEditOpen(false)} />
        ) : (
          editing && <EditKey of={editing} groups={paths} onClose={() => setEditOpen(false)} />
        )}
      </FormDialog>
    </>
  )
})
