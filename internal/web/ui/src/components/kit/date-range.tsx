import { useState } from "react"
import type { CustomComponents } from "react-day-picker"
import { zhCN } from "react-day-picker/locale"

import { CalendarIcon, ChevronDownIcon } from "@/components/kit/icons"
import { Button } from "@/components/ui/button"
import { Calendar, CalendarDayButton } from "@/components/ui/calendar"
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "@/components/ui/popover"
import { useHeld } from "@/components/kit/topbar"

/** 起止两天都算在内，记的是当天零点 */
export type DateSpan = { from: Date; to: Date }

const dayOf = (at: number, shift = 0) => {
  const d = new Date(at)
  return new Date(d.getFullYear(), d.getMonth(), d.getDate() + shift)
}
const monthOf = (at: number, shift: number, day: number) => {
  const d = new Date(at)
  return new Date(d.getFullYear(), d.getMonth() + shift, day)
}

export const PRESETS = {
  今天: (now: number) => ({ from: dayOf(now), to: dayOf(now) }),
  "7d": (now: number) => ({ from: dayOf(now, -6), to: dayOf(now) }),
  "30d": (now: number) => ({ from: dayOf(now, -29), to: dayOf(now) }),
  本月: (now: number) => ({ from: monthOf(now, 0, 1), to: dayOf(now) }),
  上月: (now: number) => ({ from: monthOf(now, -1, 1), to: monthOf(now, 0, 0) }),
} satisfies Record<string, (now: number) => DateSpan>
type Preset = keyof typeof PRESETS
const NAMES = Object.keys(PRESETS) as Preset[]
/** 预设的键的编号的最后一段 */
const PRESET_ID: Record<Preset, string> = {
  今天: "today",
  "7d": "7d",
  "30d": "30d",
  本月: "month",
  上月: "last-month",
}

/** 日历里的键：官方的样子，只加编号。哪一天不写进编号 */
const dayKeys = (actionId: string): Partial<CustomComponents> => ({
  DayButton: (props) => (
    <CalendarDayButton
      locale={zhCN}
      data-action-id={`${actionId}.day`}
      {...props}
    />
  ),
  PreviousMonthButton: (props) => (
    <button data-action-id={`${actionId}.prev-month`} {...props} />
  ),
  NextMonthButton: (props) => (
    <button data-action-id={`${actionId}.next-month`} {...props} />
  ),
})

export const sameSpan = (a: DateSpan, b: DateSpan) =>
  +a.from === +b.from && +a.to === +b.to

const short = (d: Date) => `${d.getMonth() + 1}/${d.getDate()}`

const datesOf = ({ from, to }: DateSpan) =>
  +from === +to ? short(from) : `${short(from)}–${short(to)}`

/** 日期范围的筛选件，放进 TopBar 的 time：按钮上一直写着现在是哪一段。左边预设，右边日历自选，点第二下就定了收起 */
export function DateRange({
  name,
  value,
  onChange,
  now,
  disabled,
  actionId = "date",
}: {
  name: string
  value: DateSpan
  onChange: (next: DateSpan) => void
  now: number
  disabled?: boolean
  /** 键的编号的第一段 */
  actionId?: string
}) {
  const [open, setOpen] = useState(false)
  /** 自选时点了第一下的那天 */
  const [start, setStart] = useState<Date | null>(null)
  const today = dayOf(now)
  const preset = NAMES.find((name) => sameSpan(PRESETS[name](now), value))
  const { shown, ...holding } = useHeld(preset ?? datesOf(value))

  function finish(next: DateSpan) {
    onChange(next)
    setOpen(false)
  }

  function choose(day: Date) {
    if (!start) setStart(day)
    else finish(day < start ? { from: day, to: start } : { from: start, to: day })
  }

  return (
    <Popover
      open={open}
      onOpenChange={(next) => {
        setOpen(next)
        holding.onOpenChange(next)
        if (next) setStart(null)
      }}
      onOpenChangeComplete={holding.onOpenChangeComplete}
    >
      <PopoverTrigger
        render={
          <Button
            variant="outline"
            size="sm"
            data-filter
            data-pick
            data-action-id={`${actionId}.open`}
            aria-label={`${name}：${shown}`}
            disabled={disabled}
          />
        }
      >
        <CalendarIcon />
        <span data-slot="pick-value">{shown}</span>
        <ChevronDownIcon className="text-muted-foreground" />
      </PopoverTrigger>
      <PopoverContent align="start" className="w-auto flex-row gap-0 p-0">
        <div data-slot="date-presets">
          {NAMES.map((name) => {
            const span = PRESETS[name](now)
            return (
              <Button
                key={name}
                variant="ghost"
                data-action-id={`${actionId}.preset.${PRESET_ID[name]}`}
                aria-pressed={!start && sameSpan(span, value)}
                onClick={() => finish(span)}
              >
                {name}
              </Button>
            )
          })}
        </div>
        <Calendar
          mode="range"
          locale={zhCN}
          components={dayKeys(actionId)}
          defaultMonth={value.to}
          selected={start ? { from: start, to: start } : value}
          onSelect={(_, day) => choose(day)}
          disabled={{ after: today }}
        />
      </PopoverContent>
    </Popover>
  )
}
