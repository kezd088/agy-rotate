import { memo, useLayoutEffect, useRef, useState, type CSSProperties, type ReactNode } from "react"
import { toast } from "sonner"

import { api, whyOf, type Account, type PoolState } from "@/api"
import {
  ActivityIcon,
  ChevronRightIcon,
  ClockIcon,
  HistoryIcon,
  HomeIcon,
  HourglassIcon,
  LoadingIcon,
  RefreshIcon,
  RouteIcon,
  ToolboxIcon,
  UsersIcon,
  type LucideIcon,
} from "@/components/kit/icons"
import { TopBar } from "@/components/kit/topbar"
import {
  Ago,
  Clip,
  Dot,
  Face,
  Failed,
  Figure,
  None,
  Tag,
  count,
  type Tone,
} from "@/components/kit/values"
import { Button } from "@/components/ui/button"
import { ScrollArea } from "@/components/ui/scroll-area"
import { kindOf } from "@/pages/events"
import { GROUPS, STATUSES, WINDOWS, isUsable, labelOf, quotaOf, statusOf } from "@/pool"
import { QuotaLeft } from "@/quota"
import { goAccounts, hrefOf, type Ask } from "@/route"
import { loadMachines, loadPool, reloadPool, useNow, useStore, type Load } from "@/store"

/** 总览里的一块：头上图标、名字，右边放这一块的主要的数或去别页的键 */
const Block = ({
  icon: Icon,
  name,
  beside,
  className = "",
  children,
}: {
  icon: LucideIcon
  name: string
  beside?: ReactNode
  className?: string
  children: ReactNode
}) => (
  <section className={`flex min-w-0 flex-col rounded-xl border bg-card ${className}`}>
    <header className="flex h-10 shrink-0 items-center gap-2 border-b px-4 text-foreground [&>svg]:size-4 [&>svg]:text-muted-foreground">
      <Icon />
      <h2>{name}</h2>
      <div className="ml-auto flex items-center gap-2">{beside}</div>
    </header>
    {children}
  </section>
)

/** 块里的一行，高 32；能点的整行是一个键 */
const ROW = "flex h-8 w-full items-center gap-2 rounded-md px-2 text-left"

type Part = { id: string; name: string; tone: Tone; count: number; ask: Omit<Ask, "n"> }
/** 每个号只算一次：禁用了的都算已禁用，其余照状态分 */
function partsOf(accounts: Account[]): Part[] {
  const known = new Set(STATUSES)
  const others = [...new Set(accounts.map((a) => a.status))].filter((id) => !known.has(id))
  return [
    ...[...STATUSES, ...others].map((id) => ({
      id,
      ...statusOf(id),
      count: accounts.filter((a) => a.enabled && a.status === id).length,
      ask: { status: id },
    })),
    {
      id: "disabled",
      name: "已禁用",
      tone: "neutral" as const,
      count: accounts.filter((a) => !a.enabled).length,
      ask: { range: "disabled" as const },
    },
  ]
}

function Accounts({ pool, load }: { pool: PoolState | null; load: Load }) {
  const parts = partsOf(pool?.accounts ?? [])
  const total = pool?.accounts.length ?? 0
  return (
    <Block
      icon={UsersIcon}
      name="可用账号"
      beside={
        pool ? (
          <Figure>
            {count(pool.accounts.filter(isUsable).length)}
            <span className="text-muted-foreground"> / {count(total)}</span>
          </Figure>
        ) : (
          <None is={load === "loading" ? "loading" : "none"} />
        )
      }
    >
      <div className="flex flex-col p-2">
        <div className="flex h-8 items-center px-2">
          <div
            role="img"
            aria-label={parts.map((part) => `${part.name} ${part.count}`).join("，")}
            className="flex h-2 w-full gap-0.5 overflow-hidden rounded-sm bg-fill"
          >
            {parts.map(
              (part) =>
                part.count > 0 && (
                  <i
                    key={part.id}
                    data-tone={part.tone}
                    className="min-w-1 rounded-xs bg-(--tone-dot)"
                    style={{ flexGrow: part.count, flexBasis: 0 } as CSSProperties}
                  />
                )
            )}
          </div>
        </div>
        {parts.map((part) => (
          <button
            key={part.id}
            type="button"
            className={`${ROW} hover:bg-accent`}
            data-action-id={`overview.status-${part.id.replaceAll("_", "-")}`}
            onClick={() => goAccounts(part.ask)}
          >
            <span className="grid size-4 place-content-center">
              <Dot tone={part.tone} />
            </span>
            {part.name}
            <span className="ml-auto text-foreground tabular-nums">
              {pool ? count(part.count) : <None is={load === "loading" ? "loading" : "none"} />}
            </span>
          </button>
        ))}
      </div>
    </Block>
  )
}

function Current({ pool, load, now }: { pool: PoolState | null; load: Load; now: number }) {
  return (
    <Block icon={RouteIcon} name="当前路由">
      <div className="flex flex-col p-2">
        {GROUPS.map((group) => {
          const email = pool?.current[group.id]
          const account = pool?.accounts.find((a) => a.email === email)
          return (
            <div key={group.id} className="flex flex-col not-first:mt-2 not-first:border-t not-first:pt-2">
              <button
                type="button"
                disabled={!account}
                className={`${ROW} enabled:hover:bg-accent`}
                data-action-id={`overview.current-${group.id}`}
                onClick={() => goAccounts({ email })}
              >
                <Tag tone={group.tone}>{group.name}</Tag>
                <span data-user-content className="ml-auto flex min-w-0 items-center gap-2 text-foreground">
                  {account ? (
                    <>
                      <Face seed={account.email} />
                      <Clip full={account.note ? `${account.note} · ${account.email}` : undefined}>
                        {labelOf(account)}
                      </Clip>
                    </>
                  ) : email ? (
                    <Clip>{email}</Clip>
                  ) : (
                    <None is={!pool && load === "loading" ? "loading" : "none"} />
                  )}
                </span>
              </button>
              {account?.note && (
                <div className={ROW}>
                  <span className="shrink-0 text-muted-foreground">邮箱</span>
                  <span data-user-content className="ml-auto min-w-0">
                    <Clip>{account.email}</Clip>
                  </span>
                </div>
              )}
              {WINDOWS.map((window) => (
                <div key={window.id} className={ROW}>
                  <span className="text-muted-foreground">{window.name}</span>
                  <span className="ml-auto">
                    {!pool && load === "loading" ? (
                      <None is="loading" className="w-26" />
                    ) : (
                      <QuotaLeft
                        full
                        name={`${group.name} ${window.name} 剩余额度`}
                        of={account ? quotaOf(account, group.id, window.id, now) : null}
                        threshold={pool?.threshold ?? 0}
                        now={now}
                      />
                    )}
                  </span>
                </div>
              ))}
            </div>
          )
        })}
      </div>
    </Block>
  )
}

const Fact = ({ icon: Icon, name, children }: { icon: LucideIcon; name: string; children: ReactNode }) => (
  <div className={ROW}>
    <Icon className="size-4 text-muted-foreground" />
    {name}
    <span className="ml-auto flex items-center gap-2 text-foreground tabular-nums">{children}</span>
  </div>
)

function Gateway() {
  const { pool, load, why, updatedAt, machines, sessions, machineLoad } = useStore()
  const now = useNow()
  const waiting = <None is="loading" />
  const missing = machineLoad === "loading" ? waiting : <Failed onRetry={loadMachines} actionId="overview-machines" />
  return (
    <Block icon={ActivityIcon} name="网关">
      <div className="flex flex-col p-2">
        <Fact icon={ActivityIcon} name="服务">
          {load === "error" ? (
            <Failed why={why ?? undefined} onRetry={loadPool} actionId="overview-service" />
          ) : load === "loading" ? (
            waiting
          ) : (
            <Tag tone="success" dot>
              正常
            </Tag>
          )}
        </Fact>
        <Fact icon={RouteIcon} name="活跃会话">
          {sessions ? <Figure>{count(sessions.filter((s) => !s.releasedAt).length)}</Figure> : missing}
        </Fact>
        <Fact icon={ToolboxIcon} name="接入机器">
          {machines ? <Figure>{count(machines.length)}</Figure> : missing}
        </Fact>
        <Fact icon={ToolboxIcon} name="已启用机器">
          {machines ? <Figure>{count(machines.filter((m) => m.enabled).length)}</Figure> : missing}
        </Fact>
        <Fact icon={HourglassIcon} name="换号阈值">
          {pool ? <Figure>{`${Math.round(pool.threshold * 100)}%`}</Figure> : load === "loading" ? waiting : <None />}
        </Fact>
        <Fact icon={ClockIcon} name="更新于">
          {updatedAt === null ? load === "loading" ? waiting : <None /> : <Ago at={updatedAt} now={Math.max(now, updatedAt)} />}
        </Fact>
      </div>
    </Block>
  )
}

const EVENT_ROW = 40
/** 至少几条；旧页面就是 5 条 */
const LEAST = 5

function Events({ pool, load, now }: { pool: PoolState | null; load: Load; now: number }) {
  const box = useRef<HTMLDivElement>(null)
  const [fits, setFits] = useState(LEAST)
  // 剩多高就放几条整行，不出半行、不在块里滚
  useLayoutEffect(() => {
    const el = box.current!
    const settle = () =>
      el.clientHeight && setFits(Math.max(LEAST, Math.floor(el.clientHeight / EVENT_ROW)))
    settle()
    const watch = new ResizeObserver(settle)
    watch.observe(el)
    return () => watch.disconnect()
  }, [])
  const events = pool?.events ?? []
  return (
    <Block
      icon={HistoryIcon}
      name="最近事件"
      className="min-h-62 flex-1 overflow-hidden"
      beside={
        <Button
          variant="ghost"
          size="sm"
          nativeButton={false}
          className="-mr-2"
          data-action-id="overview.events"
          render={<a href={hrefOf("events")} />}
        >
          查看全部
          <ChevronRightIcon />
        </Button>
      }
    >
      <div ref={box} className="relative min-h-50 flex-1">
        <ol className="absolute inset-x-0 top-0">
          {!pool && load === "loading"
            ? Array.from({ length: LEAST }, (_, i) => (
                <li key={i} className="flex h-10 items-center gap-4 px-4">
                  <None is="loading" className="w-12" />
                  <None is="loading" className="w-80" />
                </li>
              ))
            : events.slice(0, fits).map((event) => (
                <li key={event.id} className="flex h-10 items-center gap-4 px-4 not-first:border-t">
                  <span className="w-20 shrink-0">
                    <Tag tone={kindOf(event.kind).tone}>{kindOf(event.kind).name}</Tag>
                  </span>
                  <span data-user-content className="min-w-0 flex-1 text-foreground">
                    <Clip>{event.detail || "—"}</Clip>
                  </span>
                  <span data-user-content className="w-56 min-w-0 shrink-0 max-lg:hidden">
                    {event.email ? <Clip>{event.email}</Clip> : <None />}
                  </span>
                  <span className="w-8 shrink-0">
                    <Ago at={Date.parse(event.time)} now={now} />
                  </span>
                </li>
              ))}
        </ol>
        {pool && !events.length && (
          <p className="grid h-full place-items-center text-muted-foreground">没有事件</p>
        )}
        {!pool && load === "error" && (
          <div className="grid h-full place-items-center">
            <Failed say onRetry={loadPool} actionId="overview-events" />
          </div>
        )}
      </div>
    </Block>
  )
}

export const OverviewPage = memo(function OverviewPage() {
  const { pool, load } = useStore()
  const now = useNow()
  const [asking, setAsking] = useState(false)

  async function refreshAll() {
    setAsking(true)
    try {
      await api("POST", "/api/refresh-all")
      toast.success("已开始刷新全部额度")
    } catch (error) {
      toast.error(`刷新失败：${whyOf(error)}`)
    }
    setAsking(false)
    reloadPool()
  }

  return (
    <>
      <TopBar icon={HomeIcon} name="总览">
        <Button size="sm" data-action-id="overview.refresh-all" disabled={asking || !pool} onClick={refreshAll}>
          {asking ? <LoadingIcon className="animate-spin" /> : <RefreshIcon />}
          刷新全部额度
        </Button>
      </TopBar>
      <ScrollArea className="min-h-0 flex-1 [&>[data-slot=scroll-area-viewport]>*]:h-full" data-layout-scroll>
        <div className="flex min-h-full flex-col gap-4 p-page">
          <div className="grid shrink-0 gap-4 lg:grid-cols-3">
            <Accounts pool={pool} load={load} />
            <Current pool={pool} load={load} now={now} />
            <Gateway />
          </div>
          <Events pool={pool} load={load} now={now} />
        </div>
      </ScrollArea>
    </>
  )
})
