import { memo, useMemo, useRef, useState } from "react"

import type { Account } from "@/api"
import { refresh, remove, setEnabled } from "@/accounts/actions"
import { AddDialog } from "@/accounts/add"
import { YIELDS, columnsOf } from "@/accounts/columns"
import { AccountDrawer } from "@/accounts/drawer"
import {
  AlertIcon,
  PlayIcon,
  PlusIcon,
  RefreshIcon,
  StopIcon,
  TrashIcon,
  UsersIcon,
} from "@/components/kit/icons"
import { inOrder, type Sorting } from "@/components/kit/sort-key"
import { DataTable, NONE_PICKED, type Picked } from "@/components/kit/table"
import { FilterPick, FilterToggle, TopBar } from "@/components/kit/topbar"
import { Tag } from "@/components/kit/values"
import { Button } from "@/components/ui/button"
import { RemoveDialog } from "@/confirm"
import { GROUPS, STATUSES, groupLeft, isUsable, labelOf, levelOf, statusOf } from "@/pool"
import { useAsk } from "@/route"
import { loadPool, useNow, useStore } from "@/store"

type Range = "all" | "usable" | "attention" | "disabled"
const RANGES: { id: Range; name: string; tone?: "success" | "pending" | "neutral" }[] = [
  { id: "all", name: "全部" },
  { id: "usable", name: "可用", tone: "success" },
  { id: "attention", name: "需要处理", tone: "pending" },
  { id: "disabled", name: "已禁用", tone: "neutral" },
]
const inRange = (a: Account, range: Range) =>
  range === "all" ||
  (range === "usable" ? isUsable(a) : range === "disabled" ? !a.enabled : !isUsable(a))

const QUOTAS = GROUPS.flatMap(({ id, name }) => [
  { value: `${id}:warn`, label: `${name} 偏低` },
  { value: `${id}:over`, label: `${name} 用尽` },
])

type Filter = { range: Range; query: string; status: string[]; quota: string[]; failed: boolean }
const NO_FILTER: Filter = { range: "all", query: "", status: [], quota: [], failed: false }

const idOf = (a: Account) => a.email
const NOBODY: Account[] = []

export const AccountsPage = memo(function AccountsPage() {
  const { pool, load } = useStore()
  const now = useNow()
  const ask = useAsk()
  const [filter, setFilter] = useState(NO_FILTER)
  const [sorting, setSorting] = useState<Sorting>(null)
  const [picked, setPicked] = useState<Picked>(NONE_PICKED)
  const [openId, setOpenId] = useState<string | null>(null)
  const [adding, setAdding] = useState(false)
  // 确认框关上时还在淡出，内容留到动完，所以开合和内容分开记
  const [removing, setRemoving] = useState<Account[]>([])
  const [removeOpen, setRemoveOpen] = useState(false)
  const table = useRef<HTMLTableElement>(null)

  // 从总览点过来：照要的筛，要看哪个号就打开它
  const [seen, setSeen] = useState(0)
  if (seen !== ask.n) {
    setSeen(ask.n)
    setFilter({
      ...NO_FILTER,
      range: ask.range ?? "all",
      status: ask.status ? [ask.status] : [],
    })
    setOpenId(ask.email ?? null)
  }

  const threshold = pool?.threshold ?? 0
  const accounts = pool?.accounts ?? NOBODY
  const columns = useMemo(() => columnsOf(now, threshold), [now, threshold])

  /** 除了分段以外的条件都对上的，分段上的数照它们数 */
  const found = useMemo(() => {
    const words = filter.query.trim().toLowerCase()
    return accounts.filter((a) => {
      if (
        words &&
        !`${a.email} ${a.note ?? ""} ${statusOf(a.status).name}`.toLowerCase().includes(words)
      )
        return false
      if (filter.failed && !a.requests24h?.errors) return false
      // 禁用了的算「已禁用」，不算它原来的状态，和总览的数、表里第一枚签一样
      if (filter.status.length && !(a.enabled && filter.status.includes(a.status))) return false
      return (
        !filter.quota.length ||
        filter.quota.some((one) => {
          const [group, level] = one.split(":")
          const left = groupLeft(a, group as "gemini" | "3p", now)
          return left !== null && levelOf(left, threshold) === level
        })
      )
    })
  }, [accounts, filter.query, filter.status, filter.quota, filter.failed, now, threshold])
  // 没点列名排序时，能用的在前
  const rows = useMemo(() => {
    const here = found.filter((a) => inRange(a, filter.range))
    return [...here.filter(isUsable), ...here.filter((a) => !isUsable(a))]
  }, [found, filter.range])

  const countOf = (range: Range) =>
    pool
      ? found.filter((a) => inRange(a, range)).length
      : load === "loading"
        ? ("loading" as const)
        : undefined

  function askRemove(who: Account[]) {
    setRemoving(who)
    setRemoveOpen(true)
  }

  const addKey = (actionId: string, size?: "sm") => (
    <Button size={size} data-action-id={actionId} disabled={!pool} onClick={() => setAdding(true)}>
      <PlusIcon />
      添加账号
    </Button>
  )

  return (
    <>
      <TopBar
        icon={UsersIcon}
        name="账号池"
        range={{
          label: "范围",
          value: filter.range,
          onChange: (range) => setFilter({ ...filter, range }),
          items: RANGES.map((one) => ({ ...one, count: countOf(one.id) })),
        }}
        search={{
          label: "搜账号",
          value: filter.query,
          onChange: (query) => setFilter({ ...filter, query }),
        }}
        picks={[
          <FilterPick
            key="status"
            actionId="filter-status"
            name="状态"
            value={filter.status}
            onChange={(status) => setFilter({ ...filter, status })}
            options={STATUSES.map((id) => ({
              value: id,
              label: statusOf(id).name,
              show: (
                <Tag tone={statusOf(id).tone} dot>
                  {statusOf(id).name}
                </Tag>
              ),
            }))}
            disabled={!pool}
          />,
          <FilterPick
            key="quota"
            actionId="filter-quota"
            name="额度"
            value={filter.quota}
            onChange={(quota) => setFilter({ ...filter, quota })}
            options={QUOTAS}
            disabled={!pool}
          />,
          <FilterToggle
            key="failed"
            actionId="filter-failed"
            name="24h 有错误"
            icon={AlertIcon}
            tone="destructive"
            value={filter.failed}
            onChange={(failed) => setFilter({ ...filter, failed })}
            disabled={!pool}
          />,
        ]}
        disabled={!pool}
      >
        {addKey("account.add", "sm")}
      </TopBar>

      <DataTable
        ref={table}
        columns={columns}
        yields={YIELDS}
        numbered
        all={accounts}
        rows={rows}
        rowId={idOf}
        labelOf={labelOf}
        unit="个"
        sumsKey="accounts"
        actionId="accounts"
        state={load}
        onRetry={loadPool}
        none={{
          icon: UsersIcon,
          title: "没有账号",
          action: addKey("account.add-empty"),
        }}
        onClearFilter={() => setFilter(NO_FILTER)}
        sorting={sorting}
        onSortingChange={setSorting}
        picked={picked}
        onPickedChange={setPicked}
        bulk={(chosen) => {
          const off = chosen.filter((a) => !a.enabled)
          const on = chosen.filter((a) => a.enabled)
          const then = (go: void | Promise<unknown>) => {
            void go
            setPicked(NONE_PICKED)
          }
          return [
            {
              id: "refresh",
              icon: RefreshIcon,
              name: "刷新额度",
              onClick: () => then(refresh(chosen)),
            },
            {
              id: "enable",
              icon: PlayIcon,
              name: "启用",
              count: off.length,
              onClick: () => then(setEnabled(off, true)),
            },
            {
              id: "disable",
              icon: StopIcon,
              name: "禁用",
              count: on.length,
              onClick: () => then(setEnabled(on, false)),
            },
            {
              id: "remove",
              icon: TrashIcon,
              name: "删除",
              danger: true,
              onClick: () => askRemove(chosen),
            },
          ]
        }}
        openId={openId}
        onOpen={(a) => setOpenId(a?.email ?? null)}
      />

      <AccountDrawer
        account={accounts.find((a) => a.email === openId) ?? null}
        among={inOrder(rows, columns, sorting)}
        onStep={(a) => setOpenId(a.email)}
        // 确认框开着时按 Esc 只关确认框
        onClose={() => !removeOpen && setOpenId(null)}
        onRemove={(a) => askRemove([a])}
        table={table}
        now={now}
        threshold={threshold}
      />

      <RemoveDialog
        open={removeOpen}
        onOpenChange={setRemoveOpen}
        title="删除账号"
        names={removing.map(labelOf)}
        actionId="account-remove"
        onRemove={() => {
          setPicked(NONE_PICKED)
          remove(removing)
        }}
      />

      <AddDialog open={adding} onOpenChange={setAdding} />
    </>
  )
})
