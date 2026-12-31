import { createContext, useContext, useRef, useState } from "react"

import { IconKey } from "@/components/kit/icon-key"
import {
  AlertIcon,
  CheckIcon,
  LoadingIcon,
  RefreshIcon,
} from "@/components/kit/icons"
import { stay, waitFor } from "@/components/kit/stay"

export type SaveState =
  | { is: "saving" }
  | { is: "saved" }
  | { is: "failed"; why: string; retry: () => void }

type Change = {
  /** 当场改掉 */
  apply: () => void
  /** 没存上，退回改之前的样子 */
  revert: () => void
  /** 存整条；没存上就抛 Error，message 是给人看的几个字 */
  save: () => Promise<unknown>
}

/** 先改、后存。key 是改的那一处，比如 `${行的 id}:role`：

    const saves = useSaves()
    saves.change(key, { apply, revert, save })
    <SaveMark state={saves.of(key)} />

    同一处接着改，等上一次存完再存，中间的跳过，以最后一次为准；没存上退到最后存上的那个值 */
export function useSaves() {
  const [states, setStates] = useState<Record<string, SaveState | undefined>>(
    {}
  )
  const lines = useRef(new Map<string, { waiting?: Change }>())

  const show = (key: string, state: SaveState | undefined) =>
    setStates((all) => ({ ...all, [key]: state }))

  function change(key: string, next: Change) {
    next.apply()
    const line = lines.current.get(key)
    if (line)
      line.waiting = { ...next, revert: line.waiting?.revert ?? next.revert }
    else store(key, next)
  }

  async function store(key: string, now: Change) {
    const line: { waiting?: Change } = {}
    lines.current.set(key, line)
    // 上一轮留着的勾、没存上那一句先收掉；接着存的，圈照转不断
    setStates((all) =>
      all[key]?.is === "saving" ? all : { ...all, [key]: undefined }
    )
    let failed: { why: string } | null = null
    try {
      await waitFor(now.save(), () => show(key, { is: "saving" }))
    } catch (e) {
      failed = { why: (e instanceof Error && e.message) || "没存上" }
    }
    lines.current.delete(key)

    if (line.waiting)
      return store(
        key,
        failed ? { ...line.waiting, revert: now.revert } : line.waiting
      )
    if (failed) {
      now.revert()
      show(key, { is: "failed", ...failed, retry: () => change(key, now) })
      return
    }
    const saved: SaveState = { is: "saved" }
    show(key, saved)
    setTimeout(
      () =>
        setStates((all) =>
          all[key] === saved ? { ...all, [key]: undefined } : all
        ),
      stay("save-done")
    )
  }

  return { of: (key: string) => states[key], change }
}

const Saves = createContext<ReturnType<typeof useSaves> | null>(null)

/** 页面最外面包一层，表里的格、抽屉里的行就能只凭 key 读到存没存上 */
export const SavesProvider = Saves.Provider

/** 这一处现在存到哪一步；没在存、也没出事时是 undefined */
export const useSaveAt = (key: string) => useContext(Saves)?.of(key)

/** 状态位：放在改的那一处旁边，平时空着也占一格，出来时不挤别的。
    存得慢才转圈，存好出绿勾停一会儿，没存上出重试和原因。
    bare 是窄的地方用的：只放图标，原因写进重试键的名字里 */
export const SaveMark = ({
  state,
  bare,
  actionId = "save",
}: {
  state: SaveState | undefined
  bare?: boolean
  /** 重试键的编号的第一段 */
  actionId?: string
}) => (
  <span data-slot="save-mark" data-is={state?.is} role="status">
    {state?.is === "saving" && (
      <LoadingIcon className="animate-spin" aria-label="在存" />
    )}
    {state?.is === "saved" && <CheckIcon aria-label="已存" />}
    {state?.is === "failed" && (
      <>
        {!bare && (
          <>
            <AlertIcon aria-hidden />
            <span>{state.why}</span>
          </>
        )}
        <IconKey
          icon={RefreshIcon}
          name={bare ? `${state.why}，重试` : "重试"}
          data-action-id={`${actionId}.retry`}
          // 窄档和图标一样大，站在图标那一格上不挤字
          className={bare ? "size-4 p-0" : undefined}
          onClick={(e) => {
            e.stopPropagation()
            state.retry()
          }}
        />
      </>
    )}
  </span>
)

/** 只凭 key 放一个状态位：表里的格、抽屉里的行用，状态从最近的 SavesProvider 拿 */
export const SaveMarkAt = ({
  at,
  bare,
  actionId,
}: {
  at: string
  bare?: boolean
  actionId?: string
}) => <SaveMark state={useSaveAt(at)} bare={bare} actionId={actionId} />
