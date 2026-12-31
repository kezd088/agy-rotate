import { useRef, useState } from "react"

import { API_BASE, api, type KeyUsage, type NewKey } from "@/api"
import { CommandLine } from "@/command"
import { DialogForm } from "@/components/kit/form-dialog"
import { Button } from "@/components/ui/button"
import { DialogClose, DialogFooter } from "@/components/ui/dialog"
import { Field, FieldDescription, FieldError, FieldGroup, FieldLabel } from "@/components/ui/field"
import { Input } from "@/components/ui/input"
import { reloadPool } from "@/store"

const NAME_MAX = 40
const GROUP_MAX = 90

/** 分组：直接写，或点一个已有的 */
const GroupField = ({
  value,
  onChange,
  groups,
  why,
}: {
  value: string
  onChange: (group: string) => void
  groups: string[]
  /** 不给就是可以空着 */
  why?: string | null
}) => (
  <Field data-invalid={!!why} data-user-content>
    <div className="flex h-5 items-center justify-between gap-2">
      <FieldLabel htmlFor="key-group">{why === undefined ? "分组（可选）" : "分组"}</FieldLabel>
      <FieldError>{why}</FieldError>
    </div>
    <Input
      id="key-group"
      autoComplete="off"
      maxLength={GROUP_MAX}
      aria-invalid={!!why}
      value={value}
      onChange={(e) => onChange(e.target.value)}
    />
    {groups.length > 0 && (
      <div className="flex max-h-24 flex-wrap gap-2 overflow-y-auto">
        {groups.map((group) => (
          <Button
            key={group}
            type="button"
            size="xs"
            variant={group === value ? "secondary" : "outline"}
            aria-pressed={group === value}
            data-action-id="key-form.group"
            onClick={() => onChange(group === value ? "" : group)}
          >
            {group}
          </Button>
        ))}
      </div>
    )}
    <FieldDescription>要分上下级就用 / 隔开，如 100xLAB/测试</FieldDescription>
  </Field>
)

/** 新建和编辑是同一张：名称、分组 */
function LabelForm({
  submit,
  was,
  groups,
  onSave,
  onDone,
}: {
  submit: string
  was: { name: string; group: string }
  groups: string[]
  onSave: (label: { name: string; group: string }) => Promise<unknown>
  onDone: () => void
}) {
  const [name, setName] = useState(was.name)
  const [group, setGroup] = useState(was.group)
  const [tried, setTried] = useState(false)
  const shown = tried && !name.trim() ? "没填" : null
  return (
    <DialogForm
      submit={submit}
      dirty={name !== was.name || group !== was.group}
      onSubmit={() => {
        setTried(true)
        if (!name.trim()) return false
        return onSave({ name: name.trim(), group: group.trim() }).then(() => void reloadPool())
      }}
      onDone={onDone}
    >
      <FieldGroup>
        <Field data-invalid={!!shown} data-user-content>
          <div className="flex h-5 items-center justify-between gap-2">
            <FieldLabel htmlFor="key-name">名称</FieldLabel>
            <FieldError>{shown}</FieldError>
          </div>
          <Input
            id="key-name"
            autoComplete="off"
            maxLength={NAME_MAX}
            aria-invalid={!!shown}
            value={name}
            onChange={(e) => setName(e.target.value)}
          />
        </Field>
        <GroupField value={group} onChange={setGroup} groups={groups} />
      </FieldGroup>
    </DialogForm>
  )
}

const MadeKey = ({ made }: { made: NewKey }) => (
  <div className="flex flex-col gap-6">
    <FieldGroup>
      <Field>
        <span className="text-foreground">Key</span>
        <CommandLine actionId="key-new.key">{made.key}</CommandLine>
      </Field>
      <Field>
        <span className="text-foreground">接口地址</span>
        <CommandLine actionId="key-new.base">{API_BASE}</CommandLine>
      </Field>
    </FieldGroup>
    <DialogFooter>
      <DialogClose data-action-id="key-new.done" render={<Button />}>
        完成
      </DialogClose>
    </DialogFooter>
  </div>
)

export function NewKeyFlow({ groups }: { groups: string[] }) {
  const [made, setMade] = useState<NewKey | null>(null)
  const got = useRef<NewKey>(null)
  if (made) return <MadeKey made={made} />
  return (
    <LabelForm
      submit="新建"
      was={{ name: "", group: "" }}
      groups={groups}
      onSave={(label) =>
        api<NewKey>("POST", "/api/keys", label).then((one) => {
          got.current = one
        })
      }
      onDone={() => setMade(got.current)}
    />
  )
}

export const EditKey = ({
  of,
  groups,
  onClose,
}: {
  of: KeyUsage
  groups: string[]
  onClose: () => void
}) => (
  <LabelForm
    submit="保存"
    was={{ name: of.name, group: of.group }}
    groups={groups}
    // 只交改过的那项，别处刚改的另一项不盖掉
    onSave={({ name, group }) =>
      api("POST", `/api/keys/${encodeURIComponent(of.keyId)}/label`, {
        ...(name !== of.name && { name }),
        ...(group !== of.group && { group }),
      })
    }
    onDone={onClose}
  />
)

/** 分组改名或挪到别的分组下面，里面的 Key 和下级分组跟着走 */
export function EditGroup({ from, onClose }: { from: string; onClose: () => void }) {
  const [to, setTo] = useState(from)
  const [tried, setTried] = useState(false)
  return (
    <DialogForm
      submit="保存"
      dirty={to !== from}
      onSubmit={() => {
        setTried(true)
        if (!to.trim()) return false
        return api("POST", "/api/key-groups/rename", { from, to: to.trim() }).then(
          () => void reloadPool()
        )
      }}
      onDone={onClose}
    >
      <FieldGroup>
        <GroupField value={to} onChange={setTo} groups={[]} why={tried && !to.trim() ? "没填" : null} />
      </FieldGroup>
    </DialogForm>
  )
}

/** 几把一起移到一个分组，空着是移出分组 */
export function MoveKeys({
  groups,
  onMove,
  onDone,
}: {
  groups: string[]
  onMove: (group: string) => Promise<unknown>
  onDone: () => void
}) {
  const [group, setGroup] = useState("")
  return (
    <DialogForm
      submit={group.trim() ? "移动" : "移出分组"}
      dirty={!!group}
      onSubmit={() => onMove(group.trim())}
      onDone={onDone}
    >
      <FieldGroup>
        <GroupField value={group} onChange={setGroup} groups={groups} />
      </FieldGroup>
    </DialogForm>
  )
}
