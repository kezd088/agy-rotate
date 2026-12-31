import type { ReactNode } from "react"
import { cn } from "cn"

import { AllIcon, SwitchIcon } from "@/components/kit/icons"
import { Clip, Kind, Mark, Org } from "@/components/kit/values"
import { Button } from "@/components/ui/button"
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu"
import { useSidebar } from "@/components/ui/sidebar"

export type ScopeOption = {
  id: string
  name: string
  /** 浅色底、深色底各一张；没有的画楼的图标 */
  logo?: { light: string; dark: string }
}

const ALL = "全部公司"

const optionOf = (options: ScopeOption[], value: string | null) =>
  options.find((one) => one.id === value)

/** 现在看的是哪家；null 是全部。窄条的悬停提示也写它 */
export const scopeName = (options: ScopeOption[], value: string | null) =>
  value === null ? ALL : (optionOf(options, value)?.name ?? value)

const ROW =
  "flex h-7 min-w-0 flex-1 items-center justify-start gap-2 border-0 px-2 text-base font-medium text-foreground"

/** 侧栏顶上：现在看的是哪家，点开换一家（design/管理台.md「公司切换」）。管理台给 mark，换的是公司，第一项是全部公司；
    功能页写 what="工作区" 不给 mark，标跟着工作区换，没有「全部」。
    放在官方 SidebarHeader 里、开合键的左边；收成窄条只露标 */
export function ScopeSwitch({
  what = "公司",
  mark,
  options,
  value,
  onChange,
  switchable,
  actionId = "scope",
}: {
  /** 换的是什么 */
  what?: "公司" | "工作区"
  /** 产品的标，放进 20 的方块里；不给就画现在这一家自己的标 */
  mark?: ReactNode
  options: ScopeOption[]
  /** null 是全部公司 */
  value: string | null
  onChange: (next: string | null) => void
  /** 只管自己一家的人不能切：只写名字，不出箭头，点了没反应 */
  switchable: boolean
  /** 键的编号的第一段 */
  actionId?: string
}) {
  const { state, isMobile } = useSidebar()
  const name = scopeName(options, value)
  const brand = (
    <span
      data-slot="sidebar-brand"
      className={cn(
        "grid shrink-0 place-content-center",
        // 自己的标没有底，和导航的图标一样大，左边才对得齐
        mark ? "size-5 rounded-sm bg-primary text-primary-foreground" : "size-4"
      )}
    >
      {mark ?? <Mark logo={optionOf(options, value)?.logo} />}
    </span>
  )
  if (state === "collapsed" && !isMobile) return brand
  if (!switchable)
    return (
      <div data-user-content className={ROW}>
        {brand}
        <Clip>{name}</Clip>
      </div>
    )
  return (
    <DropdownMenu>
      <DropdownMenuTrigger
        data-action-id={`${actionId}.open`}
        data-user-content
        aria-label={`${what}：${name}`}
        render={<Button variant="ghost" className={ROW} />}
      >
        {brand}
        <Clip>{name}</Clip>
        <SwitchIcon className="size-3.5" />
      </DropdownMenuTrigger>
      {/* 工作区的键旁边还有搜索，比名字窄：菜单照内容的宽，不跟着键 */}
      <DropdownMenuContent
        data-fit={what === "公司" || undefined}
        className={what === "公司" ? undefined : "w-auto"}
        data-user-content
      >
        <DropdownMenuRadioGroup
          aria-label={what}
          value={value}
          onValueChange={onChange}
        >
          {what === "公司" && (
            <>
              <DropdownMenuRadioItem
                value={null}
                closeOnClick
                data-action-id={`${actionId}.all`}
              >
                <Kind icon={AllIcon}>{ALL}</Kind>
              </DropdownMenuRadioItem>
              <DropdownMenuSeparator />
            </>
          )}
          {options.map((one) => (
            <DropdownMenuRadioItem
              key={one.id}
              value={one.id}
              label={one.name}
              closeOnClick
              data-action-id={`${actionId}.option`}
            >
              <Org name={one.name} logo={one.logo} />
            </DropdownMenuRadioItem>
          ))}
        </DropdownMenuRadioGroup>
      </DropdownMenuContent>
    </DropdownMenu>
  )
}
