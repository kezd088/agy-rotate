import { StrictMode, useDeferredValue, useEffect } from "react"
import { CSPProvider } from "@base-ui/react/csp-provider"
import { createRoot } from "react-dom/client"

import "./app.css"
import "./fonts"
import { AccountsPage } from "@/accounts/page"
import { Toaster } from "@/components/kit/toaster"
import { TooltipProvider } from "@/components/ui/tooltip"
import { DocsPage } from "@/pages/docs"
import { EventsPage } from "@/pages/events"
import { KeysPage } from "@/pages/keys"
import { MachinesPage } from "@/pages/machines"
import { OverviewPage } from "@/pages/overview"
import { RequestsPage } from "@/pages/requests"
import { SettingsPage } from "@/pages/settings"
import { PAGE_NAME, hrefOf, usePage, type Page } from "@/route"
import { Shell } from "@/shell"
import { Stage } from "@/stage"
import { usePolling } from "@/store"
import { useTheme } from "@/theme"

/** 最重的一页，先在后台建好 */
const WARM: Page[] = ["accounts"]

const VIEWS = {
  overview: OverviewPage,
  accounts: AccountsPage,
  machines: MachinesPage,
  keys: KeysPage,
  requests: RequestsPage,
  docs: DocsPage,
  events: EventsPage,
  settings: SettingsPage,
} satisfies Record<Page, unknown>
const PAGES = Object.keys(VIEWS) as Page[]

function App() {
  usePolling()
  const page = usePage()
  // 点了侧栏先换当前项，新页画好了再淡过去
  const shown = useDeferredValue(page)
  useEffect(() => {
    document.title = `${PAGE_NAME[page]} · agy-rotate`
    // 地址栏总写着现在是哪一页
    if (location.hash !== hrefOf(page)) history.replaceState(null, "", hrefOf(page))
  }, [page])
  return (
    <Shell page={page}>
      <Stage page={shown} pages={PAGES} warm={WARM}>
        {(name) => {
          const View = VIEWS[name]
          return <View />
        }}
      </Stage>
    </Shell>
  )
}

const Themed = () => <Toaster theme={useTheme()} />

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    {/* CSP 不许 <style>：Base UI 自己插的关掉，那几条写在 app.css 里 */}
    <CSPProvider disableStyleElements>
      <TooltipProvider>
        <App />
        <Themed />
      </TooltipProvider>
    </CSPProvider>
  </StrictMode>
)
