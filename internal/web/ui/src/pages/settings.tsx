import { memo, useState, type FormEvent } from "react"

import { PROXY, api } from "@/api"
import { Block, Row } from "@/block"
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

function Threshold() {
  const { pool, load } = useStore()
  const saves = useSaves()
  /** 正在改的字；没在改是 null，照服务器的写，轮询回来的新值不会盖掉正在打的字 */
  const [draft, setDraft] = useState<string | null>(null)
  const [wrong, setWrong] = useState(false)
  if (!pool)
    return (
      <span>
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
    <form noValidate className="flex items-center gap-2" onSubmit={save}>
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
      <TopBar icon={SettingsIcon} name="设置" />
      <ScrollArea className="min-h-0 flex-1" data-layout-scroll>
        <div className="grid gap-4 p-page lg:grid-cols-2">
          <Block name="网关">
            <Row name="换号阈值" htmlFor="threshold">
              <Threshold />
            </Row>
            <Row name="网关地址">
              <CommandLine actionId="settings.server">{location.origin}</CommandLine>
            </Row>
            <Row name="安装客户端">
              <CommandLine actionId="settings.install">{INSTALL}</CommandLine>
            </Row>
            <Row name="启动">
              <CommandLine actionId="settings.remote-agy">agy</CommandLine>
            </Row>
          </Block>
          <Block name="本机接入">
            <Row name="代理地址">
              <CommandLine actionId="settings.proxy">{PROXY}</CommandLine>
            </Row>
            <Row name="CA 证书">
              <Button
                variant="outline"
                nativeButton={false}
                data-action-id="settings.ca"
                render={<a href="/ca.pem" download />}
              >
                <DownloadIcon />
                下载
              </Button>
            </Row>
            <Row name="信任证书">
              <CommandLine actionId="settings.trust">agy-rotate ca trust</CommandLine>
            </Row>
            <Row name="启动">
              <CommandLine actionId="settings.agy">agy</CommandLine>
            </Row>
            <Row name="启动 ACP">
              <CommandLine actionId="settings.acp">
                {`agy acp --cloud_code_endpoint ${PROXY}`}
              </CommandLine>
            </Row>
          </Block>
        </div>
      </ScrollArea>
    </>
  )
})
