import { useState } from "react"

import { XIcon, type LucideIcon } from "@/components/kit/icons"
import { Button } from "@/components/ui/button"
import { Separator } from "@/components/ui/separator"
import { IconTip } from "@/components/kit/icon-key"

/** 批量条上的键 */
export type BulkKey = {
  /** 编号的最后一段，写小写英文，比如 export */
  id: string
  icon: LucideIcon
  name: string
  /** 勾中的里面轮得上几个；0 个时置灰 */
  count?: number
  /** 会删东西的，隔一条线，放最后 */
  danger?: boolean
  onClick: () => void
}

/** 表和素材网格共用的一条：勾了才浮出来。退场时还在淡出，数和键留着刚才的，不闪成 0 */
export function BulkBar({
  chosen,
  keys,
  onClear,
  actionId,
}: {
  chosen: number
  keys: BulkKey[]
  onClear: () => void
  actionId: string
}) {
  const open = chosen > 0
  const [last, setLast] = useState({ chosen, keys })
  if (open && (last.chosen !== chosen || last.keys !== keys))
    setLast({ chosen, keys })
  const shown = open ? { chosen, keys } : last
  return (
    <div
      data-slot="bulkbar"
      role="toolbar"
      aria-label="批量操作"
      inert={!open}
    >
      <span>已选 {shown.chosen}</span>
      <IconTip name="清空">
        <Button
          variant="ghost"
          size="icon"
          aria-label="清空"
          data-action-id={`${actionId}.clear-picked`}
          className="text-muted-foreground"
          onClick={onClear}
        >
          <XIcon className="size-3.5" />
        </Button>
      </IconTip>
      {shown.keys.map(({ id, icon: Icon, name, count, danger, onClick }) => [
        danger && (
          <Separator
            key={`${name}-line`}
            orientation="vertical"
            className="mx-1 h-4 self-center! bg-border"
          />
        ),
        <Button
          key={name}
          variant="ghost"
          data-action-id={`${actionId}.bulk.${id}`}
          className="text-foreground"
          disabled={count === 0}
          onClick={onClick}
        >
          <Icon
            className={danger ? "text-destructive-dot" : "text-muted-foreground"}
          />
          {name}
          {count !== undefined && (
            <span className="text-muted-foreground">{count}</span>
          )}
        </Button>,
      ])}
    </div>
  )
}
