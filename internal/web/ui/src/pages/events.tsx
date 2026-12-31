import { memo, useMemo, useRef, useState } from "react"

import type { PoolEvent } from "@/api"
import { Drawer, DrawerHead, Line, Section } from "@/components/kit/drawer"
import {
  ActivityIcon,
  ClockIcon,
  HistoryIcon,
  LayersIcon,
  MailIcon,
} from "@/components/kit/icons"
import { inOrder, type Sorting } from "@/components/kit/sort-key"
import { DataTable, NONE_PICKED, type Column, type Picked } from "@/components/kit/table"
import { FilterPick, TopBar } from "@/components/kit/topbar"
import { Ago, Bone, Clip, None, Tag, fullTime, type Tone } from "@/components/kit/values"
import { copyAndTell } from "@/components/kit/copy"
import { CopyIcon } from "@/components/kit/icons"
import { groupName, groupTone } from "@/pool"
import { useAway } from "@/stage"
import { loadPool, useNow, useStore } from "@/store"

const KINDS: Record<string, { name: string; tone: Tone }> = {
  switch: { name: "换号", tone: "info" },
  cooldown: { name: "冷却", tone: "cyan" },
  status: { name: "状态变化", tone: "violet" },
  account: { name: "账号", tone: "pink" },
  error: { name: "错误", tone: "destructive" },
}
export const kindOf = (id: string) =>
  KINDS[id] ?? { name: id || "事件", tone: "neutral" as const }

const YIELDS = ["group", "email"]
const NONE: PoolEvent[] = []
const idOf = (e: PoolEvent) => String(e.id)
const labelOf = (e: PoolEvent) => e.detail || kindOf(e.kind).name

const columnsOf = (now: number): Column<PoolEvent>[] => [
  {
    id: "detail",
    name: "内容",
    icon: HistoryIcon,
    size: 480,
    cell: (e) => (
      <span data-user-content className="block min-w-0">
        <Clip className="text-foreground">{e.detail || "—"}</Clip>
      </span>
    ),
    bone: <Bone.Text className="w-64" />,
  },
  {
    id: "kind",
    name: "类型",
    icon: ActivityIcon,
    size: 104,
    sort: (e) => kindOf(e.kind).name,
    cell: (e) => <Tag tone={kindOf(e.kind).tone}>{kindOf(e.kind).name}</Tag>,
    bone: <Bone.Tag />,
  },
  {
    id: "group",
    name: "组",
    icon: LayersIcon,
    size: 112,
    sort: (e) => e.group,
    cell: (e) => (e.group ? <Tag tone={groupTone(e.group)}>{groupName(e.group)}</Tag> : <None />),
    bone: <Bone.Tag />,
  },
  {
    id: "email",
    name: "账号",
    icon: MailIcon,
    size: 240,
    sort: (e) => e.email,
    cell: (e) =>
      e.email ? (
        <span data-user-content className="block min-w-0">
          <Clip>{e.email}</Clip>
        </span>
      ) : (
        <None />
      ),
    bone: <Bone.Text className="w-36" />,
  },
  {
    id: "time",
    name: "时间",
    icon: ClockIcon,
    size: 88,
    sort: (e) => Date.parse(e.time),
    cell: (e) => <Ago at={Date.parse(e.time)} now={now} />,
    bone: <Bone.Count />,
  },
]

export const EventsPage = memo(function EventsPage() {
  const { pool, load } = useStore()
  const now = useNow()
  const away = useAway()
  const [query, setQuery] = useState("")
  const [kinds, setKinds] = useState<string[]>([])
  const [sorting, setSorting] = useState<Sorting>(null)
  const [picked, setPicked] = useState<Picked>(NONE_PICKED)
  const [openId, setOpenId] = useState<string | null>(null)
  const table = useRef<HTMLTableElement>(null)
  const events = pool?.events ?? NONE
  const columns = useMemo(() => columnsOf(now), [now])
  const rows = useMemo(() => {
    const words = query.trim().toLowerCase()
    return events.filter(
      (e) =>
        (!kinds.length || kinds.includes(e.kind)) &&
        (!words ||
          `${e.detail} ${e.email ?? ""} ${e.group ?? ""} ${e.group ? groupName(e.group) : ""}`
            .toLowerCase()
            .includes(words))
    )
  }, [events, query, kinds])

  return (
    <>
      <TopBar
        icon={HistoryIcon}
        name="事件日志"
        search={{ label: "搜事件", value: query, onChange: setQuery }}
        picks={[
          <FilterPick
            key="kind"
            actionId="filter-kind"
            name="类型"
            value={kinds}
            onChange={setKinds}
            options={Object.entries(KINDS).map(([value, { name, tone }]) => ({
              value,
              label: name,
              show: <Tag tone={tone}>{name}</Tag>,
            }))}
            disabled={!pool}
          />,
        ]}
        disabled={!pool}
      />
      <DataTable
        ref={table}
        columns={columns}
        yields={YIELDS}
        numbered
        all={events}
        rows={rows}
        rowId={idOf}
        labelOf={labelOf}
        unit="条"
        actionId="events"
        state={load}
        onRetry={loadPool}
        none={{ icon: HistoryIcon, title: "没有事件" }}
        onClearFilter={() => {
          setQuery("")
          setKinds([])
        }}
        sorting={sorting}
        onSortingChange={setSorting}
        picked={picked}
        onPickedChange={setPicked}
        bulk={(chosen) => [
          {
            id: "copy",
            icon: CopyIcon,
            name: "复制",
            onClick: () =>
              copyAndTell(
                chosen
                  .map((e) =>
                    [fullTime(Date.parse(e.time)), kindOf(e.kind).name, e.email, e.detail]
                      .filter(Boolean)
                      .join("\t")
                  )
                  .join("\n")
              ),
          },
        ]}
        openId={openId}
        onOpen={(e) => setOpenId(e && idOf(e))}
      />
      <Drawer
        trail="事件日志"
        of={away ? null : (events.find((e) => idOf(e) === openId) ?? null)}
        among={inOrder(rows, columns, sorting)}
        onStep={(e) => setOpenId(idOf(e))}
        onClose={() => setOpenId(null)}
        table={table}
        actionId="event-drawer"
        keys={(e) => [
          { id: "copy", icon: CopyIcon, name: "复制内容", onClick: () => copyAndTell(e.detail) },
        ]}
      >
        {(e) => (
          <div data-user-content>
            <DrawerHead mark={null} name={kindOf(e.kind).name} sub={fullTime(Date.parse(e.time))}>
              <Tag tone={kindOf(e.kind).tone}>{kindOf(e.kind).name}</Tag>
            </DrawerHead>
            <Section name="内容">
              <p data-content className="break-words">
                {e.detail || "—"}
              </p>
            </Section>
            <Section>
              <Line name="组">
                {e.group ? <Tag tone={groupTone(e.group)}>{groupName(e.group)}</Tag> : <None />}
              </Line>
              <Line name="账号">{e.email ? <Clip>{e.email}</Clip> : <None />}</Line>
            </Section>
          </div>
        )}
      </Drawer>
    </>
  )
})
