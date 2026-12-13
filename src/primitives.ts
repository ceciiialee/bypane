import {
  type ChangeDetails,
  type ChangeSource,
  controllable,
  definePrimitive,
  drawMeter,
  type Key,
  paint,
  type PrimitiveContext,
  type Rect,
  type RootProps,
  type StyleInput,
  text,
  truncate,
  widthOf,
} from "tui"

function isSpace(key: Key): boolean {
  return key.name === "char" && key.text === " "
}

function clamp(v: number, lo: number, hi: number): number {
  return Math.max(lo, Math.min(hi, v))
}

function snapStep(value: number, min: number, max: number, step: number): number {
  const safeStep = step > 0 ? step : 1
  const steps = Math.round((value - min) / safeStep)
  const snapped = min + steps * safeStep
  const clamped = clamp(snapped, min, max)
  return Math.round(clamped * 10000) / 10000
}

const COMPACT_UNITS = new Set(["%", "s", "ms", "us", "µs", "m", "h", "d", "x", "×"])

function formatNum(v: number, unit?: string): string {
  const numStr = Number.isInteger(v) ? String(v) : String(Math.round(v * 100) / 100)
  if (!unit) return numStr
  return COMPACT_UNITS.has(unit) ? `${numStr}${unit}` : `${numStr} ${unit}`
}

export interface SliderProps extends RootProps {
  min: number
  max: number
  step?: number
  unit?: string
  value?: number
  defaultValue?: number
  onValueChange?: (value: number, details: ChangeDetails) => void
}

/**
 * Interactive terminal slider primitive built on `tui`'s `definePrimitive` + `drawMeter`.
 * Supports keyboard (`←/→`, `h/l`, `Shift+←/→`, `Home/End`), mouse click/drag, and `tui/agent`.
 */
export const Slider = definePrimitive({
  name: "slider",
  state: (context: PrimitiveContext<SliderProps>) => ({
    value: controllable(
      context,
      "value",
      (props) => props.value,
      context.props().defaultValue ?? context.props().min,
      (props, value, details) => props.onValueChange?.(value, details),
    ),
  }),
  api: (context, state) => {
    function bounds() {
      const p = context.props()
      const min = Number.isFinite(p.min) ? p.min : 0
      const max = Number.isFinite(p.max) && p.max > min ? p.max : min + 100
      const step = p.step && p.step > 0 ? p.step : 1
      return { min, max, step }
    }
    function value(): number {
      const { min, max, step } = bounds()
      return snapStep(state.value.get(), min, max, step)
    }
    function set(next: number, reason: string, key: Key | null = null): boolean {
      const { min, max, step } = bounds()
      const clamped = snapStep(next, min, max, step)
      return clamped !== value() && state.value.set(clamped, reason, key)
    }
    function nudge(deltaSteps: number, key: Key | null): boolean {
      const { step } = bounds()
      return set(value() + deltaSteps * step, "slider-step", key)
    }
    function onKey(key: Key): boolean {
      if (key.ctrl || key.alt) return false
      const mult = key.shift ? 5 : 1
      if (key.name === "left" || (key.name === "char" && key.text === "h")) {
        nudge(-mult, key)
        return true
      }
      if (key.name === "right" || (key.name === "char" && key.text === "l")) {
        nudge(mult, key)
        return true
      }
      if (key.name === "pageup") {
        nudge(5, key)
        return true
      }
      if (key.name === "pagedown") {
        nudge(-5, key)
        return true
      }
      if (key.name === "home") {
        set(bounds().min, "slider-home", key)
        return true
      }
      if (key.name === "end") {
        set(bounds().max, "slider-end", key)
        return true
      }
      return false
    }
    return { bounds, value, set, nudge, onKey }
  },
  agent: (root) => {
    const { min, max } = root.api.bounds()
    return {
      state: { value: root.api.value(), min, max },
      items: [],
      actions: {
        set: (args) => {
          const parsed = Number(args[0])
          if (!Number.isFinite(parsed)) return `invalid number "${args[0] ?? ""}"`
          root.api.set(parsed, "agent-set", null)
          return ""
        },
      },
    }
  },
  slots: (slot, Root) => {
    const Track = slot("track", {
      focusable: true,
      keys: (key, part) => part.api.onKey(key),
      mouse: (key, part) => {
        const m = key.mouse
        if (!m || m.button !== "left" || (m.action !== "press" && m.action !== "drag")) {
          return false
        }
        const rect = part.rect
        const { min, max } = part.api.bounds()
        const twoRow = rect.rows >= 2
        const label = part.props.label ?? ""
        const valText = formatNum(part.api.value(), part.props.unit)
        const trackX = twoRow
          ? rect.x + 2
          : rect.x + Math.min(Math.max(12, widthOf(label) + 3), Math.floor(rect.columns * 0.45))
        const trackW = twoRow
          ? Math.max(6, rect.columns - 3)
          : Math.max(6, rect.x + rect.columns - trackX - widthOf(valText) - 2)
        if (m.x < trackX - 1 || m.x > trackX + trackW) return false
        const frac = clamp((m.x - trackX) / Math.max(1, trackW - 1), 0, 1)
        part.api.set(min + frac * (max - min), "slider-mouse", key)
        return true
      },
      draw: (part) => {
        const { frame, rect, props, focused } = part
        if (rect.columns < 8 || rect.rows < 1) return
        const { min, max } = part.api.bounds()
        const val = part.api.value()
        const ratio = clamp((val - min) / Math.max(1e-9, max - min), 0, 1)
        const valStr = formatNum(val, props.unit)
        const valW = widthOf(valStr)
        const label = props.label ?? ""
        const prefix = focused ? "▸ " : "  "
        const labelStyle: StyleInput = focused ? frame.theme.primary : frame.theme.heading
        const valStyle: StyleInput = focused ? frame.theme.primary : frame.theme.code

        if (rect.rows >= 2) {
          text(
            frame,
            rect.x,
            rect.y,
            `${prefix}${truncate(label, Math.max(4, rect.columns - valW - 4))}`,
            labelStyle,
            rect,
          )
          text(frame, rect.x + rect.columns - valW, rect.y, valStr, valStyle, rect)

          const barRect: Rect = {
            x: rect.x + 2,
            y: rect.y + 1,
            columns: Math.max(6, rect.columns - 3),
            rows: 1,
          }
          drawMeter(frame, barRect, ratio, {
            style: focused ? frame.theme.primary : frame.theme.success,
            track: frame.theme.muted,
          })
          const thumbX = barRect.x + Math.round(ratio * Math.max(0, barRect.columns - 1))
          text(
            frame,
            thumbX,
            barRect.y,
            focused ? "◆" : "●",
            focused ? { bold: true } : frame.theme.primary,
            barRect,
          )
        } else {
          const labelW = Math.min(Math.max(10, widthOf(label) + 2), Math.floor(rect.columns * 0.42))
          text(
            frame,
            rect.x,
            rect.y,
            `${prefix}${truncate(label, Math.max(3, labelW - 2))}`,
            labelStyle,
            rect,
          )
          const barX = rect.x + labelW + 1
          const barW = Math.max(6, rect.columns - labelW - valW - 3)
          const barRect: Rect = { x: barX, y: rect.y, columns: barW, rows: 1 }
          drawMeter(frame, barRect, ratio, {
            style: focused ? frame.theme.primary : frame.theme.success,
            track: frame.theme.muted,
          })
          const thumbX = barRect.x + Math.round(ratio * Math.max(0, barRect.columns - 1))
          text(
            frame,
            thumbX,
            barRect.y,
            focused ? "◆" : "●",
            focused ? { bold: true } : frame.theme.primary,
            barRect,
          )
          text(frame, rect.x + rect.columns - valW, rect.y, valStr, valStyle, rect)
        }
      },
    })
    return { Root, Track }
  },
})

export interface ToggleProps extends RootProps {
  label: string
  onLabel?: string
  offLabel?: string
  description?: string
  value?: boolean
  defaultValue?: boolean
  onValueChange?: (value: boolean, details: ChangeDetails) => void
}

/**
 * Interactive boolean toggle pill (`[● ON]` / `[○ OFF]`).
 */
export const Toggle = definePrimitive({
  name: "toggle",
  state: (context: PrimitiveContext<ToggleProps>) => ({
    value: controllable(
      context,
      "value",
      (props) => props.value,
      context.props().defaultValue ?? false,
      (props, value, details) => props.onValueChange?.(value, details),
    ),
  }),
  api: (_context, state) => {
    function value(): boolean {
      return Boolean(state.value.get())
    }
    function set(next: boolean, reason: string, key: Key | null = null): boolean {
      return next !== value() && state.value.set(next, reason, key)
    }
    function toggle(key: Key | null = null): boolean {
      return set(!value(), key?.mouse ? "mouse-toggle" : "keyboard-toggle", key)
    }
    return { value, set, toggle }
  },
  agent: (root) => ({
    state: { value: root.api.value() },
    items: [],
    actions: {
      toggle: () => {
        root.api.toggle(null)
        return ""
      },
      set: (args) => {
        const raw = (args[0] ?? "").toLowerCase()
        if (raw !== "true" && raw !== "false") return `expected true/false, got "${args[0] ?? ""}"`
        root.api.set(raw === "true", "agent-set", null)
        return ""
      },
    },
  }),
  slots: (slot, Root) => {
    const Switch = slot("switch", {
      focusable: true,
      keys: (key, part) => {
        if (key.ctrl || key.alt) return false
        if (isSpace(key) || key.name === "enter" || key.name === "left" || key.name === "right") {
          part.api.toggle(key)
          return true
        }
        return false
      },
      mouse: (key, part) => {
        const m = key.mouse
        if (!m || m.action !== "press" || m.button !== "left") return false
        part.api.toggle(key)
        return true
      },
      draw: (part) => {
        const { frame, rect, props, focused } = part
        if (rect.columns < 8 || rect.rows < 1) return
        const on = part.api.value()
        const onLbl = props.onLabel || "ON"
        const offLbl = props.offLabel || "OFF"
        const pill = on ? `[● ${onLbl}]` : `[○ ${offLbl}]`
        const prefix = focused ? "▸ " : "  "
        let x = text(frame, rect.x, rect.y, prefix, focused ? frame.theme.primary : frame.theme.muted, rect)
        const pillStyle: StyleInput = focused
          ? on
            ? { fg: 2, inverse: true, bold: true }
            : frame.theme.highlight
          : on
            ? frame.theme.success
            : frame.theme.muted
        x = text(frame, x, rect.y, pill, pillStyle, rect)
        x = text(frame, x + 2, rect.y, props.label, focused ? frame.theme.primary : frame.theme.heading, rect)
        if (props.description && rect.x + rect.columns - x > 10) {
          text(
            frame,
            x + 2,
            rect.y,
            truncate(props.description, Math.max(4, rect.x + rect.columns - x - 2)),
            frame.theme.muted,
            rect,
          )
        }
      },
    })
    return { Root, Switch }
  },
})

export interface SegmentedOption {
  value: string
  label: string
}

export interface SegmentedProps extends RootProps {
  options: SegmentedOption[]
  value?: string
  defaultValue?: string
  onValueChange?: (value: string, details: ChangeDetails) => void
}

/**
 * Horizontal inline pill selector (`[ us-east ]  eu-west  global`).
 */
export const Segmented = definePrimitive({
  name: "segmented",
  state: (context: PrimitiveContext<SegmentedProps>) => ({
    value: controllable(
      context,
      "value",
      (props) => props.value,
      context.props().defaultValue ?? context.props().options[0]?.value ?? "",
      (props, value, details) => props.onValueChange?.(value, details),
    ),
  }),
  api: (context, state) => {
    function options(): SegmentedOption[] {
      return context.props().options
    }
    function value(): string {
      const cur = state.value.get()
      const opts = options()
      return opts.some((o) => o.value === cur) ? cur : (opts[0]?.value ?? "")
    }
    function select(next: string, key: Key | null = null): boolean {
      const reason = key?.mouse ? "item-press" : key ? "list-navigation" : "imperative"
      return next !== value() && state.value.set(next, reason, key)
    }
    function onKey(key: Key): boolean {
      const opts = options()
      if (!opts.length || key.ctrl || key.alt) return false
      const idx = Math.max(
        0,
        opts.findIndex((o) => o.value === value()),
      )
      if (key.name === "left" || (key.name === "char" && key.text === "h")) {
        select(opts[(idx - 1 + opts.length) % opts.length]!.value, key)
        return true
      }
      if (key.name === "right" || isSpace(key) || (key.name === "char" && key.text === "l")) {
        select(opts[(idx + 1) % opts.length]!.value, key)
        return true
      }
      if (key.name === "home") {
        select(opts[0]!.value, key)
        return true
      }
      if (key.name === "end") {
        select(opts[opts.length - 1]!.value, key)
        return true
      }
      return false
    }
    return { options, value, select, onKey }
  },
  agent: (root) => ({
    state: { value: root.api.value() },
    items: root.api.options(),
    actions: {
      select: (args) => {
        const next = args[0] ?? ""
        if (!root.api.options().some((o) => o.value === next)) return `no option "${next}"`
        root.api.select(next, null)
        return ""
      },
    },
  }),
  slots: (slot, Root) => {
    const Group = slot("group", {
      focusable: true,
      keys: (key, part) => part.api.onKey(key),
      mouse: (key, part) => {
        const m = key.mouse
        if (!m || m.action !== "press" || m.button !== "left") return false
        const rect = part.rect
        const opts = part.api.options()
        const twoRow = Boolean(part.props.label) && rect.rows >= 2
        const y = twoRow ? rect.y + 1 : rect.y
        if (m.y !== y) return false
        let col = twoRow
          ? rect.x + 2
          : rect.x + (part.props.label ? widthOf(part.props.label) + 4 : 2)
        for (const opt of opts) {
          const w = widthOf(` ${opt.label} `)
          if (m.x >= col && m.x < col + w) {
            part.api.select(opt.value, key)
            return true
          }
          col += w + 1
        }
        return false
      },
      draw: (part) => {
        const { frame, rect, props, focused } = part
        if (rect.columns < 8 || rect.rows < 1) return
        const opts = part.api.options()
        const active = part.api.value()
        const prefix = focused ? "▸ " : "  "
        const twoRow = Boolean(props.label) && rect.rows >= 2

        let x = rect.x
        let y = rect.y
        if (props.label) {
          x = text(frame, x, y, `${prefix}${props.label}`, focused ? frame.theme.primary : frame.theme.heading, rect)
          if (twoRow) {
            y = rect.y + 1
            x = rect.x + 2
          } else {
            x += 2
          }
        } else {
          x = text(frame, x, y, prefix, focused ? frame.theme.primary : frame.theme.muted, rect)
        }

        for (const opt of opts) {
          const label = ` ${opt.label} `
          const isSelected = opt.value === active
          const style: StyleInput = isSelected
            ? focused
              ? frame.theme.highlight
              : { bold: true, underline: true }
            : frame.theme.muted
          x = text(frame, x, y, label, style, rect) + 1
          if (x >= rect.x + rect.columns) break
        }
      },
    })
    return { Root, Group }
  },
})

export type TimelineItemStatus = "done" | "active" | "pending" | "warn" | "error"

export interface TimelineItem {
  id: string
  label: string
  status?: TimelineItemStatus
  start?: number
  end?: number
  meta?: string
  detail?: string
}

export interface TimelineProps extends RootProps {
  mode: "steps" | "gantt"
  items: TimelineItem[]
  min?: number
  max?: number
  unit?: string
  value?: string
  defaultValue?: string
  onValueChange?: (id: string, details: ChangeDetails) => void
}

function statusGlyph(status: TimelineItemStatus | undefined): string {
  switch (status) {
    case "done":
      return "✓"
    case "active":
      return "◉"
    case "warn":
      return "▲"
    case "error":
      return "×"
    default:
      return "○"
  }
}

function withInverse(style: StyleInput, inv: boolean): StyleInput {
  return inv ? { ...style, inverse: true } : style
}

function statusStyle(status: TimelineItemStatus | undefined): StyleInput {
  switch (status) {
    case "done":
      return { fg: 2, bold: true }
    case "active":
      return { fg: 6, bold: true }
    case "warn":
      return { fg: 3, bold: true }
    case "error":
      return { fg: 1, bold: true }
    default:
      return { dim: true }
  }
}

/**
 * Interactive timeline primitive supporting both `"steps"` (vertical milestone rail)
 * and `"gantt"` (proportional horizontal span waterfall with ruler).
 */
export const Timeline = definePrimitive({
  name: "timeline",
  state: (context: PrimitiveContext<TimelineProps>) => ({
    value: controllable(
      context,
      "value",
      (props) => props.value,
      context.props().defaultValue ?? context.props().items[0]?.id ?? "",
      (props, value, details) => props.onValueChange?.(value, details),
    ),
  }),
  api: (context, state) => {
    function items(): TimelineItem[] {
      return context.props().items
    }
    function value(): string {
      const cur = state.value.get()
      const list = items()
      return list.some((it) => it.id === cur) ? cur : (list[0]?.id ?? "")
    }
    function select(next: string, key: Key | null = null): boolean {
      const reason = key?.mouse ? "item-press" : key ? "list-navigation" : "imperative"
      return next !== value() && state.value.set(next, reason, key)
    }
    function onKey(key: Key): boolean {
      const list = items()
      if (!list.length || key.ctrl || key.alt) return false
      const idx = Math.max(
        0,
        list.findIndex((it) => it.id === value()),
      )
      if (
        key.name === "up" ||
        key.name === "left" ||
        (key.name === "char" && (key.text === "k" || key.text === "h"))
      ) {
        select(list[Math.max(0, idx - 1)]!.id, key)
        return true
      }
      if (
        key.name === "down" ||
        key.name === "right" ||
        (key.name === "char" && (key.text === "j" || key.text === "l"))
      ) {
        select(list[Math.min(list.length - 1, idx + 1)]!.id, key)
        return true
      }
      if (key.name === "home") {
        select(list[0]!.id, key)
        return true
      }
      if (key.name === "end") {
        select(list[list.length - 1]!.id, key)
        return true
      }
      return false
    }
    return { items, value, select, onKey }
  },
  agent: (root) => ({
    state: { value: root.api.value() },
    items: root.api.items().map((it) => ({ value: it.id, label: it.label })),
    actions: {
      select: (args) => {
        const next = args[0] ?? ""
        if (!root.api.items().some((it) => it.id === next)) return `no timeline item "${next}"`
        root.api.select(next, null)
        return ""
      },
    },
  }),
  slots: (slot, Root) => {
    const Track = slot("track", {
      focusable: true,
      keys: (key, part) => part.api.onKey(key),
      mouse: (key, part) => {
        const m = key.mouse
        if (!m || m.action !== "press" || m.button !== "left") return false
        const list = part.api.items()
        const rowOffset = m.y - part.rect.y
        const spaced = part.props.mode === "steps" && part.rect.rows >= list.length * 2 - 1
        const idx = spaced ? Math.floor(rowOffset / 2) : rowOffset
        if (idx >= 0 && idx < list.length) {
          part.api.select(list[idx]!.id, key)
          return true
        }
        return false
      },
      draw: (part) => {
        const { frame, rect, props, focused } = part
        const list = part.api.items()
        if (rect.columns < 12 || rect.rows < 1 || list.length === 0) return
        const activeId = part.api.value()

        if (props.mode === "gantt") {
          const starts = list.map((it, i) => it.start ?? i)
          const ends = list.map((it, i) => it.end ?? (it.start ?? i) + 1)
          const minV = props.min ?? Math.min(...starts)
          const maxV = props.max ?? Math.max(...ends, minV + 1)
          const span = Math.max(1e-9, maxV - minV)
          const showRuler = rect.rows > list.length
          const maxVisible = showRuler ? list.length : Math.min(list.length, rect.rows)
          const labelW = Math.max(12, Math.min(22, Math.floor(rect.columns * 0.34)))
          const metaW = Math.max(6, Math.min(12, Math.floor(rect.columns * 0.16)))
          const barX = rect.x + labelW + 1
          const barW = Math.max(8, rect.columns - labelW - metaW - 3)

          for (let i = 0; i < maxVisible; i++) {
            const it = list[i]!
            const y = rect.y + i
            const isSel = it.id === activeId
            const inv = isSel && focused
            if (inv) {
              paint(frame, { x: rect.x, y, columns: rect.columns, rows: 1 }, { inverse: true })
            }
            const glyph = statusGlyph(it.status)
            const sStyle = statusStyle(it.status)
            text(frame, rect.x, y, isSel ? "▸" : " ", withInverse(focused ? frame.theme.primary : frame.theme.muted, inv), rect)
            text(frame, rect.x + 1, y, glyph, withInverse(sStyle, inv), rect)
            text(
              frame,
              rect.x + 3,
              y,
              truncate(it.label, Math.max(4, labelW - 3)),
              isSel ? (focused ? { inverse: true, bold: true } : { bold: true }) : frame.theme.heading,
              rect,
            )

            text(frame, barX, y, "┄".repeat(barW), withInverse(frame.theme.muted, inv), rect)

            const s0 = clamp(((it.start ?? i) - minV) / span, 0, 1)
            const s1 = clamp(((it.end ?? (it.start ?? i) + 1) - minV) / span, s0, 1)
            const px0 = Math.floor(s0 * (barW - 1))
            const px1 = Math.max(px0 + 1, Math.ceil(s1 * barW))
            const segLen = Math.max(1, Math.min(barW - px0, px1 - px0))
            const fillChar = isSel ? "█" : it.status === "pending" ? "▒" : "▓"
            text(frame, barX + px0, y, fillChar.repeat(segLen), withInverse(sStyle, inv), rect)

            const durVal = (it.end ?? (it.start ?? i) + 1) - (it.start ?? i)
            const metaText = it.meta ?? formatNum(durVal, props.unit)
            const mw = widthOf(metaText)
            text(
              frame,
              rect.x + rect.columns - Math.min(mw, metaW),
              y,
              truncate(metaText, metaW),
              withInverse(isSel ? frame.theme.code : frame.theme.muted, inv),
              rect,
            )
          }

          if (showRuler && rect.y + list.length < rect.y + rect.rows) {
            const ry = rect.y + list.length
            const unit = props.unit ?? ""
            const leftLbl = formatNum(minV, unit)
            const midLbl = formatNum(minV + span / 2, unit)
            const rightLbl = formatNum(maxV, unit)
            text(frame, barX, ry, "─".repeat(barW), frame.theme.border, rect)
            text(frame, barX, ry, leftLbl, frame.theme.muted, rect)
            const midX = barX + Math.max(widthOf(leftLbl) + 1, Math.floor((barW - widthOf(midLbl)) / 2))
            if (midX + widthOf(midLbl) < barX + barW - widthOf(rightLbl)) {
              text(frame, midX, ry, midLbl, frame.theme.muted, rect)
            }
            text(frame, barX + barW - widthOf(rightLbl), ry, rightLbl, frame.theme.muted, rect)
          }
          return
        }

        const spaced = rect.rows >= list.length * 2 - 1
        let y = rect.y
        for (let i = 0; i < list.length && y < rect.y + rect.rows; i++) {
          const it = list[i]!
          const isSel = it.id === activeId
          const inv = isSel && focused
          if (inv) {
            paint(frame, { x: rect.x, y, columns: rect.columns, rows: 1 }, { inverse: true })
          }
          const glyph = statusGlyph(it.status)
          const sStyle = statusStyle(it.status)
          text(frame, rect.x, y, isSel ? "▸" : " ", withInverse(focused ? frame.theme.primary : frame.theme.muted, inv), rect)
          text(frame, rect.x + 2, y, glyph, withInverse(sStyle, inv), rect)
          const metaStr = it.meta ?? ""
          const metaW = metaStr ? widthOf(metaStr) + 2 : 0
          text(
            frame,
            rect.x + 4,
            y,
            truncate(it.label, Math.max(6, rect.columns - 5 - metaW)),
            isSel ? (focused ? { inverse: true, bold: true } : { bold: true }) : frame.theme.heading,
            rect,
          )
          if (metaStr) {
            text(frame, rect.x + rect.columns - widthOf(metaStr), y, metaStr, withInverse(frame.theme.muted, inv), rect)
          }
          y++
          if (spaced && i < list.length - 1 && y < rect.y + rect.rows) {
            text(frame, rect.x + 2, y, "│", frame.theme.border, rect)
            if (it.detail && isSel) {
              text(frame, rect.x + 4, y, truncate(it.detail, Math.max(6, rect.columns - 5)), frame.theme.muted, rect)
            }
            y++
          }
        }
      },
    })
    return { Root, Track }
  },
})

export interface ButtonProps extends RootProps {
  label: string
  variant?: "primary" | "default" | "danger"
  disabled?: boolean
  humanOnly?: boolean
  onPress?: (details: { source: ChangeSource; key: Key | null }) => void
}

/**
 * Interactive terminal button with optional human-only gate (`humanOnly: true` blocks agent clicks).
 */
export const Button = definePrimitive({
  name: "button",
  state: (_context: PrimitiveContext<ButtonProps>) => ({}),
  api: (context) => {
    function press(source: ChangeSource, key: Key | null): boolean {
      const p = context.props()
      if (p.disabled) return false
      if (p.humanOnly && source === "agent") return false
      p.onPress?.({ source, key })
      return true
    }
    return { press }
  },
  agent: (root) => ({
    state: { disabled: Boolean(root.props.disabled), humanOnly: Boolean(root.props.humanOnly) },
    items: [],
    actions: {
      press: () => {
        if (root.props.humanOnly) return "human-only button cannot be triggered by an agent"
        if (root.props.disabled) return "button is disabled"
        root.api.press("agent", null)
        return ""
      },
    },
  }),
  slots: (slot, Root) => {
    const Trigger = slot("trigger", {
      focusable: true,
      keys: (key, part) => {
        if (key.ctrl || key.alt) return false
        if (key.name === "enter" || isSpace(key)) {
          part.api.press("keyboard", key)
          return true
        }
        return false
      },
      mouse: (key, part) => {
        const m = key.mouse
        if (!m || m.action !== "press" || m.button !== "left") return false
        part.api.press("mouse", key)
        return true
      },
      draw: (part) => {
        const { frame, rect, props, focused } = part
        if (rect.columns < 4 || rect.rows < 1) return
        const variant = props.variant ?? "default"
        const icon = variant === "primary" ? "▶ " : variant === "danger" ? "× " : ""
        const textLabel = ` ${icon}${props.label} `
        let style: StyleInput
        if (props.disabled) {
          style = frame.theme.muted
        } else if (focused) {
          style =
            variant === "danger"
              ? { fg: 1, inverse: true, bold: true }
              : variant === "primary"
                ? { fg: 2, inverse: true, bold: true }
                : frame.theme.highlight
        } else {
          style =
            variant === "primary"
              ? frame.theme.primary
              : variant === "danger"
                ? frame.theme.destructive
                : { bold: true }
        }
        const prefix = focused ? "▸ " : "  "
        const x = text(frame, rect.x, rect.y, prefix, focused ? frame.theme.primary : frame.theme.muted, rect)
        text(frame, x, rect.y, truncate(textLabel, Math.max(2, rect.columns - 2)), style, rect)
      },
    })
    return { Root, Trigger }
  },
})
