import { createHash } from "node:crypto"
import { existsSync } from "node:fs"
import { basename, resolve } from "node:path"
import {
  type Frame,
  Input,
  inset,
  type Key,
  paint,
  type Rect,
  ScrollArea,
  split,
  type StyleInput,
  text,
  truncate,
  widthOf,
  wrap,
} from "tui"
import {
  type ActivityArtifact,
  type ActivityChildItem,
  type ActivityFileEntry,
  type ActivityRailRow,
  type ActivityViewMode,
  aggregateActivity,
  formatClock,
  formatDiffDelta,
  formatDuration,
} from "./activity.ts"
import type { WorkspaceStore } from "./state.ts"
import type { ActivitySurface } from "./types.ts"

const LANE_COLORS = ["#7aa2ff", "#bb9af7", "#7dcfff", "#f5a623", "#5fd787"] as const
const HIGHLIGHT_BG = "#1b2436"
const MODE_PILL_BG = "#22304a"

export interface ActivityDisplayEntry {
  id: string
  entryType: "spacer" | "phase" | "rail" | "child" | "detail" | "file"
  selectable: boolean
  row?: ActivityRailRow
  child?: ActivityChildItem
  file?: ActivityFileEntry
  detailLine?: string
  detailTone?: "muted" | "error" | "code"
  lane: number
  activeLanes: number[]
  parentId?: string
  isLastChild?: boolean
}

export interface ActivityRenderContext {
  filterFocused: boolean
  onExitFilter: () => void
  drawNotesStrip: (frame: Frame, rect: Rect, surface: ActivitySurface) => void
  rule: (frame: Frame, y: number, rect: Rect) => void
}

function laneColor(lane: number): `#${string}` {
  return LANE_COLORS[lane % LANE_COLORS.length]!
}

function artifactToneStyle(tone: ActivityArtifact["tone"], bg?: `#${string}`): StyleInput {
  let fg: `#${string}`
  switch (tone) {
    case "success":
      fg = "#5fd787"
      break
    case "error":
      fg = "#ff7a90"
      break
    case "warn":
      fg = "#f5a623"
      break
    case "primary":
      fg = "#7dcfff"
      break
    case "muted":
      fg = "#8b93a6"
      break
    default:
      fg = "#c4d0e6"
      break
  }
  return bg ? { fg, bg } : { fg }
}

function matchesQuery(q: string, ...parts: (string | undefined)[]): boolean {
  if (!q) return true
  const hay = parts.filter(Boolean).join(" ").toLowerCase()
  return hay.includes(q)
}

export function buildActivityEntries(surface: ActivitySurface, maxDetailWidth = 68): {
  entries: ActivityDisplayEntry[]
  agg: ReturnType<typeof aggregateActivity>
} {
  const agg = aggregateActivity(surface.events)
  const q = surface.filter.trim().toLowerCase()
  const expanded = new Set(surface.expandedIds)
  const entries: ActivityDisplayEntry[] = []

  if (surface.viewMode === "files") {
    for (const file of agg.files) {
      if (!matchesQuery(q, file.displayPath, file.path, file.lastPhase, file.action)) continue
      entries.push({
        id: `file:${file.path}`,
        entryType: "file",
        selectable: true,
        file,
        lane: 0,
        activeLanes: [0],
      })
    }
    return { entries, agg }
  }

  const sourceRows = surface.viewMode === "all" ? agg.allRows : agg.rows

  // Filter rows while keeping phase headers that have at least one matching row beneath them.
  const filteredRows: ActivityRailRow[] = []
  let pendingPhase: ActivityRailRow | null = null

  for (const r of sourceRows) {
    if (r.rowType === "phase") {
      pendingPhase = r
      continue
    }
    const rowMatches =
      !q ||
      matchesQuery(
        q,
        r.title,
        r.phase,
        r.detail,
        r.path,
        r.command,
        r.branchLabel,
        ...r.artifacts.map((a) => a.label),
        ...r.children.map((c) => `${c.title} ${c.displayPath ?? ""} ${c.path ?? ""} ${c.command ?? ""}`),
      )
    if (!rowMatches) continue
    if (pendingPhase) {
      filteredRows.push(pendingPhase)
      pendingPhase = null
    }
    filteredRows.push(r)
  }

  for (const r of filteredRows) {
    if (r.rowType === "phase") {
      if (entries.length > 0) {
        entries.push({
          id: `sep-${r.id}`,
          entryType: "spacer",
          selectable: false,
          lane: 0,
          activeLanes: r.activeLanes,
        })
      }
      entries.push({
        id: r.id,
        entryType: "phase",
        selectable: false,
        row: r,
        lane: 0,
        activeLanes: r.activeLanes,
      })
      continue
    }

    entries.push({
      id: r.id,
      entryType: "rail",
      selectable: true,
      row: r,
      lane: r.lane,
      activeLanes: r.activeLanes,
    })

    if (r.collapsible && expanded.has(r.id)) {
      if (r.children.length > 1) {
        r.children.forEach((child, idx) => {
          entries.push({
            id: child.id,
            entryType: "child",
            selectable: true,
            row: r,
            child,
            lane: r.lane,
            activeLanes: r.activeLanes,
            parentId: r.id,
            isLastChild: idx === r.children.length - 1,
          })
        })
      } else {
        const wrapW = Math.max(20, maxDetailWidth - r.lane * 2 - 6)
        let detailIdx = 0
        const cmd = r.command ?? r.children[0]?.command
        const det = r.detail ?? r.children[0]?.detail
        if (cmd) {
          const exitTag = r.exitCode !== undefined ? `  [exit ${r.exitCode}]` : ""
          const cmdLines = wrap(`$ ${cmd.replace(/\s+/g, " ").trim()}${exitTag}`, wrapW).slice(0, 6)
          for (const line of cmdLines) {
            entries.push({
              id: `${r.id}-d-${detailIdx++}`,
              entryType: "detail",
              selectable: false,
              row: r,
              detailLine: line,
              detailTone: "code",
              lane: r.lane,
              activeLanes: r.activeLanes,
              parentId: r.id,
            })
          }
        }
        if (det) {
          const detLines = wrap(det.trim(), wrapW).slice(0, 8)
          for (const line of detLines) {
            entries.push({
              id: `${r.id}-d-${detailIdx++}`,
              entryType: "detail",
              selectable: false,
              row: r,
              detailLine: line,
              detailTone: r.status === "error" || r.kind === "error" ? "error" : "muted",
              lane: r.lane,
              activeLanes: r.activeLanes,
              parentId: r.id,
            })
          }
        }
      }
    }
  }

  return { entries, agg }
}

export function findHighlightedActivityEntry(surface: ActivitySurface): {
  entry: ActivityDisplayEntry | undefined
  agg: ReturnType<typeof aggregateActivity>
} {
  const { entries, agg } = buildActivityEntries(surface)
  const selectable = entries.filter((e) => e.selectable)
  if (selectable.length === 0) return { entry: undefined, agg }
  const found = selectable.find((e) => e.id === surface.highlightedId)
  return { entry: found ?? selectable[selectable.length - 1], agg }
}

/** Concise scope string used when pressing `n` to quote an activity step back to chat. */
export function describeActivitySelection(surface: ActivitySurface): string | undefined {
  const { entry } = findHighlightedActivityEntry(surface)
  if (!entry) return undefined
  if (entry.entryType === "file" && entry.file) {
    const delta = formatDiffDelta(entry.file.added, entry.file.removed)
    return delta ? `${entry.file.displayPath} (${delta})` : entry.file.displayPath
  }
  if (entry.entryType === "child" && entry.child) {
    const name = entry.child.displayPath || entry.child.title
    const delta = formatDiffDelta(entry.child.added, entry.child.removed)
    return delta ? `${name} (${delta})` : name
  }
  if (entry.row) {
    const phase = entry.row.phase ? `${entry.row.phase} · ` : ""
    const chip = entry.row.artifacts[0]?.label ? ` [${entry.row.artifacts[0].label}]` : ""
    return `${phase}${entry.row.title}${chip}`
  }
  return undefined
}

export function toggleActivityExpand(surface: ActivitySurface, id: string): boolean {
  const idx = surface.expandedIds.indexOf(id)
  if (idx >= 0) {
    surface.expandedIds.splice(idx, 1)
    return false
  }
  surface.expandedIds.push(id)
  return true
}

export function cycleActivityViewMode(surface: ActivitySurface): ActivityViewMode {
  const order: ActivityViewMode[] = ["milestones", "files", "all"]
  const next = order[(order.indexOf(surface.viewMode) + 1) % order.length]!
  surface.viewMode = next
  surface.highlightedId = ""
  return next
}

export function toggleActivityExpandAll(surface: ActivitySurface): boolean {
  const agg = aggregateActivity(surface.events)
  const source = surface.viewMode === "all" ? agg.allRows : agg.rows
  const collapsibleIds = source.filter((r) => r.collapsible).map((r) => r.id)
  if (collapsibleIds.length === 0) return false
  const allExpanded = collapsibleIds.every((id) => surface.expandedIds.includes(id))
  surface.expandedIds = allExpanded ? [] : collapsibleIds
  return !allExpanded
}

export function openActivityDiff(
  store: WorkspaceStore,
  surface: ActivitySurface,
  entry: ActivityDisplayEntry,
): boolean {
  const isMultiGroup = entry.entryType === "rail" && Boolean(entry.row && entry.row.children.length > 1)
  const filePath = !isMultiGroup ? (entry.file?.path ?? entry.child?.path ?? entry.row?.path) : undefined
  if (!filePath) {
    store.setToast("Select a file entry to view its diff", "info", 1800)
    return false
  }
  const absPath = resolve(filePath)
  const tabId = `diff-${createHash("sha256").update(absPath).digest("hex").slice(0, 12)}`
  const opened = store.present({
    id: tabId,
    kind: "diff",
    path: absPath,
    origin: surface.origin,
    focus: true,
  })
  if (opened.kind === "diff" && opened.error) {
    store.setToast(`Diff unavailable: ${opened.error}`, "error", 2400)
  } else if (opened.kind === "diff") {
    store.setToast(
      opened.lines.length > 0
        ? `Opened diff: ${opened.title} (+${opened.added} -${opened.removed})`
        : `No changes vs ${opened.base ?? "HEAD"}: ${basename(absPath)}`,
      "info",
      2000,
    )
  }
  return true
}

export function openActivityEntry(store: WorkspaceStore, surface: ActivitySurface, entry: ActivityDisplayEntry): boolean {
  const isMultiGroup = entry.entryType === "rail" && Boolean(entry.row && entry.row.children.length > 1)

  // 1. Direct file open (File view, expanded child file, or single-file rail row)
  const filePath = entry.file?.path ?? entry.child?.path ?? entry.row?.path
  const startLine = entry.file?.lastLine ?? entry.child?.line ?? entry.row?.line
  const endLine = entry.file?.lastEndLine ?? entry.child?.endLine ?? entry.row?.endLine

  if (filePath && !isMultiGroup) {
    const absPath = resolve(filePath)
    if (!existsSync(absPath)) {
      store.setToast(`File not found on disk: ${basename(absPath)}`, "error", 2400)
      return false
    }
    const tabId = `file-${createHash("sha256").update(absPath).digest("hex").slice(0, 12)}`
    const opened = store.present({
      id: tabId,
      kind: "file",
      path: absPath,
      highlightStart: startLine,
      highlightEnd: endLine,
      origin: surface.origin,
      focus: true,
    })
    store.setToast(`Opened ${opened.title}`, "info", 1800)
    return true
  }

  // 2. Multi-item folded group -> toggle inline expand so the user can pick any child file or command.
  if (isMultiGroup && entry.row) {
    const expanded = toggleActivityExpand(surface, entry.row.id)
    store.setToast(expanded ? `Expanded ${entry.row.title}` : `Collapsed ${entry.row.title}`, "info", 1400)
    return true
  }

  // 3. Any command, test, note, subagent, error, or child command -> open full inspectable Markdown detail tab!
  const item = entry.child ?? entry.row
  if (!item) return false
  const titleFull = item.title || "Activity Detail"
  const command = item.command ?? entry.row?.command
  const detail = item.detail ?? entry.row?.detail
  const exitCode = item.exitCode ?? entry.row?.exitCode
  const durationMs = item.durationMs ?? entry.row?.durationMs
  const phase = entry.row?.phase
  const status = item.status
  const ts = item.ts

  const md: string[] = [`# ${titleFull}`, ""]
  const meta: string[] = []
  if (phase) meta.push(`**Phase:** ${phase}`)
  if (status) meta.push(`**Status:** ${status}`)
  if (ts) meta.push(`**Time:** ${formatClock(ts)}`)
  if (durationMs !== undefined) meta.push(`**Duration:** ${formatDuration(durationMs)}`)
  if (exitCode !== undefined) meta.push(`**Exit:** ${exitCode}`)
  if (meta.length > 0) {
    md.push(meta.join(" · "), "")
  }
  if (command) {
    md.push("## Command", "", "```bash", command.trim(), "```", "")
  }
  if (detail) {
    md.push("## Details", "", detail.trim(), "")
  }
  if (!command && !detail) {
    md.push("_No additional command or output captured for this step._", "")
  }

  store.present({
    id: "activity-detail",
    kind: "markdown",
    title: truncate(titleFull, 18),
    content: md.join("\n"),
    origin: surface.origin,
    focus: true,
  })
  store.setToast("Opened full details (press 'w' to return, drag-select + 'n' to quote)", "info", 2200)
  return true
}

export function drawActivitySurface(
  frame: Frame,
  body: Rect,
  surface: ActivitySurface,
  store: WorkspaceStore,
  ctx: ActivityRenderContext,
): void {
  const { entries, agg } = buildActivityEntries(surface, Math.max(24, body.columns - 4))
  const selectable = entries.filter((e) => e.selectable)

  // Keep highlightedId valid; default to latest selectable entry when sticking to end.
  if (selectable.length > 0 && !selectable.some((e) => e.id === surface.highlightedId)) {
    surface.highlightedId = surface.stickToEnd ? selectable[selectable.length - 1]!.id : selectable[0]!.id
  }
  const activeEntry = selectable.find((e) => e.id === surface.highlightedId)

  const notesRows = surface.notes.length > 0 ? Math.min(4, surface.notes.length + 1) : 0
  const showFilterBar = ctx.filterFocused || surface.filter.length > 0
  const showInspector = body.rows >= 16 && Boolean(activeEntry)
  const inspectorRows = showInspector ? (body.rows >= 26 ? 5 : 4) : 0

  const [subBar, sep1, filterRow, sep2, listArea, inspectorArea, noteArea] = split(body, "rows", [
    1,
    1,
    showFilterBar ? 1 : 0,
    showFilterBar ? 1 : 0,
    -1,
    inspectorRows,
    notesRows,
  ])

  // 1. Top Mode & Stats Sub-bar
  if (subBar) {
    const modes: { id: ActivityViewMode; label: string }[] = [
      { id: "milestones", label: "Milestones" },
      { id: "files", label: `Files${agg.stats.filesEdited > 0 ? ` (${agg.stats.filesEdited})` : ""}` },
      { id: "all", label: `All (${agg.stats.rawEvents})` },
    ]
    let x = subBar.x + 1
    for (const m of modes) {
      const isActive = surface.viewMode === m.id
      const pill = isActive ? ` ${m.label} ` : ` ${m.label} `
      const w = widthOf(pill)
      const style: StyleInput = isActive
        ? { fg: "#e6edf7", bg: MODE_PILL_BG, bold: true }
        : frame.theme.muted
      text(frame, x, subBar.y, pill, style, subBar)
      if (frame.mouse && x + w <= subBar.x + subBar.columns) {
        frame.regions.push({
          rect: { x, y: subBar.y, columns: w, rows: 1 },
          owner: `activity-list-${surface.id}`,
          trapped: frame.trapDepth > 0,
          mouse: null,
          press: () => {
            surface.viewMode = m.id
            surface.highlightedId = ""
            store.notify()
          },
        })
      }
      x += w + 1
    }

    // Right-aligned live stats + source pill (hooks vs agent-pushed)
    const sourceBadge = agg.stats.hooksActive
      ? `hooks${agg.stats.harnesses.length > 0 ? ` · ${agg.stats.harnesses[0]}` : ""}`
      : agg.stats.rawEvents > 0
        ? "agent"
        : "waiting"
    const rightParts: string[] = []
    if (agg.stats.running > 0) rightParts.push(`◎ ${agg.stats.running} live`)
    if (agg.stats.errors > 0) rightParts.push(`✕ ${agg.stats.errors}`)
    const diffSummary = formatDiffDelta(agg.stats.added, agg.stats.removed)
    if (diffSummary) rightParts.push(diffSummary)
    rightParts.push(sourceBadge)
    const rightText = rightParts.join(" · ")
    const rw = widthOf(rightText)
    if (subBar.x + subBar.columns - rw - 1 > x + 1) {
      const rx = subBar.x + subBar.columns - rw - 1
      let cursor = rx
      for (let i = 0; i < rightParts.length; i++) {
        if (i > 0) cursor = text(frame, cursor, subBar.y, " · ", frame.theme.border, subBar)
        const part = rightParts[i]!
        const style: StyleInput = part.startsWith("◎")
          ? { fg: "#f5a623", bold: true }
          : part.startsWith("✕")
            ? frame.theme.destructive
            : part.startsWith("+")
              ? frame.theme.success
              : part.startsWith("hooks")
                ? { fg: "#7dcfff" }
                : frame.theme.muted
        cursor = text(frame, cursor, subBar.y, part, style, subBar)
      }
    }
  }
  if (sep1) ctx.rule(frame, sep1.y, sep1)

  // 2. Optional Filter Bar
  const renderFilter = () => {
    if (!showFilterBar || !filterRow) return
    text(frame, filterRow.x + 1, filterRow.y, "/", frame.theme.primary, filterRow)
    const countText = `${selectable.length} items`
    const cw = widthOf(countText)
    text(frame, filterRow.x + filterRow.columns - cw - 1, filterRow.y, countText, frame.theme.muted, filterRow)
    Input.Root(
      frame,
      {
        id: `activity-filter-${surface.id}`,
        label: "Filter activity",
        value: surface.filter,
        placeholder: "Filter by file, phase, command, or note… (Esc to return)",
        onValueChange: (val) => {
          surface.filter = val
          surface.highlightedId = ""
        },
        onSubmit: () => {
          ctx.onExitFilter()
          frame.focused = ""
        },
      },
      (root) =>
        Input.Field(root, {
          x: filterRow.x + 3,
          y: filterRow.y,
          columns: Math.max(8, filterRow.columns - cw - 5),
          rows: 1,
        }),
    )
    if (sep2) ctx.rule(frame, sep2.y, sep2)
  }

  // 3. Main Scrollable Activity Rail / Files List
  const renderList = () => {
    if (!listArea || listArea.rows <= 0) return

    if (entries.length === 0) {
      const pad = inset(listArea, [1, 2])
      if (pad.rows >= 2 && pad.columns >= 16) {
        if (surface.filter) {
          text(frame, pad.x, pad.y, truncate(`No activity matches "${surface.filter}".`, pad.columns), frame.theme.muted, pad)
        } else {
          text(frame, pad.x, pad.y, truncate("Activity rail listening for events.", pad.columns), frame.theme.heading, pad)
          const hintLines = wrap(
            "Run `bypane hooks setup` for zero-token capture in Claude, Codex, agy & OpenCode, or push milestones from any agent via `bypane_activity` / `bypane activity`.",
            Math.max(16, pad.columns),
          )
          for (let i = 0; i < hintLines.length && pad.y + 2 + i < pad.y + pad.rows; i++) {
            text(frame, pad.x, pad.y + 2 + i, hintLines[i]!, frame.theme.muted, pad)
          }
        }
      }
      return
    }

    const focusId = `activity-list-${surface.id}`
    const viewportRect = inset(listArea, [0, 1])

    const moveSelection = (delta: number, scrollApi: { offset: () => number; scrollTo: (n: number) => void }) => {
      if (selectable.length === 0) return
      const curIdx = Math.max(
        0,
        selectable.findIndex((e) => e.id === surface.highlightedId),
      )
      const nextIdx = Math.max(0, Math.min(selectable.length - 1, curIdx + delta))
      const target = selectable[nextIdx]!
      surface.highlightedId = target.id
      surface.stickToEnd = nextIdx === selectable.length - 1
      const entryIdx = entries.findIndex((e) => e.id === target.id)
      if (entryIdx >= 0) {
        const curOff = scrollApi.offset()
        if (entryIdx < curOff) {
          scrollApi.scrollTo(entryIdx)
        } else if (entryIdx >= curOff + viewportRect.rows) {
          scrollApi.scrollTo(Math.max(0, entryIdx - viewportRect.rows + 1))
        }
      }
    }

    let latestScrollApi: { offset: () => number; scrollTo: (n: number) => void } = {
      offset: () => 0,
      scrollTo: () => {},
    }

    // Focusable keyboard controller for the Activity list
    frame.focusables.push({
      id: focusId,
      trapped: frame.trapDepth > 0,
      keys: (k: Key) => {
        if (k.name === "up" || (k.name === "char" && !k.ctrl && !k.alt && k.text === "k")) {
          moveSelection(-1, latestScrollApi)
          return true
        }
        if (k.name === "down" || (k.name === "char" && !k.ctrl && !k.alt && k.text === "j")) {
          moveSelection(1, latestScrollApi)
          return true
        }
        if (k.name === "pageup") {
          moveSelection(-Math.max(3, viewportRect.rows - 2), latestScrollApi)
          return true
        }
        if (k.name === "pagedown") {
          moveSelection(Math.max(3, viewportRect.rows - 2), latestScrollApi)
          return true
        }
        if (k.name === "home") {
          moveSelection(-selectable.length, latestScrollApi)
          return true
        }
        if (k.name === "end") {
          moveSelection(selectable.length, latestScrollApi)
          return true
        }
        if (k.name === "char" && !k.ctrl && !k.alt && k.text === " " && activeEntry) {
          if (activeEntry.entryType === "rail" && activeEntry.row?.collapsible) {
            toggleActivityExpand(surface, activeEntry.row.id)
            return true
          }
          if (activeEntry.entryType === "child" && activeEntry.parentId) {
            toggleActivityExpand(surface, activeEntry.parentId)
            surface.highlightedId = activeEntry.parentId
            return true
          }
        }
        if (k.name === "enter" && activeEntry) {
          openActivityEntry(store, surface, activeEntry)
          return true
        }
        if (k.name === "char" && !k.ctrl && !k.alt) {
          if (k.text === "v") {
            const nextMode = cycleActivityViewMode(surface)
            store.setToast(`Activity view: ${nextMode}`, "info", 1400)
            return true
          }
          if (k.text === "e") {
            const expanded = toggleActivityExpandAll(surface)
            store.setToast(expanded ? "Expanded all groups" : "Collapsed all groups", "info", 1400)
            return true
          }
        }
        return false
      },
    })

    // Ensure Activity list claims default focus when nothing else is focused
    if (frame.focused === "" && !ctx.filterFocused) {
      frame.focused = focusId
    }

    ScrollArea.Root(
      frame,
      {
        id: `activity-scroll-${surface.id}`,
        label: `${surface.title} activity`,
        total: entries.length,
        stickToEnd: surface.stickToEnd,
      },
      (area) =>
        ScrollArea.Viewport(area, viewportRect, (vp) => {
          latestScrollApi = vp.api
          const offset = vp.api.offset()

          for (let rowIdx = 0; rowIdx < vp.rect.rows && offset + rowIdx < entries.length; rowIdx++) {
            const entry = entries[offset + rowIdx]!
            const y = vp.rect.y + rowIdx
            const isHighlighted = entry.selectable && entry.id === surface.highlightedId
            const rowBg: `#${string}` | undefined = isHighlighted ? HIGHLIGHT_BG : undefined

            if (isHighlighted) {
              paint(frame, { x: vp.rect.x, y, columns: vp.rect.columns, rows: 1 }, { bg: HIGHLIGHT_BG })
            }

            if (entry.entryType === "file" && entry.file) {
              drawFileEntryRow(frame, vp.rect, y, entry.file, isHighlighted, rowBg)
            } else if (entry.entryType === "spacer") {
              drawSpacerRow(frame, vp.rect, y, entry.activeLanes)
            } else if (entry.entryType === "phase" && entry.row) {
              drawPhaseHeaderRow(frame, vp.rect, y, entry.row)
            } else if (entry.entryType === "rail" && entry.row) {
              const isExpanded = surface.expandedIds.includes(entry.row.id)
              drawRailRow(frame, vp.rect, y, entry.row, isExpanded, isHighlighted, rowBg)
            } else if (entry.entryType === "child" && entry.child) {
              drawChildRow(frame, vp.rect, y, entry, isHighlighted, rowBg)
            } else if (entry.entryType === "detail" && entry.detailLine !== undefined) {
              drawDetailRow(frame, vp.rect, y, entry)
            }

            // Mouse click to select / toggle expand / open
            if (frame.mouse && entry.selectable) {
              frame.regions.push({
                rect: { x: vp.rect.x, y, columns: vp.rect.columns, rows: 1 },
                owner: focusId,
                trapped: frame.trapDepth > 0,
                mouse: null,
                press: () => {
                  const wasSelected = surface.highlightedId === entry.id
                  surface.highlightedId = entry.id
                  surface.stickToEnd = false
                  if (wasSelected) {
                    openActivityEntry(store, surface, entry)
                  }
                  store.notify()
                },
              })
            }
          }
        }),
    )
  }

  if (ctx.filterFocused) {
    renderFilter()
    renderList()
  } else {
    renderList()
    renderFilter()
  }

  // 4. Compact Inspector Strip
  if (showInspector && inspectorArea && activeEntry) {
    drawInspectorStrip(frame, inspectorArea, activeEntry, ctx.rule)
  }

  // 5. Notes Strip
  if (noteArea && notesRows > 0) {
    ctx.drawNotesStrip(frame, noteArea, surface)
  }
}

function phaseDotColor(phase: string): `#${string}` {
  switch (phase.trim().toUpperCase()) {
    case "EXPLORE":
    case "PLAN":
      return "#7dcfff"
    case "VERIFY":
    case "TEST":
      return "#5fd787"
    case "FIX":
      return "#f5a623"
    case "SHIP":
      return "#bb9af7"
    default:
      return "#7aa2ff"
  }
}

function drawRailPrefix(
  frame: Frame,
  rect: Rect,
  y: number,
  lane: number,
  activeLanes: number[],
  rowType: ActivityRailRow["rowType"] | "child" | "detail" | "spacer",
  nodeGlyph: string,
  nodeStyle: StyleInput,
  railCols: number,
  bg?: `#${string}`,
): number {
  const activeSet = new Set(activeLanes)
  const lanesCount = Math.max(1, Math.floor(railCols / 2))
  let x = rect.x

  if (rowType === "branch_start" && lane > 0) {
    // Draw main rail branching right into the subagent lane (`├─╮` or `├─┬─╮`)
    const bColor = laneColor(lane)
    for (let l = 0; l < lanesCount; l++) {
      if (l === 0) {
        text(frame, x, y, "├─", bg ? { fg: bColor, bg } : { fg: bColor }, rect)
      } else if (l < lane) {
        const ch = activeSet.has(l) ? "┼─" : "──"
        text(frame, x, y, ch, bg ? { fg: bColor, bg } : { fg: bColor }, rect)
      } else if (l === lane) {
        text(frame, x, y, "╮ ", bg ? { fg: bColor, bg, bold: true } : { fg: bColor, bold: true }, rect)
      } else if (activeSet.has(l)) {
        text(frame, x, y, "│ ", bg ? { fg: laneColor(l), bg } : { fg: laneColor(l) }, rect)
      } else {
        text(frame, x, y, "  ", bg ? { bg } : 0, rect)
      }
      x += 2
    }
    return x
  }

  if (rowType === "branch_end" && lane > 0) {
    // Merge subagent lane back into main rail (`├─╯`)
    const bColor = laneColor(lane)
    for (let l = 0; l < lanesCount; l++) {
      if (l === 0) {
        text(frame, x, y, "├─", bg ? { fg: bColor, bg } : { fg: bColor }, rect)
      } else if (l < lane) {
        const ch = activeSet.has(l) ? "┼─" : "──"
        text(frame, x, y, ch, bg ? { fg: bColor, bg } : { fg: bColor }, rect)
      } else if (l === lane) {
        text(frame, x, y, "╯ ", bg ? { fg: bColor, bg, bold: true } : { fg: bColor, bold: true }, rect)
      } else if (activeSet.has(l)) {
        text(frame, x, y, "│ ", bg ? { fg: laneColor(l), bg } : { fg: laneColor(l) }, rect)
      } else {
        text(frame, x, y, "  ", bg ? { bg } : 0, rect)
      }
      x += 2
    }
    return x
  }

  for (let l = 0; l < lanesCount; l++) {
    if (rowType === "phase" && l === 0) {
      text(frame, x, y, `${nodeGlyph} `, nodeStyle, rect)
    } else if (activeSet.has(l) || l === 0) {
      const col = l === 0 ? (rowType === "spacer" ? "#3b455d" : "#505d7a") : laneColor(l)
      text(frame, x, y, "│ ", bg ? { fg: col as `#${string}`, bg } : { fg: col as `#${string}` }, rect)
    } else {
      text(frame, x, y, "  ", bg ? { bg } : 0, rect)
    }
    x += 2
  }
  return x
}

function rowRailCols(activeLanes: number[], lane: number): number {
  const maxActive = Math.max(lane, ...activeLanes)
  return Math.min(4, maxActive + 1) * 2
}

function drawSpacerRow(frame: Frame, rect: Rect, y: number, activeLanes: number[]): void {
  drawRailPrefix(frame, rect, y, 0, activeLanes, "spacer", "│", frame.theme.border, rowRailCols(activeLanes, 0))
}

function drawPhaseHeaderRow(frame: Frame, rect: Rect, y: number, row: ActivityRailRow): void {
  const dotColor = phaseDotColor(row.phase)
  const x = drawRailPrefix(
    frame,
    rect,
    y,
    0,
    row.activeLanes,
    "phase",
    "●",
    { fg: dotColor, bold: true },
    rowRailCols(row.activeLanes, 0),
  )
  const clock = formatClock(row.ts)
  const clockW = widthOf(clock)
  const maxLabelW = Math.max(8, rect.x + rect.columns - x - clockW - 2)
  text(frame, x, y, truncate(row.title, maxLabelW), { fg: "#e6edf7", bold: true }, rect)

  if (rect.columns > clockW + 10) {
    text(frame, rect.x + rect.columns - clockW - 1, y, clock, frame.theme.muted, rect)
  }
}

function nodeAppearance(row: ActivityRailRow, bg?: `#${string}`): { glyph: string; style: StyleInput } {
  if (row.status === "running") {
    return { glyph: "◎", style: bg ? { fg: "#f5a623", bg, bold: true } : { fg: "#f5a623", bold: true } }
  }
  if (row.status === "error" || row.kind === "error") {
    return { glyph: "✕", style: bg ? { fg: "#ff7a90", bg, bold: true } : { fg: "#ff7a90", bold: true } }
  }
  if (row.kind === "test" || row.kind === "git") {
    return { glyph: "✓", style: bg ? { fg: "#5fd787", bg, bold: true } : { fg: "#5fd787", bold: true } }
  }
  if (row.kind === "note") {
    return { glyph: "▪", style: bg ? { fg: "#7dcfff", bg, bold: true } : { fg: "#7dcfff", bold: true } }
  }
  if (row.kind === "edit" || row.kind === "milestone") {
    const color = row.lane > 0 ? laneColor(row.lane) : "#7aa2ff"
    return { glyph: "◆", style: bg ? { fg: color, bg, bold: true } : { fg: color, bold: true } }
  }
  if (row.kind === "subagent") {
    const color = laneColor(row.lane)
    return { glyph: "●", style: bg ? { fg: color, bg, bold: true } : { fg: color, bold: true } }
  }
  const color = row.lane > 0 ? laneColor(row.lane) : "#8b93a6"
  return { glyph: "◇", style: bg ? { fg: color, bg } : { fg: color } }
}

function drawRailRow(
  frame: Frame,
  rect: Rect,
  y: number,
  row: ActivityRailRow,
  isExpanded: boolean,
  isHighlighted: boolean,
  bg?: `#${string}`,
): void {
  const { glyph, style } = nodeAppearance(row, bg)
  const cols = rowRailCols(row.activeLanes, row.lane)
  let x = drawRailPrefix(frame, rect, y, row.lane, row.activeLanes, row.rowType, glyph, style, cols, bg)
  const rightEdge = rect.x + rect.columns - 1

  // Compact single-column glyph: multi-item groups show a colored disclosure triangle (▸/▾) right
  // in the glyph slot so titles align crisply at col 4 with zero wasted horizontal holes.
  if (row.rowType === "branch_end") {
    const sym = row.status === "error" ? "✕ " : "✓ "
    const symFg: `#${string}` = row.status === "error" ? "#ff7a90" : "#5fd787"
    x = text(frame, x, y, sym, bg ? { fg: symFg, bg, bold: true } : { fg: symFg, bold: true }, rect)
  } else if (row.children.length > 1) {
    const caret = isExpanded ? "▾ " : "▸ "
    x = text(frame, x, y, caret, style, rect)
  } else {
    x = text(frame, x, y, `${glyph} `, style, rect)
  }

  // Branch label tag on branch_start
  let displayTitle = row.title
  if (row.rowType === "branch_start" && row.branchLabel) {
    const tag = "subagent · "
    x = text(frame, x, y, tag, bg ? { fg: laneColor(row.lane), bg, bold: true } : { fg: laneColor(row.lane), bold: true }, rect)
    displayTitle = row.branchLabel
  }

  // Primary row title
  const titleStyle: StyleInput =
    row.status === "error" || row.kind === "error"
      ? bg
        ? { fg: "#ff7a90", bg, bold: true }
        : { fg: "#ff7a90", bold: true }
      : isHighlighted
        ? { fg: "#e6edf7", bg: bg!, bold: true }
        : row.kind === "read" || row.kind === "command"
          ? { fg: "#b4bfd4" }
          : { fg: "#e6edf7" }

  const actualChipsW = row.artifacts.reduce((acc, c) => acc + widthOf(`[${c.label}]`) + 1, 0)
  const chipsBudget =
    actualChipsW > 0 && rightEdge - x > 24
      ? Math.min(actualChipsW + 1, Math.min(34, Math.floor((rightEdge - x) * 0.48)))
      : 0
  const maxTitleW = Math.max(8, rightEdge - x - chipsBudget - (row.subtitle ? widthOf(row.subtitle) + 2 : 0))
  x = text(frame, x, y, truncate(displayTitle, maxTitleW), titleStyle, rect)

  // Subtitle diff delta (e.g. +94 -21 on "Updated 5 files")
  if (row.subtitle && x + widthOf(row.subtitle) + 2 < rightEdge) {
    x = text(frame, x, y, " ", bg ? { bg } : 0, rect)
    for (const part of row.subtitle.split(" ")) {
      const fg: `#${string}` = part.startsWith("+") ? "#5fd787" : part.startsWith("-") ? "#ff7a90" : "#8b93a6"
      x = text(frame, x, y, `${part} `, bg ? { fg, bg } : { fg }, rect)
    }
  }

  // Inline artifact chips (gracefully fit within remaining width)
  if (row.artifacts.length > 0 && x + 4 < rightEdge) {
    x = text(frame, x, y, " ", bg ? { bg } : 0, rect)
    for (let i = 0; i < row.artifacts.length; i++) {
      const chip = row.artifacts[i]!
      const chipText = `[${chip.label}]`
      const w = widthOf(chipText)
      const remainingAfter = row.artifacts.length - i - 1
      const reserveMore = remainingAfter > 0 ? widthOf(` +${remainingAfter}`) : 0
      if (x + w + reserveMore > rightEdge) {
        const remaining = row.artifacts.length - i
        const more = `+${remaining}`
        if (x + widthOf(more) <= rightEdge) {
          text(frame, x, y, more, bg ? { fg: "#8b93a6", bg } : frame.theme.muted, rect)
        }
        break
      }
      x = text(frame, x, y, chipText, artifactToneStyle(chip.tone, bg), rect)
      if (x + 1 < rightEdge) {
        x = text(frame, x, y, " ", bg ? { bg } : 0, rect)
      }
    }
  }
}

function drawChildRow(
  frame: Frame,
  rect: Rect,
  y: number,
  entry: ActivityDisplayEntry,
  isHighlighted: boolean,
  bg?: `#${string}`,
): void {
  const child = entry.child!
  const cols = rowRailCols(entry.activeLanes, entry.lane)
  let x = drawRailPrefix(frame, rect, y, entry.lane, entry.activeLanes, "child", "│", frame.theme.border, cols, bg)
  x = text(frame, x, y, "  ", bg ? { bg } : 0, rect)
  const branchGlyph = entry.isLastChild ? "└─ " : "├─ "
  x = text(frame, x, y, branchGlyph, bg ? { fg: "#505d7a", bg } : { fg: "#505d7a" }, rect)

  const rightEdge = rect.x + rect.columns - 1
  const delta = formatDiffDelta(child.added, child.removed)
  const countTag = (child.count ?? 1) > 1 ? ` ×${child.count}` : ""
  const rightMeta = `${delta}${countTag}`.trim()
  const metaW = rightMeta ? widthOf(rightMeta) + 2 : 0

  const label = child.displayPath || child.title
  const labelStyle: StyleInput = isHighlighted
    ? { fg: "#e6edf7", bg: bg!, bold: true }
    : child.kind === "edit"
      ? { fg: "#7dcfff" }
      : { fg: "#b4bfd4" }
  text(frame, x, y, truncate(label, Math.max(6, rightEdge - x - metaW)), labelStyle, rect)

  if (rightMeta && rightEdge - metaW > x + 4) {
    let mx = rightEdge - widthOf(rightMeta)
    const toks = rightMeta.split(" ")
    for (let ti = 0; ti < toks.length; ti++) {
      if (ti > 0) mx = text(frame, mx, y, " ", bg ? { bg } : 0, rect)
      const tok = toks[ti]!
      const fg: `#${string}` = tok.startsWith("+") ? "#5fd787" : tok.startsWith("-") ? "#ff7a90" : "#8b93a6"
      mx = text(frame, mx, y, tok, bg ? { fg, bg } : { fg }, rect)
    }
  }
}

function drawDetailRow(
  frame: Frame,
  rect: Rect,
  y: number,
  entry: ActivityDisplayEntry,
): void {
  const cols = rowRailCols(entry.activeLanes, entry.lane)
  let x = drawRailPrefix(frame, rect, y, entry.lane, entry.activeLanes, "detail", "│", frame.theme.border, cols)
  x = text(frame, x, y, "  ", 0, rect)
  const style: StyleInput =
    entry.detailTone === "error"
      ? frame.theme.destructive
      : entry.detailTone === "code"
        ? frame.theme.code
        : frame.theme.muted
  text(frame, x, y, truncate(entry.detailLine ?? "", Math.max(6, rect.x + rect.columns - x)), style, rect)
}

function drawFileEntryRow(
  frame: Frame,
  rect: Rect,
  y: number,
  file: ActivityFileEntry,
  isHighlighted: boolean,
  bg?: `#${string}`,
): void {
  const badge = file.action === "created" ? "A" : file.action === "edited" ? "M" : "R"
  const badgeFg: `#${string}` =
    file.action === "created" ? "#5fd787" : file.action === "edited" ? "#f5a623" : "#8b93a6"
  let x = text(frame, rect.x, y, ` ${badge} `, bg ? { fg: badgeFg, bg, bold: true } : { fg: badgeFg, bold: true }, rect)

  const rightEdge = rect.x + rect.columns - 1
  const delta = formatDiffDelta(file.added, file.removed)
  const countStr = file.edits > 1 ? `×${file.edits}` : file.edits === 0 && file.reads > 1 ? `${file.reads}r` : ""
  const phaseStr = file.lastPhase ? file.lastPhase : ""
  const metaParts = [delta, countStr, phaseStr].filter(Boolean)
  const metaText = metaParts.join("  ")
  const metaW = metaText ? widthOf(metaText) + 2 : 0

  const pathStyle: StyleInput = isHighlighted
    ? { fg: "#e6edf7", bg: bg!, bold: true }
    : file.edits > 0
      ? { fg: "#e6edf7" }
      : frame.theme.muted
  text(frame, x, y, truncate(file.displayPath, Math.max(8, rightEdge - x - metaW)), pathStyle, rect)

  if (metaText && rightEdge - metaW > x + 6) {
    let mx = rightEdge - widthOf(metaText)
    for (let i = 0; i < metaParts.length; i++) {
      if (i > 0) mx = text(frame, mx, y, "  ", bg ? { bg } : 0, rect)
      const part = metaParts[i]!
      if (part === delta) {
        const toks = part.split(" ")
        for (let ti = 0; ti < toks.length; ti++) {
          if (ti > 0) mx = text(frame, mx, y, " ", bg ? { bg } : 0, rect)
          const tok = toks[ti]!
          const fg: `#${string}` = tok.startsWith("+") ? "#5fd787" : tok.startsWith("-") ? "#ff7a90" : "#8b93a6"
          mx = text(frame, mx, y, tok, bg ? { fg, bg } : { fg }, rect)
        }
      } else {
        mx = text(frame, mx, y, part, bg ? { fg: "#8b93a6", bg } : frame.theme.muted, rect)
      }
    }
  }
}

function drawInspectorStrip(
  frame: Frame,
  rect: Rect,
  entry: ActivityDisplayEntry,
  rule: (frame: Frame, y: number, rect: Rect) => void,
): void {
  if (rect.rows < 2) return
  rule(frame, rect.y, rect)

  const availW = Math.max(8, rect.columns - 4)
  const maxBodyLines = Math.max(1, rect.rows - 1)
  let header = "Detail"
  const lines: { text: string; style: StyleInput }[] = []

  const pushWrapped = (raw: string, style: StyleInput, maxLines = 2) => {
    const wrapped = wrap(raw.replace(/\s+/g, " ").trim(), availW).slice(0, maxLines)
    for (const l of wrapped) {
      lines.push({ text: l, style })
    }
  }

  if (entry.entryType === "file" && entry.file) {
    const f = entry.file
    header = `${basename(f.path)} · ${f.action}`
    const stats = [
      f.edits > 0 ? `${f.edits} edit${f.edits === 1 ? "" : "s"}` : "",
      f.reads > 0 ? `${f.reads} read${f.reads === 1 ? "" : "s"}` : "",
      formatDiffDelta(f.added, f.removed),
      f.lastLine !== undefined ? `L${f.lastLine}${f.lastEndLine && f.lastEndLine !== f.lastLine ? `-${f.lastEndLine}` : ""}` : "",
    ]
      .filter(Boolean)
      .join(" · ")
    pushWrapped(f.path, frame.theme.code, 2)
    lines.push({ text: `${stats || "touched"} · Enter open file · d diff · n quote`, style: frame.theme.muted })
  } else if (entry.entryType === "child" && entry.child) {
    const c = entry.child
    header = c.displayPath || c.title
    if (c.path) pushWrapped(c.path, frame.theme.code, 2)
    if (c.command) pushWrapped(`$ ${c.command}`, frame.theme.code, 2)
    if (c.detail) pushWrapped(c.detail, frame.theme.muted, 2)
    lines.push({
      text: c.path
        ? "Enter open file · d diff · Space collapse group · n quote"
        : "Enter open full · Space collapse group · n quote",
      style: frame.theme.muted,
    })
  } else if (entry.row) {
    const r = entry.row
    const meta = [r.phase, formatClock(r.ts), r.durationMs ? formatDuration(r.durationMs) : ""].filter(Boolean).join(" · ")
    const maxTitleInHeader = Math.max(12, rect.columns - widthOf(meta) - 8)
    header = `${truncate(r.title, maxTitleInHeader)} (${meta})`

    const contentBudget = Math.max(1, maxBodyLines - 1)
    if (r.children.length > 1) {
      for (const c of r.children.slice(0, contentBudget)) {
        const d = formatDiffDelta(c.added, c.removed)
        const name = c.displayPath || c.title
        lines.push({
          text: d ? `• ${name} (${d})` : `• ${name}`,
          style: c.path ? frame.theme.code : frame.theme.muted,
        })
      }
      if (r.children.length > contentBudget && lines.length > 0) {
        lines[lines.length - 1] = {
          text: `${lines[lines.length - 1]!.text}  (+${r.children.length - contentBudget} more)`,
          style: frame.theme.muted,
        }
      }
    } else {
      const cmd = r.command ?? r.children[0]?.command
      const det = r.detail ?? r.children[0]?.detail
      if (cmd) {
        const exitStr = r.exitCode !== undefined ? `  [exit ${r.exitCode}]` : ""
        pushWrapped(`$ ${cmd}${exitStr}`, frame.theme.code, det ? Math.min(2, contentBudget) : contentBudget)
      }
      if (det && lines.length < contentBudget) {
        const detLines = det.trim().split(/\r?\n/)
        const remaining = contentBudget - lines.length
        for (const l of detLines.slice(0, remaining)) {
          pushWrapped(
            l,
            r.status === "error" || r.kind === "error" ? frame.theme.destructive : frame.theme.muted,
            1,
          )
        }
      } else if (!cmd && r.path) {
        pushWrapped(r.path, frame.theme.code, contentBudget)
      }
    }

    const actionHint =
      r.children.length > 1
        ? "Space expand list · Enter expand · n quote"
        : r.path
          ? "Enter open file · d diff · n quote"
          : "Space expand inline · Enter open full · n quote"
    const trimmed = lines.slice(0, contentBudget)
    trimmed.push({ text: actionHint, style: frame.theme.muted })
    lines.length = 0
    lines.push(...trimmed)
  }

  text(frame, rect.x + 1, rect.y, ` ${truncate(header, Math.max(10, rect.columns - 4))} `, frame.theme.primary, rect)
  const visible = lines.slice(0, maxBodyLines)
  for (let i = 0; i < visible.length; i++) {
    const l = visible[i]!
    text(frame, rect.x + 2, rect.y + 1 + i, truncate(l.text, availW), l.style, rect)
  }
}
