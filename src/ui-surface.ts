import {
  CheckboxGroup,
  createCanvas,
  createChart,
  createMarkdown,
  drawBox,
  drawCanvas,
  drawLines,
  drawMeter,
  drawSparkline,
  type Frame,
  Input,
  inset,
  Listbox,
  type Rect,
  split,
  type StyleInput,
  Table,
  text,
  truncate,
  widthOf,
  wrap,
} from "tui"
import { evalExpr, evalNumber, evalSeriesValues, type ExprScope, interpolateText } from "./expr.ts"
import { Button, Segmented, Slider, Timeline, Toggle } from "./primitives.ts"
import type { WorkspaceStore } from "./state.ts"
import type { TableColumnDef, UiNode, UiOption, UiSurface } from "./types.ts"

const SERIES_COLORS = ["#7aa2ff", "#5fd787", "#f5a623", "#ff7a90", "#bb9af7", "#7dcfff"] as const

export interface UiSurfaceCaches {
  charts: Map<string, ReturnType<typeof createChart>>
  canvases: Map<string, ReturnType<typeof createCanvas>>
  getMarkdown: (frame: Frame) => ReturnType<typeof createMarkdown>
  drawNotesStrip: (frame: Frame, rect: Rect, surface: UiSurface) => void
  onUiSubmit?: (frame: Frame, surface: UiSurface) => void
}

function parseHexColor(hex: string | undefined, fallback = 0x7aa2ff): number {
  if (!hex) return fallback
  const clean = hex.startsWith("#") ? hex.slice(1) : hex
  if (clean.length === 6) {
    const parsed = Number.parseInt(clean, 16)
    if (Number.isFinite(parsed)) return parsed
  }
  return fallback
}

function toneToStyle(frame: Frame, rawTone: string | undefined, scope: ExprScope, bold?: boolean): StyleInput {
  const tone = rawTone ? interpolateText(rawTone, scope).trim().toLowerCase() : "default"
  let base: StyleInput
  switch (tone) {
    case "heading":
      base = frame.theme.heading
      break
    case "muted":
      base = frame.theme.muted
      break
    case "primary":
      base = frame.theme.primary
      break
    case "success":
      base = frame.theme.success
      break
    case "warn":
    case "warning":
      base = { fg: "#f5a623", bold: true }
      break
    case "danger":
    case "error":
    case "destructive":
      base = frame.theme.destructive
      break
    case "code":
      base = frame.theme.code
      break
    default:
      if (tone.startsWith("#") && tone.length === 7) {
        base = { fg: tone as `#${string}` }
      } else {
        base = { fg: "#e6edf7" }
      }
      break
  }
  if (bold) return { ...base, bold: true }
  return base
}

function toneToHex(rawTone: string | undefined, scope: ExprScope): `#${string}` {
  const tone = rawTone ? interpolateText(rawTone, scope).trim().toLowerCase() : "primary"
  switch (tone) {
    case "success":
      return "#5fd787"
    case "warn":
    case "warning":
      return "#f5a623"
    case "danger":
    case "error":
    case "destructive":
      return "#ff7a90"
    case "code":
      return "#7dcfff"
    case "muted":
      return "#8b93a6"
    default:
      return tone.startsWith("#") && tone.length === 7 ? (tone as `#${string}`) : "#7aa2ff"
  }
}

function isNodeVisible(node: UiNode, scope: ExprScope): boolean {
  if (node.visible === undefined) return true
  if (typeof node.visible === "boolean") return node.visible
  const trimmed = node.visible.trim()
  if (!trimmed) return true
  const unwrapped =
    trimmed.startsWith("{{") && trimmed.endsWith("}}")
      ? trimmed.slice(2, -2).trim()
      : trimmed
  return Boolean(evalExpr(unwrapped, scope))
}

function normalizeOptions(options: (string | UiOption)[]): UiOption[] {
  return options.map((o) => (typeof o === "string" ? { value: o, label: o } : o))
}

/**
 * Estimates a clean intrinsic row height for any node when placed inside a vertical `col`.
 * Returns negative flex weights directly when the author requested flexible expansion.
 */
function intrinsicRows(node: UiNode, scope: ExprScope): number {
  if (node.size !== undefined) return node.size
  switch (node.type) {
    case "divider":
    case "badge":
    case "toggle":
    case "button":
      return 1
    case "text": {
      const rendered = interpolateText(node.content, scope)
      const explicit = rendered.split(/\r?\n/).length
      return Math.max(explicit, rendered.length > 56 ? 2 : 1)
    }
    case "stat":
      return 2
    case "input":
      return node.label ? 2 : 1
    case "slider":
      return 2
    case "segmented":
      return node.label ? 2 : 1
    case "meter":
      return node.label ? 2 : 1
    case "sparkline":
      return node.rows ?? (node.label ? 3 : 2)
    case "markdown":
      return node.rows ?? Math.max(2, Math.min(8, interpolateText(node.content, scope).split(/\r?\n/).length + 1))
    case "chart":
      return node.rows ?? -1
    case "canvas":
      return node.rows ?? -1
    case "table":
      return node.rowsHeight ?? Math.max(4, Math.min(8, node.rows.length + 2))
    case "select":
    case "checkboxes":
      return node.rows ?? Math.max(3, Math.min(7, node.options.length + (node.label ? 1 : 0)))
    case "timeline": {
      if (node.rows !== undefined) return node.rows
      const base =
        (node.mode ?? "steps") === "gantt"
          ? node.items.length + 1
          : Math.max(node.items.length, node.items.length * 2 - 1)
      return Math.max(2, Math.min(12, base + (node.label ? 1 : 0)))
    }
    case "row": {
      const visible = node.children.filter((c) => isNodeVisible(c, scope))
      if (visible.length === 0) return 1
      let maxFixed = 1
      let anyFlex = false
      for (const c of visible) {
        const r = intrinsicRows(c, scope)
        if (r < 0) anyFlex = true
        else if (r > maxFixed) maxFixed = r
      }
      return anyFlex ? -1 : maxFixed
    }
    case "col": {
      const visible = node.children.filter((c) => isNodeVisible(c, scope))
      if (visible.length === 0) return 1
      const gap = node.gap ?? 0
      let sum = Math.max(0, visible.length - 1) * gap
      for (const c of visible) {
        const r = intrinsicRows(c, scope)
        if (r < 0) return -1
        sum += r
      }
      return Math.max(1, sum)
    }
    case "box": {
      const pad = node.padding ?? 0
      const inner = node.child
        ? intrinsicRows(node.child, scope)
        : node.children && node.children.length > 0
          ? intrinsicRows({ type: "col", gap: 0, children: node.children }, scope)
          : 1
      if (inner < 0) return -1
      return inner + 2 + pad * 2
    }
  }
}

/**
 * Resolves a node tree's default state keys (so `surface.state` always reflects initial widget defaults).
 */
export function collectUiDefaults(node: UiNode, target: Record<string, unknown>): void {
  switch (node.type) {
    case "col":
    case "row":
      for (const c of node.children) collectUiDefaults(c, target)
      return
    case "box":
      if (node.child) collectUiDefaults(node.child, target)
      if (node.children) for (const c of node.children) collectUiDefaults(c, target)
      return
    case "slider":
      if (target[node.bind] === undefined) target[node.bind] = node.min
      return
    case "toggle":
      if (target[node.bind] === undefined) target[node.bind] = false
      return
    case "segmented":
    case "select": {
      const opts = normalizeOptions(node.options)
      if (target[node.bind] === undefined) target[node.bind] = opts[0]?.value ?? ""
      return
    }
    case "checkboxes":
      if (target[node.bind] === undefined) target[node.bind] = []
      return
    case "input":
      if (target[node.bind] === undefined) target[node.bind] = ""
      return
    case "timeline":
      if (node.bind && target[node.bind] === undefined) {
        target[node.bind] = node.items[0]?.id ?? ""
      }
      return
    case "table":
      if (node.bind && target[node.bind] === undefined) {
        const first = node.rows[0]
        target[node.bind] = Array.isArray(first)
          ? "0"
          : String((first as Record<string, unknown> | undefined)?.id ?? "0")
      }
      return
    default:
      return
  }
}

export function uiFooterHints(root: UiNode): string[] {
  let focusableCount = 0
  let hasAdjust = false
  let hasTimeline = false
  let hasToggle = false

  function walk(node: UiNode): void {
    switch (node.type) {
      case "col":
      case "row":
        for (const c of node.children) walk(c)
        return
      case "box":
        if (node.child) walk(node.child)
        if (node.children) for (const c of node.children) walk(c)
        return
      case "slider":
      case "segmented":
        focusableCount++
        hasAdjust = true
        return
      case "timeline":
        focusableCount++
        hasTimeline = true
        return
      case "toggle":
      case "checkboxes":
        focusableCount++
        hasToggle = true
        return
      case "select":
      case "input":
      case "table":
      case "button":
        focusableCount++
        return
      default:
        return
    }
  }

  walk(root)
  const hints: string[] = []
  if (focusableCount > 1) hints.push("Tab controls")
  if (hasAdjust) hints.push("←/→ adjust")
  if (hasTimeline) hints.push("↑/↓ stages")
  if (!hasAdjust && !hasTimeline && hasToggle) hints.push("Space toggle")
  return hints
}

export function drawUiSurface(
  frame: Frame,
  body: Rect,
  surface: UiSurface,
  store: WorkspaceStore,
  caches: UiSurfaceCaches,
): void {
  const pad = inset(body, [0, 1])
  if (pad.rows < 2 || pad.columns < 12) return

  const showStatusRow = surface.submission.status !== "idle"
  const notesRows = surface.notes.length > 0 ? Math.min(4, surface.notes.length + 1) : 0
  const [statusRow, mainArea, noteArea] = split(pad, "rows", [showStatusRow ? 1 : 0, -1, notesRows])

  if (showStatusRow && statusRow) {
    const sub = surface.submission
    if (sub.status === "pending") {
      if (surface.callerLost) {
        const label = surface.callerLostReason === "timeout" ? "○ CALLER TIMED OUT" : "○ CALLER DISCONNECTED"
        const x1 = text(frame, statusRow.x, statusRow.y, label, { fg: "#f5a623", bold: true }, statusRow)
        text(frame, x1 + 2, statusRow.y, "Submit saves locally ('s' send, 'y' copy)", frame.theme.muted, statusRow)
      } else {
        text(frame, statusRow.x, statusRow.y, "● ACTION REQUIRED", { fg: "#f5a623", bold: true }, statusRow)
        text(
          frame,
          statusRow.x + 19,
          statusRow.y,
          "Adjust controls, then press Submit (or 's' to push draft)",
          frame.theme.muted,
          statusRow,
        )
      }
    } else if (sub.status === "submitted") {
      const savedLocally = sub.delivered === false && Boolean(surface.callerLost)
      const badge = savedLocally ? `✓ SAVED LOCALLY (${sub.action})` : `✓ SUBMITTED (${sub.action})`
      const x1 = text(
        frame,
        statusRow.x,
        statusRow.y,
        badge,
        savedLocally ? { fg: "#f5a623", bold: true } : frame.theme.success,
        statusRow,
      )
      text(
        frame,
        x1 + 2,
        statusRow.y,
        savedLocally ? "Caller gone · press 's' to send or 'y' to copy" : "Tweak controls and resubmit anytime",
        frame.theme.muted,
        statusRow,
      )
    } else if (sub.status === "cancelled") {
      text(frame, statusRow.x, statusRow.y, "× CANCELLED", frame.theme.destructive, statusRow)
    }
  }

  // Enrich expression scope with any selected timeline item helper (`selected_<bind>`)
  const scope: ExprScope = { ...surface.state }
  enrichTimelineScope(surface.root, scope)

  if (mainArea && mainArea.rows > 0) {
    renderNode(frame, mainArea, surface.root, surface, store, caches, scope, "r")
  }

  if (noteArea && notesRows > 0) {
    caches.drawNotesStrip(frame, noteArea, surface)
  }
}

function enrichTimelineScope(node: UiNode, scope: ExprScope): void {
  if (node.type === "timeline" && node.bind) {
    const selId = String(scope[node.bind] ?? node.items[0]?.id ?? "")
    const found = node.items.find((it) => it.id === selId) ?? node.items[0]
    if (found) {
      scope[`${node.bind}_item`] = found
    }
  } else if (node.type === "col" || node.type === "row") {
    for (const c of node.children) enrichTimelineScope(c, scope)
  } else if (node.type === "box") {
    if (node.child) enrichTimelineScope(node.child, scope)
    if (node.children) for (const c of node.children) enrichTimelineScope(c, scope)
  }
}

function renderNode(
  frame: Frame,
  rect: Rect,
  node: UiNode,
  surface: UiSurface,
  store: WorkspaceStore,
  caches: UiSurfaceCaches,
  scope: ExprScope,
  path: string,
): void {
  if (rect.columns <= 0 || rect.rows <= 0) return
  if (!isNodeVisible(node, scope)) return

  switch (node.type) {
    case "col": {
      const visible = node.children.filter((c) => isNodeVisible(c, scope))
      if (visible.length === 0) return
      const gap = node.gap ?? 0
      const sizes = visible.map((c) => intrinsicRows(c, scope))
      // If all fixed sizes exceed available rows, gracefully compress non-critical tall items.
      const totalFixed = sizes.reduce((acc, s) => (s > 0 ? acc + s : acc), 0)
      const avail = rect.rows - Math.max(0, visible.length - 1) * gap
      const adjusted =
        totalFixed > avail && avail > 0
          ? sizes.map((s) => (s > 0 ? Math.max(1, Math.floor((s * avail) / totalFixed)) : s))
          : sizes
      const slots = split(rect, "rows", adjusted, gap)
      for (let i = 0; i < visible.length; i++) {
        const childRect = slots[i]
        if (childRect && childRect.rows > 0) {
          renderNode(frame, childRect, visible[i]!, surface, store, caches, scope, `${path}.${i}`)
        }
      }
      return
    }

    case "row": {
      const visible = node.children.filter((c) => isNodeVisible(c, scope))
      if (visible.length === 0) return
      const gap = node.gap ?? 1
      const sizes = visible.map((c) => c.size ?? -1)
      const slots = split(rect, "columns", sizes, gap)
      for (let i = 0; i < visible.length; i++) {
        const childRect = slots[i]
        if (childRect && childRect.columns > 0) {
          renderNode(frame, childRect, visible[i]!, surface, store, caches, scope, `${path}.${i}`)
        }
      }
      return
    }

    case "box": {
      const title = node.title ? interpolateText(node.title, scope) : undefined
      const inside = drawBox(frame.cells, rect, {
        title,
        style: frame.styles.style(frame.theme.border),
      })
      const inner = node.padding ? inset(inside, node.padding) : inset(inside, [0, 1])
      if (inner.rows <= 0 || inner.columns <= 0) return
      if (node.child) {
        renderNode(frame, inner, node.child, surface, store, caches, scope, `${path}.c`)
      } else if (node.children && node.children.length > 0) {
        renderNode(
          frame,
          inner,
          { type: "col", gap: 0, children: node.children },
          surface,
          store,
          caches,
          scope,
          `${path}.g`,
        )
      }
      return
    }

    case "divider": {
      text(frame, rect.x, rect.y, "─".repeat(Math.max(0, rect.columns)), frame.theme.border, rect)
      if (node.label) {
        const lbl = ` ${interpolateText(node.label, scope)} `
        text(frame, rect.x + 1, rect.y, truncate(lbl, Math.max(2, rect.columns - 2)), frame.theme.primary, rect)
      }
      return
    }

    case "text": {
      const rendered = interpolateText(node.content, scope)
      const style = toneToStyle(frame, node.tone, scope, node.bold)
      const wrapped = wrap(rendered, Math.max(4, rect.columns))
      for (let i = 0; i < Math.min(rect.rows, wrapped.length); i++) {
        text(frame, rect.x, rect.y + i, truncate(wrapped[i]!, rect.columns), style, rect)
      }
      return
    }

    case "badge": {
      const lbl = ` ${interpolateText(node.label, scope)} `
      const toneHex = toneToHex(node.tone, scope)
      text(frame, rect.x, rect.y, truncate(lbl, rect.columns), { fg: "#0e131d", bg: toneHex, bold: true }, rect)
      return
    }

    case "stat": {
      const lbl = interpolateText(node.label, scope)
      const val = interpolateText(node.value, scope)
      const delta = node.delta ? interpolateText(node.delta, scope) : ""
      text(frame, rect.x, rect.y, truncate(lbl, rect.columns), frame.theme.muted, rect)
      if (rect.rows >= 2) {
        const valStyle = toneToStyle(frame, node.tone ?? "heading", scope, true)
        const x1 = text(frame, rect.x, rect.y + 1, truncate(val, rect.columns), valStyle, rect)
        if (delta && rect.x + rect.columns - x1 > 2) {
          text(
            frame,
            x1 + 2,
            rect.y + 1,
            truncate(delta, Math.max(0, rect.x + rect.columns - x1 - 2)),
            frame.theme.muted,
            rect,
          )
        }
      }
      return
    }

    case "markdown": {
      const md = caches.getMarkdown(frame)
      const lines = md.lines(interpolateText(node.content, scope), Math.max(8, rect.columns))
      drawLines(frame, rect, lines, 0)
      return
    }

    case "meter": {
      const min = node.min ?? 0
      const max = node.max ?? 1
      const raw = evalNumber(node.value, scope, min)
      const ratio = Math.max(0, Math.min(1, (raw - min) / Math.max(1e-9, max - min)))
      const fillHex = toneToHex(node.tone ?? "primary", scope)
      const valStr = node.format
        ? interpolateText(node.format, { ...scope, value: raw, percent: Math.round(ratio * 100) })
        : `${Math.round(ratio * 100)}%`
      const lbl = node.label ? interpolateText(node.label, scope) : ""

      if (lbl && rect.rows >= 2) {
        const vw = widthOf(valStr)
        text(frame, rect.x, rect.y, truncate(lbl, Math.max(4, rect.columns - vw - 2)), frame.theme.muted, rect)
        text(frame, rect.x + rect.columns - vw, rect.y, valStr, { fg: fillHex, bold: true }, rect)
        drawMeter(
          frame,
          { x: rect.x, y: rect.y + 1, columns: rect.columns, rows: 1 },
          ratio,
          { style: { fg: fillHex }, track: { fg: "#2a3242" } },
        )
      } else {
        const vw = widthOf(valStr)
        const lblW = lbl ? Math.min(widthOf(lbl) + 2, Math.floor(rect.columns * 0.38)) : 0
        if (lbl) {
          text(frame, rect.x, rect.y, truncate(lbl, Math.max(2, lblW - 1)), frame.theme.muted, rect)
        }
        const barW = Math.max(4, rect.columns - lblW - vw - 2)
        drawMeter(
          frame,
          { x: rect.x + lblW, y: rect.y, columns: barW, rows: 1 },
          ratio,
          { style: { fg: fillHex }, track: { fg: "#2a3242" } },
        )
        text(frame, rect.x + rect.columns - vw, rect.y, valStr, { fg: fillHex, bold: true }, rect)
      }
      return
    }

    case "sparkline": {
      const values = evalSeriesValues(node.values, scope)
      const color = toneToHex(node.tone ?? "primary", scope)
      let sparkRect = rect
      if (node.label && rect.rows >= 2) {
        const lbl = interpolateText(node.label, scope)
        const last = values.length ? values[values.length - 1]! : 0
        const lastStr = Number.isInteger(last) ? String(last) : last.toFixed(1)
        text(frame, rect.x, rect.y, truncate(lbl, Math.max(4, rect.columns - widthOf(lastStr) - 2)), frame.theme.muted, rect)
        text(frame, rect.x + rect.columns - widthOf(lastStr), rect.y, lastStr, { fg: color, bold: true }, rect)
        sparkRect = { x: rect.x, y: rect.y + 1, columns: rect.columns, rows: rect.rows - 1 }
      }
      if (sparkRect.rows >= 1 && values.length > 0) {
        drawSparkline(frame, sparkRect, values, { style: { fg: color } })
      }
      return
    }

    case "chart": {
      const headerRows = node.title || node.series.length > 0 ? 1 : 0
      const [hdr, plot] = split(rect, "rows", [headerRows, -1])
      if (hdr && headerRows > 0) {
        let x = hdr.x
        if (node.title) {
          x = text(frame, x, hdr.y, interpolateText(node.title, scope), frame.theme.heading, hdr) + 2
        }
        for (let i = 0; i < node.series.length && x < hdr.x + hdr.columns - 4; i++) {
          const s = node.series[i]!
          const color = (s.color || SERIES_COLORS[i % SERIES_COLORS.length]!) as `#${string}`
          x = text(frame, x, hdr.y, `● ${s.name}`, { fg: color, bold: true }, hdr) + 2
        }
      }
      if (plot && plot.rows >= 3) {
        const key = `${surface.id}:${path}`
        let chart = caches.charts.get(key)
        if (!chart) {
          chart = createChart()
          caches.charts.set(key, chart)
        }
        chart.draw(frame, plot, {
          series: node.series.map((s, i) => ({
            values: evalSeriesValues(s.values, scope),
            style: { fg: (s.color || SERIES_COLORS[i % SERIES_COLORS.length]!) as `#${string}` },
          })),
          min: node.min,
          max: node.max,
          format: (v) => `${Number(v.toFixed(1))}${node.unit ? node.unit : ""}`,
        })
      }
      return
    }

    case "canvas": {
      if (rect.rows < 1 || rect.columns < 2) return
      const key = `${surface.id}:${path}`
      let canvas = caches.canvases.get(key)
      if (!canvas || canvas.mode !== (node.mode ?? "braille")) {
        canvas = createCanvas(node.mode ?? "braille")
        caches.canvases.set(key, canvas)
      }
      canvas.resize(rect.columns, rect.rows)
      const pw = Math.max(1, canvas.width - 1)
      const ph = Math.max(1, canvas.height - 1)
      for (const sh of node.shapes) {
        const color = parseHexColor(sh.color, 0x7aa2ff)
        if (sh.kind === "line") {
          canvas.line(
            Math.round(evalNumber(sh.x0, scope, 0) * pw),
            Math.round(evalNumber(sh.y0, scope, 0) * ph),
            Math.round(evalNumber(sh.x1, scope, 1) * pw),
            Math.round(evalNumber(sh.y1, scope, 1) * ph),
            color,
          )
        } else if (sh.kind === "rect") {
          canvas.rect(
            Math.round(evalNumber(sh.x, scope, 0) * pw),
            Math.round(evalNumber(sh.y, scope, 0) * ph),
            Math.max(1, Math.round(evalNumber(sh.width, scope, 0.2) * canvas.width)),
            Math.max(1, Math.round(evalNumber(sh.height, scope, 0.2) * canvas.height)),
            color,
          )
        } else if (sh.kind === "circle") {
          canvas.circle(
            Math.round(evalNumber(sh.x, scope, 0.5) * pw),
            Math.round(evalNumber(sh.y, scope, 0.5) * ph),
            Math.max(1, Math.round(evalNumber(sh.radius, scope, 0.2) * Math.min(canvas.width, canvas.height))),
            color,
          )
        } else if (sh.kind === "dot") {
          canvas.set(
            Math.round(evalNumber(sh.x, scope, 0.5) * pw),
            Math.round(evalNumber(sh.y, scope, 0.5) * ph),
            color,
          )
        }
      }
      drawCanvas(frame, rect, canvas)
      return
    }

    case "table": {
      const cols: TableColumnDef[] = node.columns.map((c) =>
        typeof c === "string" ? { key: c, label: c } : c,
      )
      const rows = node.rows.map((r, idx) => {
        if (Array.isArray(r)) {
          return { value: String(idx), cells: r.map((v) => interpolateText(String(v ?? ""), scope)) }
        }
        return {
          value: String(r.id ?? idx),
          cells: cols.map((col) => {
            const val = r[col.key] ?? r[col.label]
            return val === undefined || val === null ? "" : interpolateText(String(val), scope)
          }),
        }
      })
      const curVal = node.bind ? String(surface.state[node.bind] ?? rows[0]?.value ?? "") : rows[0]?.value ?? ""
      Table.Root(
        frame,
        {
          id: `ui-table-${surface.id}-${path}`,
          label: node.bind || "Table",
          columns: cols.map((c) => ({ label: c.label, width: c.width, align: c.align })),
          rows,
          value: curVal,
          onValueChange: (val) => {
            if (node.bind) store.setUiValue(surface.id, node.bind, val)
          },
        },
        (root) => Table.Content(root, rect),
      )
      return
    }

    case "slider": {
      const cur = typeof surface.state[node.bind] === "number" ? (surface.state[node.bind] as number) : node.min
      Slider.Root(
        frame,
        {
          id: `ui-slider-${surface.id}-${node.bind}`,
          label: interpolateText(node.label, scope),
          min: node.min,
          max: node.max,
          step: node.step,
          unit: node.unit,
          value: cur,
          onValueChange: (val) => {
            store.setUiValue(surface.id, node.bind, val)
          },
        },
        (root) => Slider.Track(root, rect),
      )
      return
    }

    case "toggle": {
      const cur = Boolean(surface.state[node.bind])
      Toggle.Root(
        frame,
        {
          id: `ui-toggle-${surface.id}-${node.bind}`,
          label: interpolateText(node.label, scope),
          onLabel: node.onLabel,
          offLabel: node.offLabel,
          description: node.description ? interpolateText(node.description, scope) : undefined,
          value: cur,
          onValueChange: (val) => {
            store.setUiValue(surface.id, node.bind, val)
          },
        },
        (root) => Toggle.Switch(root, rect),
      )
      return
    }

    case "segmented": {
      const opts = normalizeOptions(node.options)
      const cur = String(surface.state[node.bind] ?? opts[0]?.value ?? "")
      Segmented.Root(
        frame,
        {
          id: `ui-seg-${surface.id}-${node.bind}`,
          label: node.label ? interpolateText(node.label, scope) : undefined,
          options: opts,
          value: cur,
          onValueChange: (val) => {
            store.setUiValue(surface.id, node.bind, val)
          },
        },
        (root) => Segmented.Group(root, rect),
      )
      return
    }

    case "select": {
      const opts = normalizeOptions(node.options)
      const cur = String(surface.state[node.bind] ?? opts[0]?.value ?? "")
      let listRect = rect
      if (node.label && rect.rows >= 2) {
        text(frame, rect.x, rect.y, interpolateText(node.label, scope), frame.theme.heading, rect)
        listRect = { x: rect.x, y: rect.y + 1, columns: rect.columns, rows: rect.rows - 1 }
      }
      Listbox.Root(
        frame,
        {
          id: `ui-select-${surface.id}-${node.bind}`,
          label: node.label || node.bind,
          items: opts,
          value: cur,
          onValueChange: (val) => {
            store.setUiValue(surface.id, node.bind, val)
          },
        },
        (root) => Listbox.Content(root, listRect),
      )
      return
    }

    case "checkboxes": {
      const opts = normalizeOptions(node.options)
      const raw = surface.state[node.bind]
      const cur = Array.isArray(raw) ? raw.map(String) : []
      let listRect = rect
      if (node.label && rect.rows >= 2) {
        text(frame, rect.x, rect.y, interpolateText(node.label, scope), frame.theme.heading, rect)
        listRect = { x: rect.x, y: rect.y + 1, columns: rect.columns, rows: rect.rows - 1 }
      }
      CheckboxGroup.Root(
        frame,
        {
          id: `ui-check-${surface.id}-${node.bind}`,
          label: node.label || node.bind,
          items: opts,
          value: cur,
          onValueChange: (vals) => {
            store.setUiValue(surface.id, node.bind, [...vals])
          },
        },
        (root) => CheckboxGroup.Content(root, listRect),
      )
      return
    }

    case "input": {
      const cur = String(surface.state[node.bind] ?? "")
      let inputRect = rect
      if (node.label && rect.rows >= 2) {
        text(frame, rect.x, rect.y, interpolateText(node.label, scope), frame.theme.heading, rect)
        inputRect = { x: rect.x, y: rect.y + 1, columns: rect.columns, rows: 1 }
      }
      Input.Root(
        frame,
        {
          id: `ui-input-${surface.id}-${node.bind}`,
          label: node.label || node.bind,
          value: cur,
          placeholder: node.placeholder,
          onValueChange: (val) => {
            store.setUiValue(surface.id, node.bind, val)
          },
        },
        (root) => Input.Field(root, inputRect),
      )
      return
    }

    case "timeline": {
      const cur = node.bind ? String(surface.state[node.bind] ?? node.items[0]?.id ?? "") : node.items[0]?.id ?? ""
      let tlRect = rect
      if (node.label && rect.rows >= 2) {
        text(frame, rect.x, rect.y, interpolateText(node.label, scope), frame.theme.heading, rect)
        tlRect = { x: rect.x, y: rect.y + 1, columns: rect.columns, rows: rect.rows - 1 }
      }
      Timeline.Root(
        frame,
        {
          id: `ui-timeline-${surface.id}-${node.bind ?? path}`,
          label: node.label || "Timeline",
          mode: node.mode ?? "steps",
          items: node.items,
          min: node.min,
          max: node.max,
          unit: node.unit,
          value: cur,
          onValueChange: (id) => {
            if (node.bind) store.setUiValue(surface.id, node.bind, id)
          },
        },
        (root) => Timeline.Track(root, tlRect),
      )
      return
    }

    case "button": {
      const isSubmit = Boolean(node.submit)
      const btnId = isSubmit
        ? `ui-submit-${surface.id}-${node.action}`
        : `ui-btn-${surface.id}-${node.action}`
      Button.Root(
        frame,
        {
          id: btnId,
          label: interpolateText(node.label, scope),
          variant: node.variant ?? (isSubmit ? "primary" : "default"),
          humanOnly: isSubmit,
          onPress: ({ source }) => {
            if (isSubmit && source === "agent") return
            if (node.set) {
              for (const [k, v] of Object.entries(node.set)) {
                store.setUiValue(surface.id, k, v)
              }
            }
            if (isSubmit) {
              const hadWaiter = store.hasUiWaiter(surface.id)
              const wasCallerLost = Boolean(surface.callerLost)
              store.submitUi(surface.id, node.action)
              if (!hadWaiter && !wasCallerLost) {
                caches.onUiSubmit?.(frame, surface)
              }
            } else {
              store.recordUiAction(surface.id, node.action)
            }
          },
        },
        (root) => Button.Trigger(root, rect),
      )
      return
    }
  }
}
