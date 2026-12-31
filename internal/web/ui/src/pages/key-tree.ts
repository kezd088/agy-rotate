import type { Counts, KeyUsage } from "@/api"
import { inOrder, type Sorting } from "@/components/kit/sort-key"
import type { Column } from "@/components/kit/table"
import { timeOf } from "@/pool"

/** 表里的一行：一把 Key，或一个分组。分组的数由下面最底层的 Key 加起来，层数不限死（和 SPEED 用量页同一个规则）：
    Key 可以直接挂在任何一级，没分组的收在最后一组 */
export type Row = KeyUsage & {
  kind: "key" | "group" | "loose"
  /** 分组才有 */
  children?: Row[]
  /** 上一级近 7 天的 tokens；最上一级是全部加起来 */
  whole: number
}

export const LOOSE = "未分组"
const PERIODS = ["today", "week", "total"] as const

export const pathsOf = (keys: KeyUsage[]) =>
  [
    ...new Set(
      keys.flatMap(({ group }) => {
        const parts = group ? group.split("/") : []
        return parts.map((_, i) => parts.slice(0, i + 1).join("/"))
      })
    ),
  ].sort((a, b) => a.localeCompare(b, "zh-CN"))

export const leavesOf = (row: Row): Row[] => row.children?.flatMap(leavesOf) ?? [row]

const add = (rows: Counts[]): Counts => ({
  requests: rows.reduce((n, r) => n + r.requests, 0),
  errors: rows.reduce((n, r) => n + r.errors, 0),
  promptTokens: rows.reduce((n, r) => n + r.promptTokens, 0),
  completionTokens: rows.reduce((n, r) => n + r.completionTokens, 0),
  totalTokens: rows.reduce((n, r) => n + r.totalTokens, 0),
})

function parent(kind: "group" | "loose", id: string, name: string, children: Row[]): Row {
  const leaves = children.flatMap(leavesOf)
  const models = new Map<string, Counts[]>()
  for (const { models: used } of leaves)
    for (const m of used) models.set(m.model, [...(models.get(m.model) ?? []), m])
  const [today, week, total] = PERIODS.map((id) => add(leaves.map((k) => k[id])))
  return {
    kind,
    keyId: `${kind}:${id}`,
    name,
    group: id,
    key: "",
    active: leaves.some((k) => k.active),
    managed: false,
    today,
    week,
    total,
    models: [...models]
      .map(([model, list]) => ({ model, ...add(list) }))
      .sort((a, b) => b.requests - a.requests),
    lastUsedAt: leaves.reduce<string | undefined>(
      (last, k) => ((timeOf(k.lastUsedAt) ?? 0) > (timeOf(last) ?? 0) ? k.lastUsedAt : last),
      undefined
    ),
    whole: 0,
    children: children.map((c) => ({ ...c, whole: week.totalTokens })),
  }
}

const flatRow = (k: KeyUsage): Row => ({ ...k, kind: "key", whole: 0 })
export const flatOf = (keys: KeyUsage[]) => keys.map(flatRow)

export function treeOf(keys: KeyUsage[]): Row[] {
  /** 某一级下面的：先是下级分组，再是直接挂在这一级的 Key */
  const under = (path: string, list: KeyUsage[]): Row[] => {
    const at = path ? path.length + 1 : 0
    const names = [...new Set(list.filter((k) => k.group !== path).map((k) => k.group.slice(at).split("/")[0]))]
    return [
      ...names.map((name) => {
        const here = path ? `${path}/${name}` : name
        return parent(
          "group",
          here,
          name,
          under(
            here,
            list.filter((k) => `${k.group}/`.startsWith(`${here}/`))
          )
        )
      }),
      ...list.filter((k) => k.group === path).map(flatRow),
    ]
  }
  const rows = under(
    "",
    keys.filter((k) => k.group)
  )
  const loose = keys.filter((k) => !k.group)
  if (loose.length) rows.push(parent("loose", "", LOOSE, loose.map(flatRow)))
  const whole = add(rows.map((r) => r.week)).totalTokens
  return rows.map((r) => ({ ...r, whole }))
}

export const depthOf = (rows: Row[]): number =>
  rows.reduce((most, r) => Math.max(most, 1 + depthOf(r.children ?? [])), 0)

/** 抽屉里上一条、下一条的次序：表里从上到下的每一把 Key */
export const leavesInOrder = (rows: Row[], columns: Column<Row>[], sorting: Sorting): Row[] =>
  inOrder(rows, columns, sorting).flatMap((r) =>
    r.children ? leavesInOrder(r.children, columns, sorting) : [r]
  )
