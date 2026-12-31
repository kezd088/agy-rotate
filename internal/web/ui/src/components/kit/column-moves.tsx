/** 列的收放（design/动效.md「列的收放」）：表窄了少几列、宽了又回来时，留下的滑过去，要走的原地淡出，回来的跟着滑、晚一拍淡入。
    用法：换列之前叫一次 holdColumns 记下当时的样子，换完列、画出来之前叫它还回来的那个函数。只碰 DOM，不挑框架 */

type Time = { duration: number; delay?: number; easing: string }

type Setup = {
  /** 看得见的行，第一个是表头那一行。几行共用一套列，只量表头 */
  rows: () => HTMLElement[]
  /** 这一格是哪一列；不归列管的（勾选、垫边的）给空 */
  keyOf: (cell: HTMLElement) => string | undefined
  /** 右对齐的列照右边挪，别的照左边 */
  fromRight: (head: HTMLElement) => boolean
  /** 宽会跟着变、字会被截的列：变窄时字由右边那一列盖过去，不当场截短。轨道的宽不看内容的才能用 */
  wipes?: (key: string) => boolean
  move: Time
  enter: Time
  leave: Time
}

type Seen = {
  left: number
  right: number
  width: number
  opacity: number
  /** 正在走的那一份 */
  ghost: boolean
  /** 左边已经裁掉多少 */
  hidden: number
}

const live = new WeakMap<HTMLElement, Animation[]>()

/** 正被反着挪的那一层：外框往右 n、它往左 n，字不动，左边就裁掉 n */
const inners = new WeakSet<Element>()

/** 一行里看得见的格子，按先后 */
function cellsOf(row: HTMLElement, keyOf: Setup["keyOf"]) {
  const cells = new Map<string, HTMLElement>()
  for (const cell of row.children as HTMLCollectionOf<HTMLElement>) {
    const key = cell.dataset.leaving ?? keyOf(cell)
    if (key && cell.offsetWidth) cells.set(key, cell)
  }
  return cells
}

/** 替一格出场的那一份：外框是一层空的行（「行 > 格子」的样式才挂得上），里面是这一格 */
function standIn(row: HTMLElement, cell: HTMLElement, key: string) {
  const source = "leaving" in cell.dataset ? (cell.firstElementChild as HTMLElement) : cell
  const inner = source.cloneNode(true) as HTMLElement
  for (const el of [inner, ...inner.querySelectorAll<HTMLElement>("*")])
    for (const name of ["id", "data-action-id", "data-tip"])
      el.removeAttribute(name)
  inner.style.cssText +=
    ";position:static;width:100%;height:100%;min-width:0;margin:0;grid-area:1/1"
  inner.dataset.leaving = key
  const frame = row.cloneNode(false) as HTMLElement
  for (const { name } of [...frame.attributes]) if (name !== "class") frame.removeAttribute(name)
  frame.dataset.leaving = key
  frame.inert = true
  frame.setAttribute("aria-hidden", "true")
  frame.append(inner)
  return { frame, inner }
}

/** 里面的东西能自己挪：裸的字、行内的元素挪不动 */
const movable = (cell: HTMLElement) =>
  /flex|grid/.test(getComputedStyle(cell).display) &&
  ![...cell.childNodes].some((node) => node.nodeType === Node.TEXT_NODE)

export function holdColumns(table: HTMLElement, setup: Setup) {
  const { rows, keyOf, fromRight, wipes, move, enter, leave } = setup
  const old = rows().map((row) => ({ row, cells: cellsOf(row, keyOf) }))
  const before = new Map<string, Seen>()
  old[0]?.cells.forEach((cell, key) => {
    const frame = cell.getBoundingClientRect()
    const inner = cell.firstElementChild
    const offset =
      inner && inners.has(inner)
        ? new DOMMatrixReadOnly(getComputedStyle(inner).transform).m41
        : 0
    const left = frame.left + offset
    before.set(key, {
      left,
      right: Math.min(left + frame.width, frame.right),
      width: frame.width,
      opacity: Number(getComputedStyle(cell).opacity),
      ghost: "leaving" in cell.dataset && !("stays" in cell.dataset),
      hidden: Math.max(0, -offset),
    })
  })

  return () => {
    live.get(table)?.forEach((a) => a.cancel())
    // 只拿走外框，里面那一格留着：接着又退一列时还要照它再做一份
    table
      .querySelectorAll("[data-leaving]:not([data-leaving] > *)")
      .forEach((el) => el.remove())
    const moves: Animation[] = []
    live.set(table, moves)
    const all = rows()
    const head = all[0]
    if (!head || !before.size) return
    const still = matchMedia("(prefers-reduced-motion: reduce)").matches

    const heads = cellsOf(head, keyOf)
    const now = new Map(
      [...heads].map(([key, cell]) => {
        const { left, right } = cell.getBoundingClientRect()
        return [key, { left, right, width: right - left }]
      })
    )
    const stays = (key?: string) =>
      !!key && now.has(key) && before.get(key)?.ghost === false
    const shifts = new Map<string, number>()
    for (const [key, cell] of heads) {
      if (!stays(key)) continue
      const side = fromRight(cell) ? "right" : "left"
      shifts.set(key, before.get(key)![side] - now.get(key)![side])
    }

    /** 走的、回来的跟右边第一个留下的列挪同一段，两列之间隔多远一直不变，不会叠字 */
    const around = (order: string[], key: string) => {
      const at = order.indexOf(key)
      return {
        shift: shifts.get(order.slice(at + 1).find(stays) ?? "") ?? 0,
        prev: order.slice(0, at).reverse().find(stays),
      }
    }
    const was = [...before.keys()]
    const is = [...now.keys()]
    const going = was.filter((key) => !now.has(key) && before.get(key)!.opacity > 0.01)
    const coming = is.filter((key) => !stays(key))

    /** 留下的列右沿此刻露到哪、最后到哪 */
    const edges = new Map<string, { from: number; to: number; box?: number }>()
    const edged = [
      ...going.map((key) => around(was, key).prev),
      ...coming.map((key) => around(is, key).prev),
      // 留下的列变宽了，右边那一列还没让开：先只露到它原来的右沿
      ...is.filter(stays),
    ]
    for (const key of edged) {
      if (!key || edges.has(key)) continue
      const seen = before.get(key)!
      const box = now.get(key)!
      const reach = box.right + shifts.get(key)!
      const wide = seen.right - seen.left
      const covers = wipes?.(key) && !fromRight(heads.get(key)!) && seen.right > reach + 1
      edges.set(key, {
        from: covers ? seen.right : Math.min(seen.right, reach),
        to: box.right,
        box: covers ? wide : undefined,
      })
    }

    const run = (
      el: HTMLElement,
      frames: PropertyIndexedKeyframes,
      { duration, delay = 0, easing }: Time,
      fill: FillMode = "backwards"
    ) => {
      const a = el.animate(frames, { duration, delay, easing, fill })
      moves.push(a)
      return a
    }
    const glide = (el: HTMLElement, from: number, to = 0, fill?: FillMode) => {
      if (Math.abs(from) > 0.5 || Math.abs(to) > 0.5)
        run(el, { transform: [`translateX(${from}px)`, `translateX(${to}px)`] }, move, fill)
    }
    /** 裁切只用位移做：外框多挪 n、里面反着挪 n。不用 clip-path，它晚一两帧才画出来，位移先到，字就压住了。正数裁左边，负数裁右边 */
    const part = (
      frame: HTMLElement,
      inside: Iterable<HTMLElement>,
      shift: number,
      from: number,
      to: number,
      fill?: FillMode
    ) => {
      glide(frame, shift + from, to, fill)
      for (const el of inside) {
        inners.add(el)
        glide(el, -from, -to, fill)
      }
    }
    /** 左边压到留下的那一列多少；连着退两列时，先走的那列已经裁掉的不再露回来 */
    const cutLeft = (left: number, shift: number, prev?: string, hidden = 0) => {
      const edge = edges.get(prev ?? "")
      return {
        from: Math.max(hidden, edge ? edge.from - left - shift : 0),
        to: Math.max(hidden, edge ? edge.to - left : 0),
      }
    }

    const whole = head.getBoundingClientRect()
    const play = (
      row: HTMLElement,
      cell: HTMLElement,
      key: string,
      left: number,
      width: number,
      shift: number,
      from: number,
      to: number
    ) => {
      const { frame, inner } = standIn(row, cell, key)
      // 按占整行的比例定位：拖着窗口时各列按比例伸缩，它跟着一起，不压到旁边
      const ratio = (n: number) => `${(n / whole.width) * 100}%`
      frame.style.cssText = `position:absolute;inset:0 auto 0 ${ratio(left - whole.left)};width:${ratio(width)};min-width:0;height:auto;margin:0;padding:0;border:0;background:none;box-shadow:none;display:grid;grid-template:100%/100%;grid-area:auto;overflow:hidden`
      part(frame, [inner], shift, from, to, "both")
      return frame
    }
    /** 留在表里的那一格先藏着，由替它的那一份演完再换回来 */
    const cover = (cell: HTMLElement, frame: HTMLElement, opacity: number, fade: Time) => {
      frame.dataset.stays = ""
      cell.after(frame)
      const fades = opacity < 0.99
      if (fades) run(frame, { opacity: [opacity, 1] }, fade, "both")
      const duration = Math.max(
        move.duration + (move.delay ?? 0),
        fades ? fade.duration + (fade.delay ?? 0) : 0
      )
      run(cell, { opacity: [0, 0] }, { duration, easing: "linear" }).onfinish = () => frame.remove()
    }
    const cellsWere = new Map(old.map(({ row, cells }) => [row, cells]))
    // 先把每行都量完再动手：量一行、插一行会逼着整张表一行重排一次
    const cellsNow = all.map((row) => {
      const cells = cellsOf(row, keyOf)
      const free = new Set([...cells].filter(([key, cell]) => edges.has(key) && movable(cell)).map(([key]) => key))
      return [row, cells, free] as const
    })
    for (const [row, cells, free] of cellsNow) {
      cells.forEach((cell, key) => {
        const box = now.get(key)
        if (!box) return
        const opacity = before.get(key)?.opacity ?? 0
        const fade = opacity > 0.01 || still ? { ...enter, delay: 0 } : enter
        const show = () => {
          if (opacity < 0.99) run(cell, { opacity: [opacity, 1] }, fade)
        }
        if (still) return show()
        if (!stays(key)) {
          const { shift, prev } = around(is, key)
          const { from, to } = cutLeft(box.left, shift, prev)
          if (from > 0.5 || to > 0.5)
            return cover(cell, play(row, cell, key, box.left, box.width, shift, from, to), opacity, fade)
          glide(cell, shift)
          return show()
        }
        const shift = shifts.get(key)!
        const edge = edges.get(key)
        const width = edge?.box ?? box.width
        const from = edge ? Math.max(0, box.left + width + shift - edge.from) : 0
        const to = edge ? Math.max(0, box.left + width - edge.to) : 0
        if (from > 0.5 || to > 0.5) {
          if (!free.has(key))
            return cover(cell, play(row, cell, key, box.left, width, shift, -from, -to), opacity, fade)
          run(cell, { overflow: ["clip", "clip"] }, move)
          if (edge?.box) run(cell, { width: [`${width}px`, `${width}px`] }, move)
          part(cell, cell.children as HTMLCollectionOf<HTMLElement>, shift, -from, -to)
        } else glide(cell, shift)
        show()
      })

      // 减少动效时别的列当场到位，走的再留着就叠在一起了：直接拿走
      if (still) continue
      for (const key of going) {
        const cell = cellsWere.get(row)?.get(key)
        if (!cell) continue
        const seen = before.get(key)!
        const { shift, prev } = around(was, key)
        const left = seen.left - shift
        const { from, to } = cutLeft(left, shift, prev, seen.hidden)
        const frame = play(row, cell, key, left, seen.width, shift, from, to)
        const next = was.slice(was.indexOf(key) + 1).find(stays)
        row.insertBefore(frame, (next && cells.get(next)) || null)
        run(frame, { opacity: [seen.opacity, 0] }, leave, "both").onfinish = () => frame.remove()
      }
    }
  }
}

/** 收和放错开多宽：刚收掉的，要再宽出这么多才放回来，停在边上不来回跳 */
const SLACK = 24

/** 宽过了哪一档：steps 里不超过它的最大那个数，一档都没过是 0。last 是现在在哪一档，往上走要多宽出 SLACK */
export const stepOf = (steps: number[], width: number, last = Infinity) =>
  Math.max(
    0,
    ...steps.filter((step) => step + (step > last ? SLACK : 0) <= width)
  )
