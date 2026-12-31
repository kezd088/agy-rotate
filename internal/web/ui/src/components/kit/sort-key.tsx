import { cn } from "cn"

import { SortIcon, type LucideIcon } from "@/components/kit/icons"
import { Button } from "@/components/ui/button"
import { IconTip } from "@/components/kit/icon-key"
import { Clip } from "@/components/kit/values"

/* 表头里的排序：共用的表和抽屉里的小表是同一颗键、同一种排法（design/表格.md「表头」） */

export type Sorting = { id: string; desc: boolean } | null

/** 照表头排的次序，导出时和表里一样 */
export function inOrder<Row>(
  rows: Row[],
  columns: {
    id: string
    sort?: (row: Row) => number | string | null | undefined
  }[],
  sorting: Sorting
) {
  const sort = columns.find((c) => c.id === sorting?.id)?.sort
  if (!sorting || !sort) return rows
  const sign = sorting.desc ? -1 : 1
  return rows.toSorted((a, b) => {
    const [x, y] = [sort(a) ?? null, sort(b) ?? null]
    if (x === null || y === null) return +(x === null) - +(y === null)
    return (
      sign *
      (typeof x === "string"
        ? x.localeCompare(String(y), "zh-CN")
        : x - Number(y))
    )
  })
}

/** 降序、升序、回到默认 */
const nextSorting = (now: Sorting, id: string): Sorting => {
  if (now?.id !== id) return { id, desc: true }
  return now.desc ? { id, desc: false } : null
}

type Dir = "asc" | "desc" | "none"
const dirOf = (sorting: Sorting, id: string): Dir => {
  if (sorting?.id !== id) return "none"
  return sorting.desc ? "desc" : "asc"
}

const ARIA_SORT = { asc: "ascending", desc: "descending", none: undefined } as const
/** 写在这一列的表头格上，读屏软件照它说排没排 */
export const ariaSort = (sorting: Sorting, id: string) =>
  ARIA_SORT[dirOf(sorting, id)]

/** 再点一下排序键会怎样 */
const NEXT_SORT: Record<Dir, string> = {
  none: "降序",
  desc: "升序",
  asc: "取消排序",
}

/** 没排时是一上一下两个箭头；排了只留一个、滑到中间，另一个淡掉。
    图标里前两笔是右边朝下的，后两笔是左边朝上的，各离中间 5 */
const SORT_MOVES: Record<Dir, string> = {
  none: "",
  desc: "[&>path:nth-child(-n+2)]:-translate-x-[5px] [&>path:nth-child(n+3)]:opacity-0",
  asc: "[&>path:nth-child(n+3)]:translate-x-[5px] [&>path:nth-child(-n+2)]:opacity-0",
}

/** 列名。能排的是一颗键，点一下换一态；不能排的只是名字 */
export function ColumnName({
  id,
  name,
  icon: Icon,
  sortable,
  sorting,
  onSortingChange,
  actionId,
}: {
  id: string
  name: string
  icon?: LucideIcon
  sortable: boolean
  sorting: Sorting
  onSortingChange: (sorting: Sorting) => void
  /** 编号的第一段，后面接 .sort. 和列的编号 */
  actionId: string
}) {
  if (!sortable)
    return Icon ? (
      <span data-slot="head-name">
        <Icon aria-hidden />
        <Clip>{name}</Clip>
      </span>
    ) : (
      <Clip>{name}</Clip>
    )
  const dir = dirOf(sorting, id)
  return (
    <IconTip name={NEXT_SORT[dir]}>
      <Button
        variant="ghost"
        size="xs"
        data-sort={dir}
        data-action-id={`${actionId}.sort.${id}`}
        onClick={() => onSortingChange(nextSorting(sorting, id))}
      >
        {Icon ? (
          <span data-slot="head-name">
            <Icon aria-hidden />
            <span className="truncate">{name}</span>
          </span>
        ) : (
          <span className="truncate">{name}</span>
        )}
        <SortIcon
          className={cn(
            "transition-opacity [&>path]:transition-[translate,opacity] motion-reduce:[&>path]:transition-opacity",
            SORT_MOVES[dir]
          )}
        />
      </Button>
    </IconTip>
  )
}
