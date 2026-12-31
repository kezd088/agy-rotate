import { memo, useState, type FormEvent, type ReactNode } from "react"

import { PROXY, api } from "@/api"
import { CommandLine } from "@/command"
import { DownloadIcon, SettingsIcon } from "@/components/kit/icons"
import { SaveMark, useSaves } from "@/components/kit/save-mark"
import { TopBar } from "@/components/kit/topbar"
import { None } from "@/components/kit/values"
import { Button } from "@/components/ui/button"
import { InputGroup, InputGroupAddon, InputGroupInput } from "@/components/ui/input-group"
import { ScrollArea } from "@/components/ui/scroll-area"
import { INSTALL } from "@/pages/machines"
import { reloadPool, useStore } from "@/store"

const MOST = 90

const Block = ({ name, children }: { name: string; children: ReactNode }) => (
  <section className="rounded-xl border bg-card">
    <h2 className="flex h-10 items-center border-b px-4 text-foreground">{name}</h2>
    <div className="flex flex-col gap-4 p-4">{children}</div>
  </section>
)
/** 一项设置：左边名字，右边值 */
const Row = ({ name, htmlFor, children }: { name: string; htmlFor?: string; children: ReactNode }) => (
  <div className="flex items-start gap-4 max-sm:flex-col max-sm:gap-2">
    <label htmlFor={htmlFor} className="flex min-h-8 w-24 shrink-0 items-center text-muted-foreground">
      {name}
    </label>
    <div className="flex w-full min-w-0 flex-1 flex-col gap-2">{children}</div>
  </div>
)

function Threshold() {
  const { pool, load } = useStore()
  const saves = useSaves()
  /** 正在改的字；没在改是 null，照服务器的写，轮询回来的新值不会盖掉正在打的字 */
  const [draft, setDraft] = useState<string | null>(null)
  const [wrong, setWrong] = useState(false)
  if (!pool)
    return (
      <span className="flex h-8 items-center">
        <None is={load === "loading" ? "loading" : "none"} />
      </span>
    )
  const kept = String(Math.round(pool.threshold * 100))
  const text = draft ?? kept

  function save(e: FormEvent) {
    e.preventDefault()
    const value = Number(text)
    if (!text.trim() || !Number.isInteger(value) || value < 0 || value > MOST) {
      setWrong(true)
      return
    }
    saves.change("threshold", {
      apply: () => setDraft(String(value)),
      revert: () => setDraft(null),
      save: async () => {
        await api("POST", "/api/settings", { threshold: value / 100 })
        await reloadPool()
        setDraft(null)
      },
    })
  }

  return (
    <form noValidate className="flex min-h-8 items-center gap-2" onSubmit={save}>
      <InputGroup data-slot="input-group" className="w-24">
        <InputGroupInput
          id="threshold"
          inputMode="numeric"
          autoComplete="off"
          data-action-id="settings.threshold"
          aria-invalid={wrong}
          className="tabular-nums"
          value={text}
          onChange={(e) => {
            setDraft(e.target.value)
            setWrong(false)
          }}
        />
        <InputGroupAddon align="inline-end">%</InputGroupAddon>
      </InputGroup>
      <Button type="submit" variant="outline" data-action-id="settings.save" disabled={text === kept}>
        保存
      </Button>
      {wrong ? (
        <span role="alert" className="text-destructive">
          0 到 {MOST} 的整数
        </span>
      ) : (
        <SaveMark state={saves.of("threshold")} actionId="settings" />
      )}
    </form>
  )
}

export const SettingsPage = memo(function SettingsPage() {
  return (
    <>
      <TopBar icon={SettingsIcon} name="设置与文档" />
      <ScrollArea className="min-h-0 flex-1" data-layout-scroll>
        <div className="mx-auto flex max-w-3xl flex-col gap-4 p-page">
          <Block name="账号池">
            <Row name="换号阈值" htmlFor="threshold">
              <Threshold />
            </Row>
          </Block>
          <Block name="本机接入">
            <Row name="代理地址">
              <CommandLine actionId="settings.proxy">{PROXY}</CommandLine>
            </Row>
            <Row name="CA 证书">
              <div className="flex">
                <Button
                  variant="outline"
                  nativeButton={false}
                  data-action-id="settings.ca"
                  render={<a href="/ca.pem" download />}
                >
                  <DownloadIcon />
                  下载
                </Button>
              </div>
            </Row>
            <Row name="命令">
              <CommandLine actionId="settings.trust">agy-rotate ca trust</CommandLine>
              <CommandLine actionId="settings.agy">agy</CommandLine>
              <CommandLine actionId="settings.acp">
                {`agy acp --cloud_code_endpoint ${PROXY}`}
              </CommandLine>
            </Row>
          </Block>
          <Block name="远程接入">
            <Row name="网关地址">
              <CommandLine actionId="settings.server">{location.origin}</CommandLine>
            </Row>
            <Row name="命令">
              <CommandLine actionId="settings.install">{INSTALL}</CommandLine>
              <CommandLine actionId="settings.remote-agy">agy</CommandLine>
            </Row>
          </Block>
        </div>
      </ScrollArea>
    </>
  )
})
