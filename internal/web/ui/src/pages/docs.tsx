import { memo, type ReactNode } from "react"

import { API_BASE, MODELS } from "@/api"
import { Block, Row } from "@/block"
import { CommandLine } from "@/command"
import { copyAndTell } from "@/components/kit/copy"
import { IconKey } from "@/components/kit/icon-key"
import { CopyIcon, FileIcon } from "@/components/kit/icons"
import { TopBar } from "@/components/kit/topbar"
import { ScrollArea, ScrollBar } from "@/components/ui/scroll-area"

const MODEL = MODELS.at(-1) ?? "模型名"

const CURL = `curl ${API_BASE}/chat/completions \\
  -H "Authorization: Bearer $AGY_KEY" \\
  -H "Content-Type: application/json" \\
  -d '{
    "model": "${MODEL}",
    "messages": [{"role": "user", "content": "你好"}]
  }'`

const PYTHON = `import os
from openai import OpenAI

client = OpenAI(
    base_url="${API_BASE}",
    api_key=os.environ["AGY_KEY"],
)

stream = client.chat.completions.create(
    model="${MODEL}",
    messages=[{"role": "user", "content": "你好"}],
    stream=True,
)
for chunk in stream:
    if chunk.choices:
        print(chunk.choices[0].delta.content or "", end="")`

/** 请求里能写的字段，和 internal/openapi 的 parseChatRequest 一致，有测试对着查 */
const FIELDS: [name: string, what: string][] = [
  ["model", "必填，从上面的模型里选"],
  ["messages", "必填，role 用 system、user、assistant，content 只能是文字"],
  ["stream", "true 时一段一段返回，最后一行是 data: [DONE]"],
  ["temperature", "随机程度"],
  ["top_p", "随机程度的另一种控制"],
  ["max_tokens", "最多输出多少 tokens"],
  ["max_completion_tokens", "同上，两个都写时用 max_tokens"],
  ["stop", "遇到这些字就停，一个或几个"],
  ["user", "可以带，不起作用"],
  ["n", "只能是 1"],
]

const ERRORS: [code: string, what: string][] = [
  ["400", "字段写错，或带了不支持的字段，message 里写着是哪个"],
  ["401", "没带 Key、Key 不对，或 Key 已停用"],
  ["413", "请求超过 4MB"],
  ["429", "账号池的额度暂时用完，过一会儿再试"],
  ["502", "谷歌返回的内容读不出来，可以重试"],
  ["503", "没有可用的账号"],
]

const Code = ({ children, actionId }: { children: string; actionId: string }) => (
  <div className="relative rounded-md bg-fill">
    <ScrollArea>
      <pre data-user-content className="w-max p-3 pr-10 font-mono text-xs leading-5 text-foreground">
        {children}
      </pre>
      <ScrollBar orientation="horizontal" />
    </ScrollArea>
    <div className="absolute top-2 right-2">
      <IconKey
        icon={CopyIcon}
        name="复制"
        data-action-id={`${actionId}-copy`}
        onClick={() => copyAndTell(children)}
      />
    </div>
  </div>
)

const List = ({ of, width }: { of: [string, ReactNode][]; width: string }) => (
  <dl className="flex flex-col gap-2">
    {of.map(([name, what]) => (
      <div key={name} className="flex gap-4">
        <dt className={`${width} shrink-0 font-mono text-xs leading-5 text-foreground`}>{name}</dt>
        <dd className="min-w-0 flex-1 text-muted-foreground">{what}</dd>
      </div>
    ))}
  </dl>
)

export const DocsPage = memo(function DocsPage() {
  return (
    <>
      <TopBar icon={FileIcon} name="接口文档" />
      <ScrollArea className="min-h-0 flex-1" data-layout-scroll>
        <div className="grid items-start gap-4 p-page lg:grid-cols-2">
          <div className="flex min-w-0 flex-col gap-4">
            <Block name="接入">
              <Row name="接口地址">
                <CommandLine actionId="docs.base">{API_BASE}</CommandLine>
              </Row>
              <Row name="对话">
                <CommandLine actionId="docs.chat">{`POST ${API_BASE}/chat/completions`}</CommandLine>
              </Row>
              <Row name="模型列表">
                <CommandLine actionId="docs.models">{`GET ${API_BASE}/models`}</CommandLine>
              </Row>
              <Row name="带上 Key">
                <CommandLine actionId="docs.auth">{"Authorization: Bearer <Key>"}</CommandLine>
              </Row>
              <p className="text-muted-foreground">
                格式和 OpenAI 的 Chat Completions 一样，现成的 OpenAI 客户端换掉地址和 Key
                就能用。服务器只放行登记过的 IP，别的机器连不上时先加放行。
              </p>
            </Block>
            <Block name="模型">
              <div className="grid gap-2 sm:grid-cols-2">
                {MODELS.map((name) => (
                  <CommandLine key={name} actionId={`docs.model-${name}`}>
                    {name}
                  </CommandLine>
                ))}
              </div>
            </Block>
            <Block name="请求字段">
              <List of={FIELDS} width="w-44" />
              <p className="text-muted-foreground">
                图片、音频、tools、response_format 等其他字段都不支持，带了会返回 400。
              </p>
            </Block>
          </div>
          <div className="flex min-w-0 flex-col gap-4">
            <Block name="命令行示例">
              <Code actionId="docs.curl">{CURL}</Code>
            </Block>
            <Block name="Python 示例（流式）">
              <Code actionId="docs.python">{PYTHON}</Code>
            </Block>
            <Block name="错误码">
              <List of={ERRORS} width="w-10" />
            </Block>
          </div>
        </div>
      </ScrollArea>
    </>
  )
})
