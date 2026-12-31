import type { Account, Group } from "@/api"
import { CurrentTags, StatusTag, VerifyKey } from "@/accounts/tags"
import {
  ActivityIcon,
  AlertIcon,
  ChartIcon,
  ClockIcon,
  HourglassIcon,
  MailIcon,
  UserIcon,
} from "@/components/kit/icons"
import type { Column } from "@/components/kit/table"
import { Ago, Bone, Clip, Face, Figure, None, Pair, count } from "@/components/kit/values"
import { GROUPS, WINDOWS, isUsable, labelOf, quotaOf, statusOf, timeOf } from "@/pool"
import { QuotaLeft } from "@/quota"

/** 表窄了先藏谁：藏掉的抽屉里都有 */
export const YIELDS = ["email", "checked", "errors", "requests"]

const quotaColumn = (
  group: Group,
  groupName: string,
  window: string,
  windowName: string,
  now: number,
  threshold: number
): Column<Account> => ({
  id: `${group}-${window}`,
  name: `${groupName} ${windowName}`,
  icon: HourglassIcon,
  size: 148,
  sort: (a) => quotaOf(a, group, window, now)?.left,
  cell: (a) => (
    <QuotaLeft
      name={`${groupName} ${windowName} 剩余额度`}
      of={quotaOf(a, group, window, now)}
      threshold={threshold}
      now={now}
    />
  ),
  bone: <Bone.Usage />,
})

export const columnsOf = (now: number, threshold: number): Column<Account>[] => [
  {
    id: "name",
    name: "账号",
    icon: UserIcon,
    size: 232,
    sort: labelOf,
    cell: (a) => (
      <span data-slot="pair" data-wide data-user-content>
        <Face seed={a.email} />
        <Pair>
          <Clip
            className="text-foreground"
            full={a.note ? `${a.note} · ${a.email}` : undefined}
          >
            {labelOf(a)}
          </Clip>
          <CurrentTags a={a} />
        </Pair>
      </span>
    ),
    bone: <Bone.Person />,
  },
  {
    id: "status",
    name: "状态",
    icon: ActivityIcon,
    size: 132,
    // 能用的排前面，其余照状态的名字挨在一起
    sort: (a) => (isUsable(a) ? "0" : a.enabled ? `1${statusOf(a.status).name}` : "2"),
    cell: (a) => (
      <Pair>
        <StatusTag a={a} />
        <VerifyKey a={a} />
      </Pair>
    ),
    bone: <Bone.Tag />,
  },
  ...GROUPS.flatMap((group) =>
    WINDOWS.map((window) =>
      quotaColumn(group.id, group.name, window.id, window.name, now, threshold)
    )
  ),
  {
    id: "requests",
    name: "24h 请求",
    icon: ChartIcon,
    size: 104,
    sort: (a) => a.requests24h?.total ?? 0,
    text: (a) => count(a.requests24h?.total ?? 0),
    sum: { hows: ["合计", "平均", "最大"], of: (a) => a.requests24h?.total ?? 0 },
    cell: (a) => <Figure>{count(a.requests24h?.total ?? 0)}</Figure>,
    bone: <Bone.Count />,
  },
  {
    id: "errors",
    name: "24h 错误",
    icon: AlertIcon,
    size: 104,
    sort: (a) => a.requests24h?.errors ?? 0,
    text: (a) => count(a.requests24h?.errors ?? 0),
    sum: { hows: ["合计", "最大"], of: (a) => a.requests24h?.errors ?? 0 },
    cell: (a) => {
      const errors = a.requests24h?.errors ?? 0
      return <Figure level={errors ? "over" : undefined}>{count(errors)}</Figure>
    },
    bone: <Bone.Count />,
  },
  {
    id: "checked",
    name: "检查于",
    icon: ClockIcon,
    size: 88,
    sort: (a) => timeOf(a.checkedAt),
    cell: (a) => {
      const at = timeOf(a.checkedAt)
      return at === null ? <None /> : <Ago at={at} now={now} />
    },
    bone: <Bone.Count />,
  },
  {
    id: "email",
    name: "邮箱",
    icon: MailIcon,
    size: 240,
    sort: (a) => a.email,
    cell: (a) => (
      <span data-user-content className="block min-w-0">
        <Clip>{a.email}</Clip>
      </span>
    ),
    bone: <Bone.Text className="w-36" />,
  },
]
