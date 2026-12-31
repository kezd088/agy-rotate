import type { ReactNode } from "react"

export const Block = ({ name, children }: { name: string; children: ReactNode }) => (
  <section className="min-w-0 rounded-xl border bg-card">
    <h2 className="flex h-10 items-center border-b px-4 text-foreground">{name}</h2>
    <div className="flex flex-col gap-4 p-4">{children}</div>
  </section>
)
/** 一项：左边名字，右边值，都是一行高 */
export const Row = ({ name, htmlFor, children }: { name: string; htmlFor?: string; children: ReactNode }) => (
  <div className="flex h-8 items-center gap-4">
    <label htmlFor={htmlFor} className="w-20 shrink-0 text-muted-foreground">
      {name}
    </label>
    <div className="flex min-w-0 flex-1 items-center">{children}</div>
  </div>
)
