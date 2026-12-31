import { memo, useMemo, useRef, useState } from "react"
import { toast } from "sonner"

import { api, whyOf, type Machine } from "@/api"
import { CommandLine } from "@/command"
import { copyAndTell } from "@/components/kit/copy"
import { Drawer, DrawerHead, Line, Section } from "@/components/kit/drawer"
import { FormDialog } from "@/components/kit/form-dialog"
import {
  ActivityIcon,
  ClockIcon,
  CopyIcon,
  LayersIcon,
  LoadingIcon,
  PlayIcon,
  PlusIcon,
  RouteIcon,
  StopIcon,
  ToolboxIcon,
  TrashIcon,
} from "@/components/kit/icons"
import { inOrder, type Sorting } from "@/components/kit/sort-key"
import { DataTable, NONE_PICKED, type Column, type Picked } from "@/components/kit/table"
import { toastUndo } from "@/components/kit/toaster"
import { TopBar } from "@/components/kit/topbar"
import { Ago, Bone, Clip, None, Tag, fullTime } from "@/components/kit/values"
import { Button } from "@/components/ui/button"
import { DialogClose, DialogFooter } from "@/components/ui/dialog"
import { Field, FieldGroup } from "@/components/ui/field"
import { RemoveDialog } from "@/confirm"
import { timeOf } from "@/pool"
import { useAway } from "@/stage"
import { loadMachines, useNow, useStore } from "@/store"

type Range = "all" | "on" | "off"
const NONE: Machine[] = []
const YIELDS = ["version", "id"]
const idOf = (m: Machine) => m.id
const labelOf = (m: Machine) => m.name || m.id
const pathOf = (m: Machine) => `/api/admin/machines/${encodeURIComponent(m.id)}`

/** 目标机器上装客户端的命令 */
export const INSTALL = `agy-rotate client install --server ${location.origin} --token-stdin`

const StatusTag = ({ m }: { m: Machine }) => (
  <Tag tone={m.enabled ? "success" : "neutral"} dot>
    {m.enabled ? "已启用" : "已禁用"}
  </Tag>
)
const Seen = ({ m, now }: { m: Machine; now: number }) => {
  const at = timeOf(m.lastSeenAt)
  return at === null ? <None /> : <Ago at={at} now={now} />
}

const columnsOf = (now: number): Column<Machine>[] => [
  {
    id: "name",
    name: "机器",
    icon: ToolboxIcon,
    size: 240,
    sort: labelOf,
    cell: (m) => (
      <span data-user-content className="block min-w-0">
        <Clip className="text-foreground">{labelOf(m)}</Clip>
      </span>
    ),
    bone: <Bone.Text className="w-32" />,
  },
  {
    id: "status",
    name: "状态",
    icon: ActivityIcon,
    size: 112,
    sort: (m) => (m.enabled ? 0 : 1),
    cell: (m) => <StatusTag m={m} />,
    bone: <Bone.Tag />,
  },
  {
    id: "seen",
    name: "最后在线",
    icon: ClockIcon,
    size: 112,
    sort: (m) => timeOf(m.lastSeenAt),
    cell: (m) => <Seen m={m} now={now} />,
    bone: <Bone.Count />,
  },
  {
    id: "ip",
    name: "最近 IP",
    icon: RouteIcon,
    size: 160,
    sort: (m) => m.lastIp,
    cell: (m) => (m.lastIp ? <Clip>{m.lastIp}</Clip> : <None />),
    bone: <Bone.Text className="w-24" />,
  },
  {
    id: "version",
    name: "客户端版本",
    icon: LayersIcon,
    size: 136,
    sort: (m) => m.clientVersion,
    cell: (m) => (m.clientVersion ? <Clip>{m.clientVersion}</Clip> : <None />),
    bone: <Bone.Text className="w-16" />,
  },
  {
    id: "id",
    name: "ID",
    icon: CopyIcon,
    size: 240,
    cell: (m) => (
      <span className="block min-w-0 font-mono text-xs">
        <Clip>{m.id}</Clip>
      </span>
    ),
    bone: <Bone.Text className="w-36" />,
  },
]

const switchTo = (who: Machine[], enabled: boolean) =>
  Promise.all(who.map((m) => api("POST", `${pathOf(m)}/enabled`, { enabled })))

async function setEnabled(who: Machine[], enabled: boolean) {
  const name = enabled ? "启用" : "禁用"
  try {
    await switchTo(who, enabled)
    toastUndo(
      `已${name}`,
      () => {
        switchTo(who, !enabled)
          .catch((error) => toast.error(`撤销失败：${whyOf(error)}`))
          .finally(loadMachines)
      },
      "machine.undo"
    )
  } catch (error) {
    toast.error(`${name}失败：${whyOf(error)}`)
  }
  await loadMachines()
}
async function remove(who: Machine[]) {
  try {
    await Promise.all(who.map((m) => api("DELETE", pathOf(m))))
    toast.success("已删除")
  } catch (error) {
    toast.error(`删除失败：${whyOf(error)}`)
  }
  await loadMachines()
}

export const MachinesPage = memo(function MachinesPage() {
  const { machines: got, machineLoad } = useStore()
  const now = useNow()
  const away = useAway()
  const [range, setRange] = useState<Range>("all")
  const [query, setQuery] = useState("")
  const [sorting, setSorting] = useState<Sorting>(null)
  const [picked, setPicked] = useState<Picked>(NONE_PICKED)
  const [openId, setOpenId] = useState<string | null>(null)
  const [removing, setRemoving] = useState<Machine[]>([])
  const [removeOpen, setRemoveOpen] = useState(false)
  const [asking, setAsking] = useState(false)
  const [token, setToken] = useState("")
  const [tokenOpen, setTokenOpen] = useState(false)
  const table = useRef<HTMLTableElement>(null)
  const machines = got ?? NONE
  const columns = useMemo(() => columnsOf(now), [now])
  const found = useMemo(() => {
    const words = query.trim().toLowerCase()
    return machines.filter(
      (m) =>
        !words || `${m.name ?? ""} ${m.id} ${m.lastIp ?? ""}`.toLowerCase().includes(words)
    )
  }, [machines, query])
  const inRange = (m: Machine, id: Range) => id === "all" || m.enabled === (id === "on")
  const rows = found.filter((m) => inRange(m, range))
  const countOf = (id: Range) =>
    got
      ? found.filter((m) => inRange(m, id)).length
      : machineLoad === "loading"
        ? ("loading" as const)
        : undefined

  async function createToken() {
    setAsking(true)
    try {
      const made = await api<{ token: string }>("POST", "/api/admin/bootstrap")
      setToken(made.token)
      setTokenOpen(true)
    } catch (error) {
      toast.error(`创建失败：${whyOf(error)}`)
    }
    setAsking(false)
  }
  function askRemove(who: Machine[]) {
    setRemoving(who)
    setRemoveOpen(true)
  }

  const tokenKey = (actionId: string, size?: "sm") => (
    <Button size={size} data-action-id={actionId} disabled={asking} onClick={createToken}>
      {asking ? <LoadingIcon className="animate-spin" /> : <PlusIcon />}
      创建安装 Token
    </Button>
  )

  return (
    <>
      <TopBar
        icon={ToolboxIcon}
        name="接入机器"
        range={{
          label: "范围",
          value: range,
          onChange: setRange,
          items: [
            { id: "all" as const, name: "全部", count: countOf("all") },
            { id: "on" as const, name: "已启用", tone: "success" as const, count: countOf("on") },
            { id: "off" as const, name: "已禁用", tone: "neutral" as const, count: countOf("off") },
          ],
        }}
        search={{ label: "搜机器", value: query, onChange: setQuery }}
      >
        {tokenKey("machine.token", "sm")}
      </TopBar>
      <DataTable
        ref={table}
        columns={columns}
        yields={YIELDS}
        numbered
        all={machines}
        rows={rows}
        rowId={idOf}
        labelOf={labelOf}
        unit="台"
        actionId="machines"
        state={machineLoad}
        onRetry={loadMachines}
        none={{
          icon: ToolboxIcon,
          title: "没有接入机器",
          action: tokenKey("machine.token-empty"),
        }}
        onClearFilter={() => {
          setQuery("")
          setRange("all")
        }}
        sorting={sorting}
        onSortingChange={setSorting}
        picked={picked}
        onPickedChange={setPicked}
        bulk={(chosen) => {
          const off = chosen.filter((m) => !m.enabled)
          const on = chosen.filter((m) => m.enabled)
          return [
            {
              id: "enable",
              icon: PlayIcon,
              name: "启用",
              count: off.length,
              onClick: () => {
                setPicked(NONE_PICKED)
                setEnabled(off, true)
              },
            },
            {
              id: "disable",
              icon: StopIcon,
              name: "禁用",
              count: on.length,
              onClick: () => {
                setPicked(NONE_PICKED)
                setEnabled(on, false)
              },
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
        onOpen={(m) => setOpenId(m?.id ?? null)}
      />
      <Drawer
        trail="接入机器"
        of={away ? null : (machines.find((m) => m.id === openId) ?? null)}
        among={inOrder(rows, columns, sorting)}
        onStep={(m) => setOpenId(m.id)}
        onClose={() => !removeOpen && setOpenId(null)}
        table={table}
        actionId="machine-drawer"
        keys={(m) => [
          {
            id: "remove",
            icon: TrashIcon,
            name: "删除",
            danger: true,
            onClick: () => askRemove([m]),
          },
        ]}
      >
        {(m) => {
          const created = timeOf(m.createdAt)
          return (
            <div data-user-content>
              <DrawerHead
                mark={null}
                name={labelOf(m)}
                sub={m.name ? m.id : null}
                actionId="machine"
                keys={[
                  {
                    id: "enabled",
                    icon: m.enabled ? StopIcon : PlayIcon,
                    name: m.enabled ? "禁用" : "启用",
                    onClick: () => setEnabled([m], !m.enabled),
                  },
                  {
                    id: "copy",
                    icon: CopyIcon,
                    name: "复制 ID",
                    onClick: () => copyAndTell(m.id),
                  },
                ]}
              >
                <StatusTag m={m} />
              </DrawerHead>
              <Section>
                <Line name="最后在线">
                  <Seen m={m} now={now} />
                </Line>
                <Line name="最近 IP">{m.lastIp ? <Clip>{m.lastIp}</Clip> : <None />}</Line>
                <Line name="版本">
                  {m.clientVersion ? <Clip>{m.clientVersion}</Clip> : <None />}
                </Line>
                <Line name="创建于">
                  {created === null ? <None /> : fullTime(created)}
                </Line>
              </Section>
            </div>
          )
        }}
      </Drawer>
      <RemoveDialog
        open={removeOpen}
        onOpenChange={setRemoveOpen}
        title="删除机器"
        names={removing.map(labelOf)}
        actionId="machine-remove"
        onRemove={() => {
          setPicked(NONE_PICKED)
          remove(removing)
        }}
      />
      <FormDialog
        open={tokenOpen && !away}
        onOpenChange={setTokenOpen}
        title="安装 Token"
        actionId="machine-token"
      >
        <div className="flex flex-col gap-6">
          <FieldGroup>
            <Field>
              <span className="text-foreground">一次性 Token</span>
              <CommandLine actionId="machine-token.token">{token}</CommandLine>
            </Field>
            <Field>
              <span className="text-foreground">目标机器上执行</span>
              <CommandLine actionId="machine-token.install">{INSTALL}</CommandLine>
              <CommandLine actionId="machine-token.run">agy</CommandLine>
            </Field>
          </FieldGroup>
          <DialogFooter>
            <DialogClose data-action-id="machine-token.done" render={<Button />}>
              完成
            </DialogClose>
          </DialogFooter>
        </div>
      </FormDialog>
    </>
  )
})
