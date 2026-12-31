import { copyAndTell } from "@/components/kit/copy"
import { CopyIcon } from "@/components/kit/icons"
import { IconKey } from "@/components/kit/icon-key"
import { Clip } from "@/components/kit/values"

/** 要抄走的一行：命令、地址、Token，右边是复制。放不下时截断，悬停看全，复制的是整条 */
export const CommandLine = ({
  children,
  actionId,
}: {
  children: string
  /** 复制键的编号的前半截 */
  actionId: string
}) => (
  <div className="flex h-8 min-w-0 flex-1 items-center gap-2 rounded-md bg-fill pr-1 pl-2">
    <code data-user-content className="min-w-0 flex-1 font-mono text-xs text-foreground">
      <Clip>{children}</Clip>
    </code>
    <IconKey
      icon={CopyIcon}
      name="复制"
      size="icon-xs"
      data-action-id={`${actionId}-copy`}
      onClick={() => copyAndTell(children)}
    />
  </div>
)
