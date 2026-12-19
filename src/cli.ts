#!/usr/bin/env node
import type { JsonPatch, Spec } from "@json-render/core"
import { existsSync, readFileSync, realpathSync, unlinkSync } from "node:fs"
import { basename, extname, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import type { runApp } from "tui"
import type { createAgent } from "tui/agent"
import {
  type ActivityEvent,
  type ActivityKind,
  type ActivityStatus,
  activitySpoolPathFor,
  appendActivitySpool,
  clearActivityAutoOpen,
  createDemoActivityEvents,
  hasHookActivityInSpool,
  readActivitySpool,
} from "./activity.ts"
import type { HookTargetId } from "./hooks.ts"
import { type IpcRequestContext, sendIpc, socketPathFor, startIpcServer } from "./ipc.ts"
import { detectCallerOrigin, inspectSessionDiagnostics, resolveSessionKey } from "./multiplexer.ts"
import type { WorkspaceStore } from "./state.ts"
import { checkForUpdate, getCachedUpdateInfo, readCurrentVersion, runUpdateCommand } from "./update.ts"
import type {
  AskMode,
  ChartSeriesDef,
  IpcRequest,
  IpcResponse,
  PresentAppInput,
  PresentAskInput,
  PresentInput,
  PresentUiInput,
  SurfaceOrigin,
  TableColumnDef,
} from "./types.ts"

const HELP_TEXT = `bypane — 2 ms terminal companion pane for coding agents

Usage:
  bypane [--session <id>] [--demo]               Start the live TUI pane
  bypane setup [--yes] [--no-hooks]              Interactive setup wizard (skills, layout, MCP, hooks)
  bypane skill <setup|show|status|remove>        Manage the bypane agent skill
  bypane mcp [setup|status|remove] [--session]   Start stdio MCP server, or manage agent MCP registration
  bypane hooks <setup|status|remove|auto-open>   Manage zero-token Activity Log hooks & auto-open toggle
  bypane activity [title] [--kind <k>] [--open]  Open Activity rail, or push an agent milestone/phase/note
  bypane show <file[:start[-end]]> [flags]       Show Markdown, code, image, or binary QuickLook
  bypane diff [path] [--base HEAD|staged]        Show unified git diff (or piped stdin diff)
  bypane md [text] [--title <t>] [--id <id>]     Show Markdown (arg or stdin; --reset-checklist)
  bypane table [file] [--title <t>] [--id <id>]  Show JSON/CSV/TSV table (file or stdin)
  bypane chart --series name:1,2,3 [flags]       Show braille chart (flags or JSON stdin)
  bypane log [--title <t>] [--id <id>] [--append] Stream lines live from stdin into a log surface
  bypane ask --prompt <q> [flags]                Ask human a gated decision (--timeout <ms>)
  bypane ui [spec.json] [--wait] [flags]         Render a @json-render/tui spec, patches, or statePatch (--timeout <ms>)
  bypane app [file.ts] [--code <ts>] [flags]     Run a custom tui-sdk app (--timeout <ms>)
  bypane list | state [id] | close [id] | demo   Inspect or manage active workspace
  bypane status | doctor [--json]                Show resolved host, session, socket, and origin status
  bypane update [--check] [--global]             Check for updates or upgrade @bypane/cli (+ sync skills)

Global flags:
  --session, -s <name>   Override workspace session key (default: phux session, Herdr/Rex/tmux window, Ghostty tab, or cwd hash)
  --no-dock              Do not auto-split a phux/Herdr/Rex/tmux/Ghostty pane when bypane isn't running
  --version, -v          Show installed bypane version
  --help, -h             Show this help
`

interface ParsedArgs {
  command: string
  positionals: string[]
  flags: Record<string, string | boolean | string[]>
}

function parseArgv(argv: string[]): ParsedArgs {
  const flags: Record<string, string | boolean | string[]> = {}
  const rest: string[] = []
  const multiFlags = new Set(["option", "series"])

  const setFlag = (key: string, val: string | boolean) => {
    if (multiFlags.has(key)) {
      const prev = flags[key]
      const list = Array.isArray(prev) ? prev : prev ? [String(prev)] : []
      list.push(String(val))
      flags[key] = list
    } else {
      flags[key] = val
    }
  }

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!
    if (arg === "--") {
      rest.push(...argv.slice(i + 1))
      break
    }
    if (arg.startsWith("--")) {
      const eq = arg.indexOf("=")
      if (eq >= 0) {
        setFlag(arg.slice(2, eq), arg.slice(eq + 1))
      } else {
        const key = arg.slice(2)
        const next = argv[i + 1]
        const isBoolFlag =
          key === "demo" ||
          key === "help" ||
          key === "version" ||
          key === "yes" ||
          key === "force" ||
          key === "append" ||
          key === "wait" ||
          key === "no-wait" ||
          key === "no-dock" ||
          key === "no-focus" ||
          key === "no-install" ||
          key === "no-hooks" ||
          key === "open" ||
          key === "dock" ||
          key === "reset" ||
          key === "reset-checklist" ||
          key === "check" ||
          key === "global" ||
          key === "enable" ||
          key === "disable" ||
          key === "on" ||
          key === "off" ||
          key === "json" ||
          key === "raw"
        if (!isBoolFlag && next !== undefined && !next.startsWith("-")) {
          setFlag(key, next)
          i++
        } else {
          setFlag(key, true)
        }
      }
    } else if (arg.startsWith("-") && arg.length === 2) {
      const short = arg[1]!
      const map: Record<string, string> = {
        s: "session",
        t: "title",
        h: "help",
        v: "version",
        y: "yes",
        m: "mode",
        p: "prompt",
        o: "option",
        u: "unit",
      }
      const key = map[short] ?? short
      const next = argv[i + 1]
      if (key !== "help" && key !== "yes" && key !== "version" && next !== undefined && !next.startsWith("-")) {
        setFlag(key, next)
        i++
      } else {
        setFlag(key, true)
      }
    } else {
      rest.push(arg)
    }
  }

  const knownCommands = new Set([
    "setup",
    "skill",
    "mcp",
    "hooks",
    "hook",
    "activity",
    "show",
    "diff",
    "md",
    "markdown",
    "table",
    "chart",
    "log",
    "ask",
    "ui",
    "app",
    "list",
    "state",
    "close",
    "snapshot",
    "status",
    "doctor",
    "update",
    "demo",
    "help",
  ])
  const first = rest[0]
  if (first && knownCommands.has(first)) {
    return { command: first, positionals: rest.slice(1), flags }
  }
  return { command: "tui", positionals: rest, flags }
}

function strFlag(flags: ParsedArgs["flags"], key: string): string | undefined {
  const v = flags[key]
  return typeof v === "string" ? v : undefined
}

function listFlag(flags: ParsedArgs["flags"], key: string): string[] {
  const v = flags[key]
  if (Array.isArray(v)) return v
  if (typeof v === "string") return [v]
  return []
}

async function readStdinAll(): Promise<string> {
  if (process.stdin.isTTY) return ""
  const chunks: Buffer[] = []
  for await (const chunk of process.stdin) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk))
  }
  return Buffer.concat(chunks).toString("utf8")
}

export interface StreamLogOptions {
  session: string
  reqId: string
  id?: string
  title: string
  append: boolean
  origin?: SurfaceOrigin
  focus?: boolean
  autoDock: boolean
  fallbackLines?: string[]
  batchMs?: number
}

/**
 * Streams lines from a readable stream into a `bypane` log surface:
 * flushes the first complete line immediately, batches subsequent lines via `append_log`,
 * and flushes any trailing partial line at EOF.
 */
export function streamReadableToLog(
  input: NodeJS.ReadableStream,
  opts: StreamLogOptions,
): Promise<{ id: string; kind: "log"; title: string; lineCount: number; streamedLines: number }> {
  return new Promise((resolvePromise, rejectPromise) => {
    const decoder = new TextDecoder()
    const batchMs = opts.batchMs ?? 50
    let remainder = ""
    let pending: string[] = []
    let flushTimer: ReturnType<typeof setTimeout> | null = null
    let created = false
    let started = false
    let surfaceId = opts.id
    let lineCount = 0
    let streamedLines = 0
    let chunkIdx = 0
    let chain: Promise<void> = Promise.resolve()
    let failed: Error | null = null

    const recordError = (err: unknown) => {
      if (!failed) failed = err instanceof Error ? err : new Error(String(err))
    }

    const flush = () => {
      if (flushTimer) {
        clearTimeout(flushTimer)
        flushTimer = null
      }
      if (pending.length === 0 || failed) return
      const batch = pending
      pending = []
      streamedLines += batch.length
      chain = chain.then(async () => {
        if (failed) return
        if (!created) {
          const res = await sendIpc(
            opts.session,
            {
              id: opts.reqId,
              op: "present",
              payload: {
                id: surfaceId,
                kind: "log",
                title: opts.title,
                lines: batch,
                append: opts.append,
                origin: opts.origin,
                focus: opts.focus,
              },
            },
            { autoDock: opts.autoDock },
          )
          if (!res.ok) throw new Error(res.error || "bypane log failed")
          const data = (res.data ?? {}) as { id?: string; lineCount?: number }
          if (typeof data.id === "string" && data.id) surfaceId = data.id
          if (typeof data.lineCount === "number") lineCount = data.lineCount
          created = true
        } else {
          const res = await sendIpc(
            opts.session,
            {
              id: `${opts.reqId}-${++chunkIdx}`,
              op: "append_log",
              surfaceId: surfaceId!,
              lines: batch,
            },
            { autoDock: false },
          )
          if (!res.ok) throw new Error(res.error || "bypane append_log failed")
          const data = (res.data ?? {}) as { lineCount?: number }
          if (typeof data.lineCount === "number") lineCount = data.lineCount
        }
      }).catch(recordError)
    }

    input.on("data", (chunk: Buffer | Uint8Array | string) => {
      if (failed) return
      const text = typeof chunk === "string" ? chunk : decoder.decode(chunk, { stream: true })
      const parts = (remainder + text).split(/\r?\n/)
      remainder = parts.pop() ?? ""
      if (parts.length > 0) {
        for (const line of parts) pending.push(line)
        if (!started || pending.length >= 200) {
          started = true
          flush()
        } else if (!flushTimer) {
          flushTimer = setTimeout(flush, batchMs)
        }
      }
    })

    input.on("error", (err) => {
      if (flushTimer) clearTimeout(flushTimer)
      rejectPromise(err)
    })

    input.on("end", () => {
      remainder += decoder.decode()
      if (remainder.length > 0) {
        pending.push(remainder)
        remainder = ""
      }
      flush()
      void chain.then(async () => {
        if (failed) {
          rejectPromise(failed)
          return
        }
        if (!created) {
          const lines = opts.fallbackLines ?? []
          const res = await sendIpc(
            opts.session,
            {
              id: opts.reqId,
              op: "present",
              payload: {
                id: surfaceId,
                kind: "log",
                title: opts.title,
                lines,
                append: opts.append,
                origin: opts.origin,
                focus: opts.focus,
              },
            },
            { autoDock: opts.autoDock },
          )
          if (!res.ok) {
            rejectPromise(new Error(res.error || "bypane log failed"))
            return
          }
          const data = (res.data ?? {}) as { id?: string; lineCount?: number }
          if (typeof data.id === "string" && data.id) surfaceId = data.id
          if (typeof data.lineCount === "number") lineCount = data.lineCount
          streamedLines = lines.length
        }
        resolvePromise({
          id: surfaceId ?? "",
          kind: "log",
          title: opts.title,
          lineCount,
          streamedLines,
        })
      }, rejectPromise)
    })
  })
}

function parseFileTarget(spec: string): { path: string; start?: number; end?: number } {
  const match = /^(.*):(\d+)(?:-(\d+))?$/.exec(spec)
  if (!match) return { path: spec }
  const start = Number(match[2])
  const end = match[3] ? Number(match[3]) : start
  return { path: match[1]!, start, end }
}

function parseDelimited(raw: string, sep: string): { columns: TableColumnDef[]; rows: string[][] } {
  const lines = raw
    .split(/\r?\n/)
    .map((l) => l.trimEnd())
    .filter((l) => l.length > 0)
  if (lines.length === 0) return { columns: [], rows: [] }
  const splitLine = (line: string): string[] => {
    if (sep === "\t") return line.split("\t")
    const out: string[] = []
    let cur = ""
    let inQuotes = false
    for (let i = 0; i < line.length; i++) {
      const ch = line[i]!
      if (ch === '"') {
        if (inQuotes && line[i + 1] === '"') {
          cur += '"'
          i++
        } else {
          inQuotes = !inQuotes
        }
      } else if (ch === sep && !inQuotes) {
        out.push(cur.trim())
        cur = ""
      } else {
        cur += ch
      }
    }
    out.push(cur.trim())
    return out
  }
  const header = splitLine(lines[0]!)
  const columns = header.map((h, i) => ({ key: h || `col${i}`, label: h || `Col ${i + 1}` }))
  const rows = lines.slice(1).map(splitLine)
  return { columns, rows }
}

function parseTableInput(raw: string): { columns: TableColumnDef[]; rows: (string[] | Record<string, unknown>)[] } {
  const trimmed = raw.trim()
  if (!trimmed) return { columns: [], rows: [] }
  if (trimmed.startsWith("[") || trimmed.startsWith("{")) {
    try {
      const parsed = JSON.parse(trimmed) as unknown
      if (Array.isArray(parsed)) {
        if (parsed.length === 0) return { columns: [], rows: [] }
        if (Array.isArray(parsed[0])) {
          const header = (parsed[0] as unknown[]).map((v, i) => String(v ?? `col${i}`))
          return {
            columns: header.map((h) => ({ key: h, label: h })),
            rows: parsed.slice(1).map((r) => (Array.isArray(r) ? r.map((v) => String(v ?? "")) : [String(r)])),
          }
        }
        const keySet = new Set<string>()
        for (const item of parsed) {
          if (item && typeof item === "object" && !Array.isArray(item)) {
            for (const k of Object.keys(item as Record<string, unknown>)) keySet.add(k)
          }
        }
        const columns = [...keySet].map((k) => ({ key: k, label: k }))
        return { columns, rows: parsed as Record<string, unknown>[] }
      }
      if (parsed && typeof parsed === "object" && "columns" in parsed && "rows" in parsed) {
        const obj = parsed as { columns: (string | TableColumnDef)[]; rows: (string[] | Record<string, unknown>)[] }
        return {
          columns: obj.columns.map((c) => (typeof c === "string" ? { key: c, label: c } : c)),
          rows: obj.rows,
        }
      }
    } catch {
      // Fall through to TSV/CSV parser.
    }
  }
  const firstLine = trimmed.split(/\r?\n/)[0] ?? ""
  const sep = firstLine.includes("\t") ? "\t" : ","
  return parseDelimited(trimmed, sep)
}

export function createIpcHandler(
  store: WorkspaceStore,
  getAgentDriver: () => ReturnType<typeof createAgent> | null,
  redraw: () => void,
) {
  return async function handleIpc(req: IpcRequest, ctx?: IpcRequestContext): Promise<IpcResponse> {
    switch (req.op) {
      case "ping":
        return { id: req.id, ok: true, data: { session: store.session, surfaces: store.surfaces.length } }
      case "present": {
        const surface = store.present(req.payload)
        redraw()
        return { id: req.id, ok: true, data: store.serializeReceipt(surface) }
      }
      case "activity_event": {
        const surface = store.ingestActivity(req.events, {
          surfaceId: req.surfaceId,
          title: req.title,
          origin: req.origin,
          focus: req.focus,
          replace: req.replace,
        })
        redraw()
        return {
          id: req.id,
          ok: true,
          data: {
            ...store.serializeSurface(surface),
            ...store.activityInfo(),
          },
        }
      }
      case "append_log": {
        const updated = store.appendLog(req.surfaceId, req.lines)
        if (!updated) {
          return { id: req.id, ok: false, error: `Log surface "${req.surfaceId}" not found` }
        }
        redraw()
        return { id: req.id, ok: true, data: { id: updated.id, lineCount: updated.lines.length } }
      }
      case "ask_wait": {
        const surface = store.present(req.payload)
        redraw()
        const answer = await store.waitForAsk(surface.id, req.timeoutMs, {
          requestId: req.id,
          signal: ctx?.signal,
        })
        redraw()
        return { id: req.id, ok: true, data: { id: surface.id, requestId: req.id, answer } }
      }
      case "ui_wait": {
        const surface = store.present({ ...req.payload, wait: true })
        redraw()
        const submission = await store.waitForUi(surface.id, req.timeoutMs, {
          requestId: req.id,
          signal: ctx?.signal,
        })
        redraw()
        const latest = store.get(surface.id)
        return {
          id: req.id,
          ok: true,
          data: {
            id: surface.id,
            requestId: req.id,
            submission,
            state: latest && latest.kind === "ui" ? latest.state : {},
            notes: latest?.notes ?? [],
          },
        }
      }
      case "app_wait": {
        const surface = store.present({ ...req.payload, wait: true })
        redraw()
        const submission = await store.waitForApp(surface.id, req.timeoutMs, {
          requestId: req.id,
          signal: ctx?.signal,
        })
        redraw()
        const latest = store.get(surface.id)
        return {
          id: req.id,
          ok: true,
          data: {
            id: surface.id,
            requestId: req.id,
            submission,
            state: latest && latest.kind === "app" ? latest.state : {},
            notes: latest?.notes ?? [],
          },
        }
      }
      case "list":
        return { id: req.id, ok: true, data: { session: store.session, surfaces: store.listSummaries() } }
      case "get_state":
        return { id: req.id, ok: true, data: store.serializeState(req.surfaceId) }
      case "focus": {
        const ok = store.focus(req.surfaceId)
        redraw()
        return ok
          ? { id: req.id, ok: true, data: { activeId: store.activeId } }
          : { id: req.id, ok: false, error: `Surface "${req.surfaceId}" not found` }
      }
      case "close": {
        const ok = store.close(req.surfaceId)
        redraw()
        return ok
          ? { id: req.id, ok: true, data: { activeId: store.activeId } }
          : { id: req.id, ok: false, error: "Surface not found" }
      }
      case "snapshot": {
        const driver = getAgentDriver()
        if (!driver) return { id: req.id, ok: false, error: "Agent driver not initialized" }
        return { id: req.id, ok: true, data: driver.snapshot() }
      }
      case "act": {
        const driver = getAgentDriver()
        if (!driver) return { id: req.id, ok: false, error: "Agent driver not initialized" }
        const res = driver.act({ steps: req.steps })
        redraw()
        return { id: req.id, ok: res.ok, data: res, error: res.ok ? undefined : res.error }
      }
    }
  }
}

async function pushDemoToSession(
  session: string,
  origin: ReturnType<typeof detectCallerOrigin>,
  reqId: string,
  autoDock: boolean,
): Promise<void> {
  const [{ WorkspaceStore }, { loadDemoSurfaces }] = await Promise.all([import("./state.ts"), import("./demo.ts")])
  const tmp = new WorkspaceStore(session)
  loadDemoSurfaces(tmp)
  for (const s of tmp.surfaces) {
    let payload: PresentInput
    if (s.kind === "markdown") {
      payload = { id: s.id, kind: "markdown", title: s.title, content: s.content, origin, focus: s.id === "demo-plan" }
    } else if (s.kind === "file") {
      payload = {
        id: s.id,
        kind: "file",
        title: s.title,
        path: s.path,
        content: s.content,
        highlightStart: s.highlightStart,
        highlightEnd: s.highlightEnd,
        origin,
        focus: false,
      }
    } else if (s.kind === "image") {
      payload = { id: s.id, kind: "image", title: s.title, path: s.path, caption: s.caption, origin, focus: false }
    } else if (s.kind === "table") {
      payload = { id: s.id, kind: "table", title: s.title, columns: s.columns, rows: s.rows.map((r) => r.cells), origin, focus: false }
    } else if (s.kind === "chart") {
      payload = { id: s.id, kind: "chart", title: s.title, series: s.series, unit: s.unit, caption: s.caption, origin, focus: false }
    } else if (s.kind === "ask") {
      payload = {
        id: s.id,
        kind: "ask",
        title: s.title,
        mode: s.mode,
        prompt: s.prompt,
        context: s.context,
        options: s.options,
        defaultValue: s.defaultValue,
        origin,
        focus: false,
      }
    } else if (s.kind === "ui") {
      payload = {
        id: s.id,
        kind: "ui",
        title: s.title,
        spec: s.spec,
        state: s.state,
        wait: s.submission.status === "pending",
        origin,
        focus: false,
      }
    } else if (s.kind === "app") {
      payload = {
        id: s.id,
        kind: "app",
        title: s.title,
        path: s.entryPath,
        code: s.code,
        state: s.state,
        wait: s.submission.status === "pending",
        origin,
        focus: false,
      }
    } else if (s.kind === "activity") {
      payload = {
        id: s.id,
        kind: "activity",
        title: s.title,
        events: s.events,
        viewMode: s.viewMode,
        origin,
        focus: false,
      }
    } else {
      continue
    }
    await sendIpc(session, { id: `${reqId}-${s.id}`, op: "present", payload }, { autoDock })
  }
  process.stdout.write(`Loaded demo surfaces into bypane session "${session}".\n`)
}

async function isSessionAlive(session: string): Promise<boolean> {
  if (!existsSync(socketPathFor(session))) return false
  try {
    const res = await sendIpc(session, { id: "ping", op: "ping" }, { autoDock: false, timeoutMs: 250 })
    return res.ok
  } catch {
    return false
  }
}

async function runTuiMode(
  session: string,
  loadDemo: boolean,
  opts?: { ensureActivity?: boolean; activityTitle?: string; activityDemo?: boolean },
): Promise<void> {
  const [{ runApp }, { createAgent }, { WorkspaceStore }, { bypaneTheme, createBypaneUi }] = await Promise.all([
    import("tui"),
    import("tui/agent"),
    import("./state.ts"),
    import("./ui.ts"),
  ])
  const store = new WorkspaceStore(session)
  if (loadDemo) {
    const { loadDemoSurfaces } = await import("./demo.ts")
    loadDemoSurfaces(store)
  } else if (opts?.activityDemo) {
    store.ingestActivity(createDemoActivityEvents(), {
      title: opts.activityTitle || "Activity",
      focus: true,
      replace: true,
    })
  } else {
    const spooled = readActivitySpool(session)
    if (spooled.length > 0 || opts?.ensureActivity) {
      store.ingestActivity(spooled, { title: opts?.activityTitle || "Activity", focus: true })
    }
  }

  const sockPath = socketPathFor(session)
  let app: ReturnType<typeof runApp> | null = null
  let driver: ReturnType<typeof createAgent> | null = null

  const ui = createBypaneUi(store, sockPath, {
    onQuit: () => app?.stop(),
  })

  app = runApp({
    mouse: true,
    theme: bypaneTheme,
    view: ui.view,
    keys: ui.keys,
  })

  driver = createAgent(app, {
    allow: (step) => ui.allowAgentStep(step),
  })

  const unsub = store.subscribe(() => app?.redraw())
  const toastTimer = setInterval(() => {
    if (store.toast && store.toast.until <= Date.now()) {
      store.toast = null
      app?.redraw()
    }
  }, 400)

  const server = startIpcServer(
    session,
    createIpcHandler(
      store,
      () => driver,
      () => app?.redraw(),
    ),
  )

  const applyUpdateInfo = (info: { current: string; latest: string; updateAvailable: boolean; command: string } | null) => {
    if (!info || !info.updateAvailable) return
    const alreadyShown = store.updateNotice?.latest === info.latest
    store.setUpdateNotice({ current: info.current, latest: info.latest, command: info.command })
    if (!alreadyShown && !store.toast) {
      store.setToast(`Update available: ${info.current} → ${info.latest} · run \`${info.command}\``, "info", 6500)
    }
  }
  applyUpdateInfo(getCachedUpdateInfo())
  void checkForUpdate()
    .then((info) => applyUpdateInfo(info))
    .catch(() => {})

  const code = await app.done()
  clearInterval(toastTimer)
  unsub()
  ui.dispose()
  server.close()
  process.exit(code)
}

async function main(): Promise<void> {
  const parsed = parseArgv(process.argv.slice(2))
  if (parsed.flags.version || parsed.flags.v) {
    process.stdout.write(`${readCurrentVersion()}\n`)
    return
  }
  if (parsed.flags.help || parsed.command === "help") {
    process.stdout.write(HELP_TEXT)
    return
  }

  if (parsed.command === "update") {
    const code = await runUpdateCommand(parsed.flags)
    if (code !== 0) process.exit(code)
    return
  }

  if (parsed.command === "hook") {
    const harnessRaw = (parsed.positionals[0] || "claude").toLowerCase()
    const harness: HookTargetId =
      harnessRaw === "codex" || harnessRaw === "agy" || harnessRaw === "opencode" ? harnessRaw : "claude"
    try {
      const { ingestHookPayload } = await import("./hooks.ts")
      const raw = await readStdinAll()
      await ingestHookPayload(harness, raw, strFlag(parsed.flags, "session"))
    } catch {
      // Fail open so a hook never interrupts an agent turn.
    }
    if (harness === "agy") {
      process.stdout.write("{}\n")
    }
    return
  }

  const session = resolveSessionKey(strFlag(parsed.flags, "session"))
  const autoDock = !parsed.flags["no-dock"]
  const focus = !parsed.flags["no-focus"]
  const origin = detectCallerOrigin("cli")
  const reqId = `cli-${Date.now()}`

  if (parsed.command === "tui") {
    await runTuiMode(session, Boolean(parsed.flags.demo))
    return
  }

  if (parsed.command === "mcp") {
    const sub = parsed.positionals[0]
    if (sub) {
      const { runMcpSubcommand } = await import("./setup.ts")
      const code = runMcpSubcommand(sub, parsed.flags)
      if (code !== 0) process.exit(code)
      return
    }
    const { serveMcpStdio } = await import("./mcp.ts")
    serveMcpStdio(session)
    return
  }

  if (parsed.command === "setup") {
    const { runSetupWizard } = await import("./setup.ts")
    await runSetupWizard({
      yes: Boolean(parsed.flags.yes),
      skipInstall: Boolean(parsed.flags["no-install"]),
      skipHooks: Boolean(parsed.flags["no-hooks"]),
      onLaunchDemo: async () => {
        await pushDemoToSession(session, origin, reqId, autoDock)
      },
    })
    return
  }

  if (parsed.command === "skill") {
    const { runSkillSubcommand } = await import("./setup.ts")
    const code = runSkillSubcommand(parsed.positionals[0], parsed.flags)
    if (code !== 0) process.exit(code)
    return
  }

  if (parsed.command === "hooks") {
    const { runHooksSubcommand } = await import("./setup.ts")
    const code = runHooksSubcommand(parsed.positionals[0], parsed.flags, undefined, parsed.positionals.slice(1))
    if (code !== 0) process.exit(code)
    return
  }

  if (parsed.command === "activity") {
    const surfaceId = strFlag(parsed.flags, "id") || "activity"
    const tabTitle = strFlag(parsed.flags, "title")
    const isDemo = Boolean(parsed.flags.demo)
    const isReset = Boolean(parsed.flags.reset)
    const kindFlag = strFlag(parsed.flags, "kind")
    const phaseFlag = strFlag(parsed.flags, "phase")
    const detailFlag = strFlag(parsed.flags, "detail")
    const pathFlag = strFlag(parsed.flags, "path")
    const branchFlag = strFlag(parsed.flags, "branch")
    const statusFlag = strFlag(parsed.flags, "status")
    const positionalTitle = parsed.positionals.join(" ").trim()
    const stdinRaw = isDemo ? "" : (await readStdinAll()).trim()
    const interactiveTty = Boolean(process.stdout.isTTY && process.stdin.isTTY)
    const forceDock = Boolean(parsed.flags.dock)

    if (isDemo) {
      if (interactiveTty && !forceDock && !(await isSessionAlive(session))) {
        await runTuiMode(session, false, {
          ensureActivity: true,
          activityTitle: tabTitle,
          activityDemo: true,
        })
        return
      }
      const events = createDemoActivityEvents(origin.cwd)
      const res = await sendIpc(
        session,
        {
          id: reqId,
          op: "activity_event",
          surfaceId,
          title: tabTitle || "Activity",
          events,
          origin,
          focus: true,
          replace: true,
        },
        { autoDock },
      )
      if (!res.ok) {
        process.stderr.write(`Error: ${res.error}\n`)
        process.exit(1)
      }
      if (interactiveTty) {
        process.stdout.write(`Loaded Activity demo into bypane session "${session}".\n`)
      } else {
        process.stdout.write(`${JSON.stringify(res.data)}\n`)
      }
      return
    }

    const events: ActivityEvent[] = []
    if (stdinRaw) {
      const parsedJson = JSON.parse(stdinRaw) as unknown
      const list = Array.isArray(parsedJson) ? parsedJson : [parsedJson]
      for (const item of list) {
        if (item && typeof item === "object" && !Array.isArray(item)) {
          const obj = item as Record<string, unknown>
          events.push({
            id: typeof obj.id === "string" && obj.id ? obj.id : `cli-act-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 5)}`,
            ts: typeof obj.ts === "number" ? obj.ts : Date.now(),
            source: "agent",
            harness: "agent",
            kind: (typeof obj.kind === "string" ? obj.kind : "milestone") as ActivityKind,
            status: (typeof obj.status === "string" ? obj.status : "done") as ActivityStatus,
            phase: typeof obj.phase === "string" ? obj.phase : undefined,
            title: typeof obj.title === "string" ? obj.title : "Activity",
            detail: typeof obj.detail === "string" ? obj.detail : undefined,
            path: typeof obj.path === "string" ? resolve(obj.path) : undefined,
            command: typeof obj.command === "string" ? obj.command : undefined,
            branchId: typeof obj.branchId === "string" ? obj.branchId : undefined,
            branchLabel: typeof obj.branchLabel === "string" ? obj.branchLabel : undefined,
            cwd: origin.cwd,
          })
        }
      }
    } else if (kindFlag || positionalTitle || phaseFlag || detailFlag || pathFlag) {
      events.push({
        id: `cli-act-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 5)}`,
        ts: Date.now(),
        source: "agent",
        harness: "agent",
        kind: (kindFlag || (phaseFlag && !positionalTitle ? "phase" : "milestone")) as ActivityKind,
        status: (statusFlag === "running" || statusFlag === "error" ? statusFlag : "done") as ActivityStatus,
        phase: phaseFlag,
        title: positionalTitle || phaseFlag || tabTitle || "Milestone",
        detail: detailFlag,
        path: pathFlag ? resolve(pathFlag) : undefined,
        branchId: branchFlag,
        branchLabel: branchFlag,
        cwd: origin.cwd,
      })
    }

    // No event args -> simply open/focus the live Activity tab (hydrating any spooled events).
    const openOnly = events.length === 0
    const wantOpen = openOnly || Boolean(parsed.flags.open)

    if (isReset) {
      clearActivityAutoOpen(session)
      try {
        const sp = activitySpoolPathFor(session)
        if (existsSync(sp)) unlinkSync(sp)
      } catch {
        // Ignore unlink errors.
      }
    }

    if (events.length > 0) {
      appendActivitySpool(session, events)
    }

    // When a human runs `bypane activity` directly in an interactive terminal and no bypane is
    // running yet, launch the TUI right in that pane instead of auto-splitting a third pane and
    // dumping JSON into their shell (pass --dock to explicitly split a companion pane instead).
    if (openOnly && interactiveTty && !forceDock && !(await isSessionAlive(session))) {
      await runTuiMode(session, false, { ensureActivity: true, activityTitle: tabTitle })
      return
    }

    const sockExists = existsSync(socketPathFor(session))
    if (!sockExists && !wantOpen) {
      const spoolHooks = hasHookActivityInSpool(session)
      process.stdout.write(
        `${JSON.stringify({
          ok: true,
          session,
          id: surfaceId,
          deliveredLive: false,
          buffered: events.length,
          hooksActive: spoolHooks.active,
          activityMode: spoolHooks.active ? "hooks" : "agent",
        })}\n`,
      )
      return
    }

    const toSend = isReset ? events : openOnly ? readActivitySpool(session) : events
    const res = await sendIpc(
      session,
      {
        id: reqId,
        op: "activity_event",
        surfaceId,
        title: tabTitle || "Activity",
        events: toSend,
        origin,
        focus: wantOpen ? focus : false,
        replace: isReset,
      },
      { autoDock: autoDock && wantOpen },
    )
    if (!res.ok) {
      process.stderr.write(`Error: ${res.error}\n`)
      process.exit(1)
    }
    if (interactiveTty) {
      const count =
        res.data && typeof res.data === "object" && "eventCount" in res.data
          ? Number((res.data as { eventCount?: unknown }).eventCount ?? 0)
          : toSend.length
      process.stdout.write(`Focused Activity tab (${count} events) in bypane session "${session}".\n`)
    } else {
      process.stdout.write(`${JSON.stringify(res.data)}\n`)
    }
    return
  }

  if (parsed.command === "demo") {
    await pushDemoToSession(session, origin, reqId, autoDock)
    return
  }

  if (parsed.command === "show") {
    const target = parsed.positionals[0]
    if (!target) {
      process.stderr.write("Usage: bypane show <file[:start[-end]]>\n")
      process.exit(1)
    }
    const { path: rawPath, start, end } = parseFileTarget(target)
    const absPath = resolve(rawPath)
    const ext = extname(absPath).toLowerCase()
    const id = strFlag(parsed.flags, "id")
    const title = strFlag(parsed.flags, "title") || basename(absPath)

    let payload: PresentInput
    if ((ext === ".md" || ext === ".markdown") && start === undefined && !parsed.flags.raw) {
      const content = readFileSync(absPath, "utf8")
      payload = { id, kind: "markdown", title, content, origin, focus }
    } else if ([".png", ".jpg", ".jpeg", ".webp", ".gif"].includes(ext)) {
      payload = {
        id,
        kind: "image",
        title,
        path: absPath,
        caption: strFlag(parsed.flags, "caption"),
        origin,
        focus,
      }
    } else {
      payload = {
        id,
        kind: "file",
        title,
        path: absPath,
        highlightStart: start,
        highlightEnd: end,
        origin,
        focus,
      }
    }
    const res = await sendIpc(session, { id: reqId, op: "present", payload }, { autoDock })
    if (!res.ok) {
      process.stderr.write(`Error: ${res.error}\n`)
      process.exit(1)
    }
    process.stdout.write(`${JSON.stringify(res.data)}\n`)
    return
  }

  if (parsed.command === "diff") {
    const targetPath = parsed.positionals[0]
    const base = strFlag(parsed.flags, "base")
    const pipedDiff = !targetPath && !process.stdin.isTTY ? await readStdinAll() : ""
    const payload: PresentInput = {
      id: strFlag(parsed.flags, "id"),
      kind: "diff",
      title: strFlag(parsed.flags, "title"),
      ...(pipedDiff.trim() ? { diff: pipedDiff } : {}),
      ...(targetPath ? { path: resolve(targetPath) } : {}),
      ...(base ? { base } : {}),
      origin,
      focus,
    }
    const res = await sendIpc(session, { id: reqId, op: "present", payload }, { autoDock })
    if (!res.ok) {
      process.stderr.write(`Error: ${res.error}\n`)
      process.exit(1)
    }
    process.stdout.write(`${JSON.stringify(res.data)}\n`)
    return
  }

  if (parsed.command === "md" || parsed.command === "markdown") {
    const inline = parsed.positionals.join(" ")
    const content = inline || (await readStdinAll())
    if (!content) {
      process.stderr.write("Usage: bypane md \"# Hello\"  or  cat plan.md | bypane md\n")
      process.exit(1)
    }
    const res = await sendIpc(
      session,
      {
        id: reqId,
        op: "present",
        payload: {
          id: strFlag(parsed.flags, "id"),
          kind: "markdown",
          title: strFlag(parsed.flags, "title") || "Document",
          content,
          resetChecklist: Boolean(parsed.flags["reset-checklist"]),
          origin,
          focus,
        },
      },
      { autoDock },
    )
    if (!res.ok) {
      process.stderr.write(`Error: ${res.error}\n`)
      process.exit(1)
    }
    process.stdout.write(`${JSON.stringify(res.data)}\n`)
    return
  }

  if (parsed.command === "table") {
    const file = parsed.positionals[0]
    const raw = file ? readFileSync(resolve(file), "utf8") : await readStdinAll()
    const { columns, rows } = parseTableInput(raw)
    const res = await sendIpc(
      session,
      {
        id: reqId,
        op: "present",
        payload: {
          id: strFlag(parsed.flags, "id"),
          kind: "table",
          title: strFlag(parsed.flags, "title") || (file ? basename(file) : "Table"),
          columns,
          rows,
          origin,
          focus,
        },
      },
      { autoDock },
    )
    if (!res.ok) {
      process.stderr.write(`Error: ${res.error}\n`)
      process.exit(1)
    }
    process.stdout.write(`${JSON.stringify(res.data)}\n`)
    return
  }

  if (parsed.command === "chart") {
    const seriesFlags = listFlag(parsed.flags, "series")
    let series: ChartSeriesDef[] = []
    if (seriesFlags.length > 0) {
      series = seriesFlags.map((spec, idx) => {
        const colon = spec.indexOf(":")
        const name = colon >= 0 ? spec.slice(0, colon) : `series-${idx + 1}`
        const nums = (colon >= 0 ? spec.slice(colon + 1) : spec)
          .split(",")
          .map((s) => Number(s.trim()))
          .filter((n) => Number.isFinite(n))
        return { name, values: nums }
      })
    } else {
      const raw = (await readStdinAll()).trim()
      if (raw) {
        const parsedJson = JSON.parse(raw) as unknown
        if (Array.isArray(parsedJson) && typeof parsedJson[0] === "number") {
          series = [{ name: "value", values: parsedJson as number[] }]
        } else if (Array.isArray(parsedJson)) {
          series = parsedJson as ChartSeriesDef[]
        } else if (parsedJson && typeof parsedJson === "object" && "series" in parsedJson) {
          series = (parsedJson as { series: ChartSeriesDef[] }).series
        }
      }
    }
    const res = await sendIpc(
      session,
      {
        id: reqId,
        op: "present",
        payload: {
          id: strFlag(parsed.flags, "id"),
          kind: "chart",
          title: strFlag(parsed.flags, "title") || "Chart",
          series,
          unit: strFlag(parsed.flags, "unit"),
          caption: strFlag(parsed.flags, "caption"),
          origin,
          focus,
        },
      },
      { autoDock },
    )
    if (!res.ok) {
      process.stderr.write(`Error: ${res.error}\n`)
      process.exit(1)
    }
    process.stdout.write(`${JSON.stringify(res.data)}\n`)
    return
  }

  if (parsed.command === "log") {
    const explicitId = strFlag(parsed.flags, "id")
    const title = strFlag(parsed.flags, "title") || "Log"
    const append = Boolean(parsed.flags.append)

    if (process.stdin.isTTY) {
      const res = await sendIpc(
        session,
        {
          id: reqId,
          op: "present",
          payload: {
            id: explicitId,
            kind: "log",
            title,
            lines: parsed.positionals,
            append,
            origin,
            focus,
          },
        },
        { autoDock },
      )
      if (!res.ok) {
        process.stderr.write(`Error: ${res.error}\n`)
        process.exit(1)
      }
      process.stdout.write(`${JSON.stringify(res.data)}\n`)
      return
    }

    const result = await streamReadableToLog(process.stdin, {
      session,
      reqId,
      id: explicitId,
      title,
      append,
      origin,
      focus,
      autoDock,
      fallbackLines: parsed.positionals,
    })
    process.stdout.write(`${JSON.stringify(result)}\n`)
    return
  }

  if (parsed.command === "ask") {
    const prompt = strFlag(parsed.flags, "prompt") || parsed.positionals.join(" ")
    if (!prompt) {
      process.stderr.write("Usage: bypane ask --prompt \"Question\" [--mode select|multiselect|text|confirm] [--option a --option b]\n")
      process.exit(1)
    }
    const options = listFlag(parsed.flags, "option")
    const mode = (strFlag(parsed.flags, "mode") as AskMode) || (options.length > 0 ? "select" : "confirm")
    const payload: PresentAskInput = {
      id: strFlag(parsed.flags, "id"),
      kind: "ask",
      title: strFlag(parsed.flags, "title") || "Decision",
      mode,
      prompt,
      context: strFlag(parsed.flags, "context"),
      options: options.length > 0 ? options : undefined,
      defaultValue: strFlag(parsed.flags, "default"),
      placeholder: strFlag(parsed.flags, "placeholder"),
      origin,
      focus: true,
    }
    const wait = !parsed.flags["no-wait"]
    const rawTimeout = strFlag(parsed.flags, "timeout")
    const timeoutMs = rawTimeout ? Number(rawTimeout) : undefined
    const validTimeout = timeoutMs && Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : undefined
    const res = await sendIpc(
      session,
      wait
        ? { id: reqId, op: "ask_wait", payload, ...(validTimeout ? { timeoutMs: validTimeout } : {}) }
        : { id: reqId, op: "present", payload },
      { autoDock },
    )
    if (!res.ok) {
      process.stderr.write(`Error: ${res.error}\n`)
      process.exit(1)
    }
    process.stdout.write(`${JSON.stringify(res.data)}\n`)
    return
  }

  if (parsed.command === "ui") {
    const file = parsed.positionals[0]
    const idFlag = strFlag(parsed.flags, "id")
    const patchRaw = strFlag(parsed.flags, "patch-state")
    let patchFromFlag: Record<string, unknown> | undefined
    if (patchRaw !== undefined) {
      try {
        const parsedPatch = JSON.parse(patchRaw) as unknown
        if (!parsedPatch || typeof parsedPatch !== "object" || Array.isArray(parsedPatch)) {
          throw new Error("--patch-state must be a JSON object")
        }
        patchFromFlag = parsedPatch as Record<string, unknown>
      } catch (err) {
        process.stderr.write(`Error parsing --patch-state JSON: ${(err as Error).message}\n`)
        process.exit(1)
      }
    }

    const raw = (file ? readFileSync(resolve(file), "utf8") : idFlag && patchFromFlag ? "" : await readStdinAll()).trim()
    if (!raw && !(idFlag && patchFromFlag)) {
      process.stderr.write(
        'Usage: cat spec.json | bypane ui [--id <id>] [--title <t>] [--wait]\n' +
          '   or: bypane ui --id <existing-id> --patch-state \'{"p99":18}\'\n',
      )
      process.exit(1)
    }
    const input = raw ? (JSON.parse(raw) as Record<string, unknown>) : {}
    const isBareSpec =
      typeof input.root === "string" &&
      input.elements !== null &&
      typeof input.elements === "object" &&
      !Array.isArray(input.elements)
    const rawSpec = isBareSpec
      ? {
          root: input.root,
          elements: input.elements,
          ...(input.state && typeof input.state === "object" && !Array.isArray(input.state)
            ? { state: input.state }
            : {}),
        }
      : input.spec && typeof input.spec === "object" && !Array.isArray(input.spec)
        ? (input.spec as Record<string, unknown>)
        : undefined
    const spec =
      rawSpec &&
      typeof rawSpec.root === "string" &&
      rawSpec.elements !== null &&
      typeof rawSpec.elements === "object" &&
      !Array.isArray(rawSpec.elements)
        ? (rawSpec as unknown as Spec)
        : undefined
    const patches = Array.isArray(input.patches) ? (input.patches as JsonPatch[]) : undefined
    const inputStatePatch =
      input.statePatch && typeof input.statePatch === "object" && !Array.isArray(input.statePatch)
        ? (input.statePatch as Record<string, unknown>)
        : undefined
    const inputPatchState =
      input.patchState && typeof input.patchState === "object" && !Array.isArray(input.patchState)
        ? (input.patchState as Record<string, unknown>)
        : undefined
    const statePatch =
      inputStatePatch || inputPatchState || patchFromFlag
        ? { ...(inputPatchState ?? {}), ...(inputStatePatch ?? {}), ...(patchFromFlag ?? {}) }
        : undefined
    const resolvedId = idFlag ?? (typeof input.id === "string" ? input.id : undefined)

    if (!spec && (!patches || patches.length === 0) && !(resolvedId && statePatch) && !statePatch) {
      process.stderr.write(
        "Error: UI input must include a valid @json-render/tui `spec` ({ root, elements }), `patches`, or `statePatch`/`--patch-state`.\n",
      )
      process.exit(1)
    }
    const wait = Boolean(parsed.flags.wait || input.wait)
    const payload: PresentUiInput = {
      id: resolvedId,
      kind: "ui",
      title: strFlag(parsed.flags, "title") ?? (typeof input.title === "string" ? input.title : undefined),
      spec,
      patches,
      statePatch,
      state:
        !isBareSpec && input.state && typeof input.state === "object" && !Array.isArray(input.state)
          ? (input.state as Record<string, unknown>)
          : undefined,
      preserveState: typeof input.preserveState === "boolean" ? input.preserveState : undefined,
      wait,
      origin,
      focus: wait ? true : focus,
    }
    const rawTimeout = strFlag(parsed.flags, "timeout")
    const timeoutMs = rawTimeout ? Number(rawTimeout) : typeof input.timeoutMs === "number" ? input.timeoutMs : undefined
    const validTimeout = timeoutMs && Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : undefined
    const res = await sendIpc(
      session,
      wait
        ? { id: reqId, op: "ui_wait", payload, ...(validTimeout ? { timeoutMs: validTimeout } : {}) }
        : { id: reqId, op: "present", payload },
      { autoDock },
    )
    if (!res.ok) {
      process.stderr.write(`Error: ${res.error}\n`)
      process.exit(1)
    }
    process.stdout.write(`${JSON.stringify(res.data)}\n`)
    return
  }

  if (parsed.command === "app") {
    const file = parsed.positionals[0]
    const inlineFlag = strFlag(parsed.flags, "code")
    const stateRaw = strFlag(parsed.flags, "state")
    let state: Record<string, unknown> | undefined
    if (stateRaw !== undefined) {
      try {
        const parsedState = JSON.parse(stateRaw) as unknown
        if (!parsedState || typeof parsedState !== "object" || Array.isArray(parsedState)) {
          throw new Error("--state must be a JSON object")
        }
        state = parsedState as Record<string, unknown>
      } catch (err) {
        process.stderr.write(`Error parsing --state JSON: ${(err as Error).message}\n`)
        process.exit(1)
      }
    }

    const id = strFlag(parsed.flags, "id")
    const stdinCode = !file && inlineFlag === undefined && !(id && state) ? await readStdinAll() : ""
    const code = inlineFlag !== undefined ? inlineFlag : stdinCode.trim() ? stdinCode : undefined
    const absPath = file ? resolve(file) : undefined

    if (!absPath && code === undefined && !(id && state)) {
      process.stderr.write(
        'Usage: bypane app <view.ts> [--id <id>] [--title <t>] [--state \'{"k":1}\'] [--wait]\n' +
          "   or: cat view.ts | bypane app --id <id> --title <t>\n" +
          '   or: bypane app --id <existing-id> --state \'{"k":2}\'\n',
      )
      process.exit(1)
    }

    const wait = Boolean(parsed.flags.wait)
    const payload: PresentAppInput = {
      id,
      kind: "app",
      title: strFlag(parsed.flags, "title"),
      path: absPath,
      code,
      state,
      wait,
      origin,
      focus: wait ? true : focus,
    }
    const rawTimeout = strFlag(parsed.flags, "timeout")
    const timeoutMs = rawTimeout ? Number(rawTimeout) : undefined
    const validTimeout = timeoutMs && Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : undefined
    const res = await sendIpc(
      session,
      wait
        ? { id: reqId, op: "app_wait", payload, ...(validTimeout ? { timeoutMs: validTimeout } : {}) }
        : { id: reqId, op: "present", payload },
      { autoDock },
    )
    if (!res.ok) {
      process.stderr.write(`Error: ${res.error}\n`)
      process.exit(1)
    }
    process.stdout.write(`${JSON.stringify(res.data)}\n`)
    return
  }

  if (parsed.command === "status" || parsed.command === "doctor") {
    const diag = inspectSessionDiagnostics(strFlag(parsed.flags, "session"))
    const sockPath = socketPathFor(diag.session)
    const socketExists = existsSync(sockPath)
    let connected = false
    let surfaceCount = 0
    let pingError: string | undefined
    if (socketExists) {
      try {
        const res = await sendIpc(diag.session, { id: reqId, op: "ping" }, { autoDock: false, timeoutMs: 1200 })
        if (res.ok) {
          connected = true
          const d = res.data as { surfaces?: number } | undefined
          surfaceCount = typeof d?.surfaces === "number" ? d.surfaces : 0
        } else {
          pingError = res.error || "ping failed"
        }
      } catch (err) {
        pingError = (err as Error).message
      }
    }
    const cachedUpdate = getCachedUpdateInfo()
    const report = {
      version: readCurrentVersion(),
      ...diag,
      socketPath: sockPath,
      socketExists,
      connected,
      ...(connected ? { surfaces: surfaceCount } : {}),
      ...(pingError ? { pingError } : {}),
      ...(cachedUpdate?.updateAvailable
        ? { updateAvailable: { current: cachedUpdate.current, latest: cachedUpdate.latest, command: cachedUpdate.command } }
        : {}),
    }
    if (parsed.flags.json) {
      process.stdout.write(`${JSON.stringify(report, null, 2)}\n`)
      return
    }
    process.stdout.write(`bypane status (v${report.version})\n`)
    process.stdout.write(`  host:         ${report.host}\n`)
    process.stdout.write(`  session:      ${report.session} (source: ${report.sessionSource})\n`)
    if (report.overrideActive) {
      process.stdout.write(`  native:       ${report.nativeSession} (${report.nativeHost})\n`)
    }
    process.stdout.write(`  socket:       ${report.socketPath}\n`)
    process.stdout.write(
      `  connection:   ${report.connected ? `connected (${surfaceCount} ${surfaceCount === 1 ? "surface" : "surfaces"})` : report.socketExists ? `stale socket (${pingError ?? "unreachable"})` : "not running"}\n`,
    )
    process.stdout.write(
      `  auto-dock:    ${report.autoDock.enabled ? (report.autoDock.supported ? `ready (${report.autoDock.direction}, ${report.autoDock.ratio}%)` : "enabled, but no supported mux detected") : "disabled in config"}\n`,
    )
    process.stdout.write(
      `  origin pane:  ${report.origin.mux}${report.origin.paneId ? ` (${report.origin.paneId})` : ""} — ${report.origin.live === true ? "live" : report.origin.live === false ? "unavailable" : "n/a"}\n`,
    )
    if (cachedUpdate?.updateAvailable) {
      process.stdout.write(
        `  update:       ${cachedUpdate.current} → ${cachedUpdate.latest} (run \`${cachedUpdate.command}\`)\n`,
      )
    }
    for (const w of report.warnings) {
      process.stdout.write(`  warning:      ${w}\n`)
    }
    return
  }

  if (parsed.command === "list") {
    const res = await sendIpc(session, { id: reqId, op: "list" }, { autoDock: false })
    if (!res.ok) {
      process.stderr.write(`Error: ${res.error}\n`)
      process.exit(1)
    }
    process.stdout.write(`${JSON.stringify(res.data, null, 2)}\n`)
    return
  }

  if (parsed.command === "state") {
    const res = await sendIpc(
      session,
      { id: reqId, op: "get_state", surfaceId: parsed.positionals[0] },
      { autoDock: false },
    )
    if (!res.ok) {
      process.stderr.write(`Error: ${res.error}\n`)
      process.exit(1)
    }
    process.stdout.write(`${JSON.stringify(res.data, null, 2)}\n`)
    return
  }

  if (parsed.command === "close") {
    const res = await sendIpc(
      session,
      { id: reqId, op: "close", surfaceId: parsed.positionals[0] },
      { autoDock: false },
    )
    if (!res.ok) {
      process.stderr.write(`Error: ${res.error}\n`)
      process.exit(1)
    }
    process.stdout.write(`${JSON.stringify(res.data)}\n`)
    return
  }

  if (parsed.command === "snapshot") {
    const res = await sendIpc(session, { id: reqId, op: "snapshot" }, { autoDock: false })
    if (!res.ok) {
      process.stderr.write(`Error: ${res.error}\n`)
      process.exit(1)
    }
    process.stdout.write(`${JSON.stringify(res.data, null, 2)}\n`)
    return
  }
}

// Only run CLI when executed directly (allows importing helpers in tests cleanly).
function isDirectEntry(): boolean {
  if (process.env.NODE_TEST_CONTEXT) return false
  const arg1 = process.argv[1]
  if (!arg1) return true
  try {
    return realpathSync(arg1) === realpathSync(fileURLToPath(import.meta.url))
  } catch {
    return (
      arg1.endsWith("/cli.ts") ||
      arg1.endsWith("/cli.js") ||
      arg1.endsWith("\\cli.ts") ||
      arg1.endsWith("\\cli.js") ||
      arg1.endsWith("/bypane") ||
      arg1 === "bypane"
    )
  }
}

if (isDirectEntry()) {
  main().catch((err) => {
    process.stderr.write(`bypane: ${(err as Error).message}\n`)
    process.exit(1)
  })
}
