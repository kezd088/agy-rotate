import type { Account } from "@/api"
import { ExternalIcon } from "@/components/kit/icons"
import { IconKey } from "@/components/kit/icon-key"
import { HELD, Tag } from "@/components/kit/values"
import { groupName, groupTone, openTab, safeUrl, statusOf } from "@/pool"

/** 状态签；禁用了、本来又有问题的，两枚都写 */
export function StatusTag({ a }: { a: Account }) {
  const status = statusOf(a.status)
  if (a.enabled)
    return (
      <Tag tone={status.tone} dot>
        {status.name}
      </Tag>
    )
  if (a.status === "active")
    return (
      <Tag tone="neutral" dot>
        已禁用
      </Tag>
    )
  return <Tag of={[{ name: "已禁用", tone: "neutral" }, status]} />
}

/** 关掉路由的号：不接新请求，仍检查刷新额度 */
export const RoutingTag = ({ a }: { a: Account }) =>
  a.routing_off ? <Tag tone="neutral">不参与路由</Tag> : null

/** 这个号要去哪验证；不用验证的是 null */
export const verifyUrl = (a: Account) =>
  a.status === "validation_required" ? safeUrl(a.validationUrl) : null

export function VerifyKey({ a }: { a: Account }) {
  const url = verifyUrl(a)
  return (
    url && (
      <span {...HELD}>
        <IconKey
          icon={ExternalIcon}
          name="去验证"
          size="icon-xs"
          data-action-id="account.verify"
          onClick={() => openTab(url)}
        />
      </span>
    )
  )
}

/** 表里的名字后面放不下两枚：两组都是它写「当前」，只有一组写那一组 */
export const CurrentTag = ({ a }: { a: Account }) =>
  a.currentFor?.length ? (
    <span className="shrink-0">
      <Tag tone={a.currentFor.length > 1 ? "cyan" : groupTone(a.currentFor[0])}>
        {a.currentFor.length > 1 ? "当前" : groupName(a.currentFor[0])}
      </Tag>
    </span>
  ) : null

/** 正在当哪几组的当前号 */
export const CurrentTags = ({ a }: { a: Account }) =>
  a.currentFor?.length ? (
    <Tag
      of={a.currentFor.map((id) => ({ name: groupName(id), tone: groupTone(id) }))}
    />
  ) : null
