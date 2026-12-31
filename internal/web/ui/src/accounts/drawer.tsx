import { useState, type RefObject } from "react"

import type { Account } from "@/api"
import { isBusy, recheck, refresh, setCurrent, setEnabled, useBusy } from "@/accounts/actions"
import { EditLimits } from "@/accounts/limits"
import { CurrentTags, StatusTag, verifyUrl } from "@/accounts/tags"
import { copyAndTell } from "@/components/kit/copy"
import { Drawer, DrawerHead, Line, Section } from "@/components/kit/drawer"
import { FormDialog } from "@/components/kit/form-dialog"
import {
  CheckCircleIcon,
  CopyIcon,
  ExternalIcon,
  PinIcon,
  PlayIcon,
  RefreshIcon,
  SettingsIcon,
  StopIcon,
  TrashIcon,
} from "@/components/kit/icons"
import { Ago, Clip, Face, Figure, None, Taken, count, fullTime } from "@/components/kit/values"
import {
  GROUPS,
  WINDOWS,
  groupName,
  isUsable,
  labelOf,
  openTab,
  quotaOf,
  timeOf,
} from "@/pool"
import { QuotaLeft } from "@/quota"
import { useAway } from "@/stage"

const When = ({ at, now }: { at: string | undefined; now: number }) => {
  const time = timeOf(at)
  return time === null ? <None /> : <Ago at={time} now={now} />
}

export function AccountDrawer({
  account,
  among,
  onStep,
  onClose,
  onRemove,
  table,
  now,
  threshold,
}: {
  account: Account | null
  among: Account[]
  onStep: (a: Account) => void
  onClose: () => void
  onRemove: (a: Account) => void
  table: RefObject<HTMLTableElement | null>
  now: number
  threshold: number
}) {
  const busy = useBusy()
  const [limits, setLimits] = useState<Account | null>(null)
  return (
    <>
      <Drawer
        wide
        trail="账号池"
        of={useAway() ? null : account}
        among={among}
        onStep={onStep}
        onClose={onClose}
        table={table}
        actionId="account-drawer"
        keys={(a) => [
          { id: "copy", icon: CopyIcon, name: "复制邮箱", onClick: () => copyAndTell(a.email) },
          {
            id: "remove",
            icon: TrashIcon,
            name: "删除",
            danger: true,
            busy: isBusy(busy, a, "remove"),
            onClick: () => onRemove(a),
          },
        ]}
      >
        {(a) => {
          const verify = verifyUrl(a)
          const requests = a.requests24h ?? { total: 0, errors: 0 }
          return (
            <div data-user-content>
              <DrawerHead
                mark={<Face seed={a.email} size="lg" />}
                name={labelOf(a)}
                sub={a.note ? a.email : null}
                actionId="account"
                keys={[
                  ...(verify
                    ? [
                        {
                          id: "verify",
                          icon: ExternalIcon,
                          name: "去验证",
                          onClick: () => openTab(verify),
                        },
                      ]
                    : []),
                  {
                    id: "current",
                    icon: PinIcon,
                    name: "设为当前",
                    // 用不了的、两组都已经是它的，点了没有意义
                    disabled:
                      !isUsable(a) || GROUPS.every(({ id }) => a.currentFor?.includes(id)),
                    busy: isBusy(busy, a, "current"),
                    onClick: () => setCurrent(a),
                  },
                  {
                    id: "limits",
                    icon: SettingsIcon,
                    name: "调度",
                    onClick: () => setLimits(a),
                  },
                  {
                    id: "refresh",
                    icon: RefreshIcon,
                    name: "刷新额度",
                    busy: isBusy(busy, a, "refresh"),
                    onClick: () => refresh([a]),
                  },
                  {
                    id: "recheck",
                    icon: CheckCircleIcon,
                    name: "重新检查",
                    busy: isBusy(busy, a, "recheck"),
                    onClick: () => recheck(a),
                  },
                  {
                    id: "enabled",
                    icon: a.enabled ? StopIcon : PlayIcon,
                    name: a.enabled ? "禁用" : "启用",
                    busy: isBusy(busy, a, "enabled"),
                    onClick: () => setEnabled([a], !a.enabled),
                  },
                ]}
              >
                <StatusTag a={a} />
              </DrawerHead>
              {a.statusDetail && a.status !== "active" && (
                <Section name="原因">
                  <p data-content className="break-words">
                    {a.statusDetail}
                  </p>
                </Section>
              )}
              {GROUPS.map((group) => (
                <Section key={group.id} name={group.name}>
                  {WINDOWS.map((window) => (
                    <Line key={window.id} name={window.name}>
                      <QuotaLeft
                        full
                        name={`${group.name} ${window.name} 剩余额度`}
                        of={quotaOf(a, group.id, window.id, now)}
                        threshold={threshold}
                        now={now}
                      />
                    </Line>
                  ))}
                </Section>
              ))}
              <Section name="使用">
                <Line name="当前">{a.currentFor?.length ? <CurrentTags a={a} /> : <None />}</Line>
                <Line name="24h 请求">
                  <Figure>{count(requests.total)}</Figure>
                </Line>
                <Line name="24h 错误">
                  <Figure level={requests.errors ? "over" : undefined}>
                    {count(requests.errors)}
                  </Figure>
                </Line>
                <Line name="并发">
                  {a.max_concurrent ? (
                    <Taken name="并发" taken={a.inflight ?? 0} limit={a.max_concurrent} />
                  ) : (
                    <None />
                  )}
                </Line>
                <Line name="优先级">
                  {a.priority ? <Figure>{a.priority}</Figure> : <None />}
                </Line>
                {(a.weight ?? 1) !== 1 && (
                  <Line name="权重">
                    <Figure>{a.weight}</Figure>
                  </Line>
                )}
                {(a.load_factor ?? 0) > 0 && (
                  <Line name="负载系数">
                    <Figure>{a.load_factor}</Figure>
                  </Line>
                )}
                {a.routing_off && (
                  <Line name="路由">
                    <Clip>不参与路由</Clip>
                  </Line>
                )}
                <Line name="冷却">
                  {a.cooldowns?.length ? (
                    <Clip>
                      {a.cooldowns
                        .map(({ group, until }) => `${groupName(group)} 到 ${fullTime(Date.parse(until)).slice(5)}`)
                        .join("、")}
                    </Clip>
                  ) : (
                    <None />
                  )}
                </Line>
                <Line name="最近使用">
                  <When at={a.lastUsedAt} now={now} />
                </Line>
                <Line name="检查于">
                  <When at={a.checkedAt} now={now} />
                </Line>
                <Line name="套餐">
                  {a.tierName || a.paidTier ? (
                    <Clip>{a.tierName || a.paidTier || ""}</Clip>
                  ) : (
                    <None />
                  )}
                </Line>
              </Section>
            </div>
          )
        }}
      </Drawer>
      <FormDialog
        open={!!limits && !useAway()}
        onOpenChange={(open) => !open && setLimits(null)}
        title={limits ? `调度 · ${labelOf(limits)}` : "调度"}
        actionId="account-limits"
      >
        {limits && <EditLimits key={limits.email} of={limits} onClose={() => setLimits(null)} />}
      </FormDialog>
    </>
  )
}
