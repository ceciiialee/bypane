import { type Spec, setByPath } from "@json-render/core"
import { readFileSync, statSync } from "node:fs"
import { basename, extname, resolve } from "node:path"
import { type ActivityEvent, aggregateActivity } from "./activity.ts"
import { describeActivitySelection } from "./activity-surface.ts"
import { computeGitDiff, parseUnifiedDiff } from "./diff.ts"
import { decodePng, isPngBuffer } from "./png.ts"
import type {
  ActivitySurface,
  AppSurface,
  AskAnswer,
  AskOption,
  AskSurface,
  ChartSurface,
  ChecklistItem,
  DiffSurface,
  FileSurface,
  ImageSurface,
  LogSurface,
  MarkdownSurface,
  PresentActivityInput,
  PresentAppInput,
  PresentAskInput,
  PresentChartInput,
  PresentDiffInput,
  PresentFileInput,
  PresentImageInput,
  PresentInput,
  PresentLogInput,
  PresentMarkdownInput,
  PresentTableInput,
  PresentUiInput,
  Surface,
  SurfaceNote,
  SurfaceOrigin,
  SurfaceSummary,
  TableColumnDef,
  TableSurface,
  UiPendingUpdate,
  UiSubmission,
  UiSurface,
} from "./types.ts"
import { EMPTY_UI_SPEC } from "./ui-surface.ts"

const CHECKLIST_RE = /^(\s*[-*+]\s+\[)([ xX])(\]\s+)(.*)$/
const FENCE_RE = /^\s*(`{3,}|~{3,})(.*)$/

function nextFenceState(
  line: string,
  fence: { char: string; len: number } | null,
): { char: string; len: number } | null {
  const m = FENCE_RE.exec(line)
  if (!m) return fence
  const marker = m[1]!
  const ch = marker[0]!
  const rest = m[2]!.trim()
  if (!fence) {
    // Opening fence (info string on backtick fence cannot contain backticks).
    if (ch === "`" && rest.includes("`")) return null
    return { char: ch, len: marker.length }
  }
  // Closing fence: same char, at least as long, nothing else on the line.
  if (ch === fence.char && marker.length >= fence.len && rest.length === 0) {
    return null
  }
  return fence
}

export function extractChecklist(markdown: string): ChecklistItem[] {
  const lines = markdown.split(/\r?\n/)
  const items: ChecklistItem[] = []
  let idx = 0
  let fence: { char: string; len: number } | null = null
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!
    const prevFence = fence
    fence = nextFenceState(line, fence)
    if (prevFence || fence) continue
    const match = CHECKLIST_RE.exec(line)
    if (match) {
      items.push({
        index: idx++,
        line: i,
        checked: match[2]!.toLowerCase() === "x",
        text: match[4]!.trim(),
      })
    }
  }
  return items
}

export function applyChecklistState(
  markdown: string,
  checkedIndexes: ReadonlySet<number>,
): { content: string; checklist: ChecklistItem[] } {
  const lines = markdown.split(/\r?\n/)
  let idx = 0
  let fence: { char: string; len: number } | null = null
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!
    const prevFence = fence
    fence = nextFenceState(line, fence)
    if (prevFence || fence) continue
    const match = CHECKLIST_RE.exec(line)
    if (match) {
      const checked = checkedIndexes.has(idx)
      lines[i] = `${match[1]}${checked ? "x" : " "}${match[3]}${match[4]}`
      idx++
    }
  }
  const content = lines.join("\n")
  return { content, checklist: extractChecklist(content) }
}

const IMAGE_EXTS = new Set([".png", ".jpg", ".jpeg", ".webp", ".gif", ".bmp", ".svg", ".ico"])
const BINARY_EXTS = new Set([
  ".pdf",
  ".mp4",
  ".mov",
  ".webm",
  ".mkv",
  ".mp3",
  ".wav",
  ".ogg",
  ".zip",
  ".tar",
  ".gz",
  ".tgz",
  ".7z",
  ".rar",
  ".wasm",
  ".exe",
  ".dmg",
  ".pkg",
  ".deb",
  ".rpm",
  ".sqlite",
  ".db",
  ".parquet",
  ".xlsx",
  ".docx",
  ".pptx",
  ".ttf",
  ".otf",
  ".woff",
  ".woff2",
])

function mimeHintFor(filePath: string): string {
  const ext = extname(filePath).toLowerCase()
  const map: Record<string, string> = {
    ".png": "image/png",
    ".jpg": "image/jpeg",
    ".jpeg": "image/jpeg",
    ".webp": "image/webp",
    ".gif": "image/gif",
    ".svg": "image/svg+xml",
    ".pdf": "application/pdf",
    ".mp4": "video/mp4",
    ".mov": "video/quicktime",
    ".webm": "video/webm",
    ".zip": "application/zip",
    ".json": "application/json",
    ".md": "text/markdown",
    ".ts": "text/typescript",
    ".tsx": "text/typescript",
    ".js": "text/javascript",
    ".py": "text/x-python",
    ".go": "text/x-go",
    ".rs": "text/x-rust",
    ".sql": "application/sql",
    ".csv": "text/csv",
    ".html": "text/html",
  }
  return map[ext] ?? (ext ? `file (${ext.slice(1)})` : "file")
}

function looksBinaryBuffer(buf: Uint8Array): boolean {
  const sampleLen = Math.min(buf.length, 4096)
  let nonText = 0
  for (let i = 0; i < sampleLen; i++) {
    const b = buf[i]!
    if (b === 0) return true
    if (b < 7 || (b > 13 && b < 32 && b !== 27)) nonText++
  }
  return sampleLen > 0 && nonText / sampleLen > 0.12
}

export function formatBytes(bytes: number | undefined): string {
  if (bytes === undefined || !Number.isFinite(bytes)) return ""
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`
}

export interface WaitOptions {
  requestId?: string
  signal?: AbortSignal
}

interface AskWaiter {
  requestId: string
  resolve: (answer: AskAnswer) => void
  timer?: ReturnType<typeof setTimeout>
  cleanup?: () => void
}

interface UiWaiter {
  requestId: string
  resolve: (submission: UiSubmission) => void
  timer?: ReturnType<typeof setTimeout>
  cleanup?: () => void
}

export const MAX_LOG_LINES = 5000

function computeDistinctPathTitle(targetPath: string, peerPaths: string[]): string {
  const targetParts = targetPath.split(/[/\\]+/).filter(Boolean)
  if (targetParts.length === 0) return basename(targetPath)
  const peerPartsList = peerPaths.map((p) => p.split(/[/\\]+/).filter(Boolean))
  for (let depth = 1; depth <= targetParts.length; depth++) {
    const candidate = targetParts.slice(-depth).join("/")
    const collides = peerPartsList.some((parts) => parts.slice(-depth).join("/") === candidate)
    if (!collides) return candidate
  }
  return targetParts.join("/")
}

function capLogLines(lines: string[]): string[] {
  return lines.length > MAX_LOG_LINES ? lines.slice(-MAX_LOG_LINES) : lines
}

export class WorkspaceStore {
  readonly session: string
  surfaces: Surface[] = []
  activeId = ""
  toast: { text: string; tone: "info" | "success" | "error"; until: number } | null = null
  updateNotice: { current: string; latest: string; command: string } | null = null
  private idCounter = 1
  private requestCounter = 1
  private listeners = new Set<() => void>()
  private askWaiters = new Map<string, AskWaiter>()
  private uiWaiters = new Map<string, UiWaiter>()
  private appWaiters = new Map<string, UiWaiter>()
  private autoTitledFiles = new Set<string>()
  private humanChecklistEdits = new Map<string, Map<string, boolean>>()

  constructor(session: string) {
    this.session = session
  }

  subscribe(fn: () => void): () => void {
    this.listeners.add(fn)
    return () => this.listeners.delete(fn)
  }

  notify(): void {
    for (const fn of this.listeners) fn()
  }

  setToast(text: string, tone: "info" | "success" | "error" = "info", durationMs = 2800): void {
    this.toast = { text, tone, until: Date.now() + durationMs }
    this.notify()
  }

  setUpdateNotice(notice: { current: string; latest: string; command: string } | null): void {
    this.updateNotice = notice
    this.notify()
  }

  activeSurface(): Surface | undefined {
    if (this.surfaces.length === 0) return undefined
    const found = this.surfaces.find((s) => s.id === this.activeId)
    if (found) return found
    this.activeId = this.surfaces[0]!.id
    return this.surfaces[0]
  }

  get(id: string): Surface | undefined {
    return this.surfaces.find((s) => s.id === id)
  }

  focus(id: string): boolean {
    const s = this.get(id)
    if (!s) return false
    this.activeId = s.id
    s.unread = false
    this.notify()
    return true
  }

  focusIndex(index: number): boolean {
    const s = this.surfaces[index]
    if (!s) return false
    return this.focus(s.id)
  }

  focusDelta(delta: number): boolean {
    if (this.surfaces.length <= 1) return false
    const idx = Math.max(
      0,
      this.surfaces.findIndex((s) => s.id === this.activeId),
    )
    const next = (idx + delta + this.surfaces.length) % this.surfaces.length
    return this.focusIndex(next)
  }

  close(id?: string): boolean {
    const targetId = id ?? this.activeId
    const idx = this.surfaces.findIndex((s) => s.id === targetId)
    if (idx < 0) return false
    const [removed] = this.surfaces.splice(idx, 1)
    if (removed) {
      const now = Date.now()
      this.cancelAskWaiter(removed.id, "closed", now)
      this.cancelUiWaiter(removed.id, "closed", now)
      this.cancelAppWaiter(removed.id, "closed", now)
      this.autoTitledFiles.delete(removed.id)
      this.humanChecklistEdits.delete(removed.id)
      this.refreshAutoFileTitles()
    }
    if (this.activeId === targetId) {
      const next = this.surfaces[Math.min(idx, this.surfaces.length - 1)]
      this.activeId = next ? next.id : ""
      if (next) next.unread = false
    }
    this.notify()
    return true
  }

  addNote(surfaceId: string, noteText: string): SurfaceNote | null {
    const trimmed = noteText.trim()
    if (!trimmed) return null
    const s = this.get(surfaceId)
    if (!s) return null
    const now = Date.now()
    const context = captureNoteContext(s)
    const note: SurfaceNote = {
      id: `note-${now}-${Math.random().toString(36).slice(2, 6)}`,
      text: trimmed,
      ...(context ? { context } : {}),
      createdAt: now,
    }
    s.notes.push(note)
    s.updatedAt = now
    this.notify()
    return note
  }

  private nextId(prefix: string): string {
    return `${prefix}-${this.idCounter++}`
  }

  private nextRequestId(): string {
    return `req-${this.requestCounter++}`
  }

  present(input: PresentInput): Surface {
    const now = Date.now()
    const existing = input.id ? this.get(input.id) : undefined
    const id = input.id || this.nextId(input.kind)
    const incomingPath =
      input.kind === "file" || input.kind === "image"
        ? resolve(input.origin?.cwd ?? process.cwd(), input.path)
        : input.kind === "diff" && input.path
          ? resolve(input.origin?.cwd ?? process.cwd(), input.path)
          : undefined
    const compatibleKind = Boolean(
      existing &&
        (existing.kind === input.kind ||
          ((existing.kind === "file" || existing.kind === "image") &&
            (input.kind === "file" || input.kind === "image"))),
    )
    const sameFileTarget =
      !existing ||
      (input.kind !== "file" && input.kind !== "image" && input.kind !== "diff") ||
      ((existing.kind === "file" || existing.kind === "image") && existing.path === incomingPath) ||
      (existing.kind === "diff" && input.kind === "diff" && existing.path === incomingPath)
    const preserveNotes = compatibleKind && sameFileTarget
    const existingNotes = preserveNotes && existing ? existing.notes : []
    const createdAt = existing && preserveNotes ? existing.createdAt : now
    if (existing && existing.kind !== input.kind) {
      this.humanChecklistEdits.delete(id)
    }

    // Supersede any blocking waiter that is being replaced by a new prompt, wait request, or different surface kind.
    if (existing) {
      if (this.askWaiters.has(id)) {
        this.cancelAskWaiter(id, "superseded", now)
      }
      if (this.uiWaiters.has(id) && (input.kind !== "ui" || Boolean(input.wait))) {
        this.cancelUiWaiter(id, "superseded", now)
      }
      if (this.appWaiters.has(id) && (input.kind !== "app" || Boolean(input.wait))) {
        this.cancelAppWaiter(id, "superseded", now)
      }
    }

    let surface: Surface
    switch (input.kind) {
      case "markdown":
        surface = this.buildMarkdown(id, input, existing, existingNotes, createdAt, now)
        break
      case "file":
        surface = this.buildFileOrImage(id, input, existingNotes, createdAt, now)
        break
      case "diff":
        surface = this.buildDiff(id, input, existingNotes, createdAt, now)
        break
      case "image":
        surface = this.buildImage(id, input, existingNotes, createdAt, now)
        break
      case "table":
        surface = this.buildTable(id, input, existing, existingNotes, createdAt, now)
        break
      case "chart":
        surface = this.buildChart(id, input, existingNotes, createdAt, now)
        break
      case "log":
        surface = this.buildLog(id, input, existing, existingNotes, createdAt, now)
        break
      case "ask":
        surface = this.buildAsk(id, input, existingNotes, createdAt, now)
        break
      case "ui":
        surface = this.buildUi(id, input, existing, existingNotes, createdAt, now)
        break
      case "app":
        surface = this.buildApp(id, input, existing, existingNotes, createdAt, now)
        break
      case "activity":
        surface = this.buildActivity(id, input, existing, existingNotes, createdAt, now)
        break
    }

    const idx = this.surfaces.findIndex((s) => s.id === id)
    if (idx >= 0) {
      this.surfaces[idx] = surface
    } else {
      this.surfaces.push(surface)
    }

    if (surface.kind === "file" || surface.kind === "image") {
      if (!("title" in input) || !input.title) {
        this.autoTitledFiles.add(surface.id)
      } else {
        this.autoTitledFiles.delete(surface.id)
      }
      this.refreshAutoFileTitles()
    } else {
      this.autoTitledFiles.delete(surface.id)
    }

    const shouldFocus =
      input.focus ??
      (this.surfaces.length === 1 ||
        input.kind === "ask" ||
        ((input.kind === "ui" || input.kind === "app") && Boolean(input.wait)) ||
        idx < 0)
    if (shouldFocus) {
      this.activeId = surface.id
      surface.unread = false
    } else if (this.activeId !== surface.id) {
      surface.unread = true
    }

    this.notify()
    return surface
  }

  private refreshAutoFileTitles(): void {
    const fileSurfaces = this.surfaces.filter(
      (s): s is FileSurface | ImageSurface => s.kind === "file" || s.kind === "image",
    )
    for (const s of fileSurfaces) {
      if (!this.autoTitledFiles.has(s.id)) continue
      const peers = fileSurfaces
        .filter((other) => other.id !== s.id && other.path !== s.path && basename(other.path) === basename(s.path))
        .map((other) => other.path)
      s.title = peers.length > 0 ? computeDistinctPathTitle(s.path, peers) : basename(s.path)
    }
  }

  appendLog(surfaceId: string, lines: string[]): LogSurface | null {
    const existing = this.get(surfaceId)
    if (!existing || existing.kind !== "log") return null
    for (const line of lines) existing.lines.push(line)
    if (existing.lines.length > MAX_LOG_LINES) {
      existing.lines.splice(0, existing.lines.length - MAX_LOG_LINES)
    }
    existing.updatedAt = Date.now()
    if (this.activeId !== existing.id) existing.unread = true
    this.notify()
    return existing
  }

  ingestActivity(
    events: ActivityEvent[],
    options: {
      surfaceId?: string
      title?: string
      origin?: SurfaceOrigin
      focus?: boolean
      replace?: boolean
    } = {},
  ): ActivitySurface {
    const id = options.surfaceId || "activity"
    const existing = this.get(id)
    const shouldFocus = options.focus ?? (this.surfaces.length === 0)
    const surface = this.present({
      id,
      kind: "activity",
      title: options.title || (existing?.kind === "activity" ? existing.title : "Activity"),
      events,
      append: !options.replace,
      origin: options.origin ?? existing?.origin,
      focus: shouldFocus,
    })
    return surface as ActivitySurface
  }

  activityInfo(): { hooksActive: boolean; harnesses: string[]; activityMode: "hooks" | "agent"; eventCount: number } {
    const harnesses = new Set<string>()
    let hooksActive = false
    let eventCount = 0
    for (const s of this.surfaces) {
      if (s.kind !== "activity") continue
      eventCount += s.events.length
      for (const ev of s.events) {
        if (ev.source === "hook") {
          hooksActive = true
          if (ev.harness) harnesses.add(ev.harness)
        }
      }
    }
    return {
      hooksActive,
      harnesses: [...harnesses],
      activityMode: hooksActive ? "hooks" : "agent",
      eventCount,
    }
  }

  updateChecklist(surfaceId: string, checkedValues: readonly string[]): boolean {
    const s = this.get(surfaceId)
    if (!s || s.kind !== "markdown") return false
    const prevItems = s.checklist
    const set = new Set<number>()
    for (const v of checkedValues) {
      const n = Number(v)
      if (Number.isInteger(n)) set.add(n)
    }
    const next = applyChecklistState(s.content, set)
    const labelCounts = new Map<string, number>()
    for (const item of prevItems) {
      labelCounts.set(item.text, (labelCounts.get(item.text) ?? 0) + 1)
    }
    const edits = this.humanChecklistEdits.get(surfaceId) ?? new Map<string, boolean>()
    for (let i = 0; i < Math.min(prevItems.length, next.checklist.length); i++) {
      const before = prevItems[i]!
      const after = next.checklist[i]!
      if (before.checked !== after.checked && labelCounts.get(after.text) === 1) {
        edits.set(after.text, after.checked)
      }
    }
    if (edits.size > 0) this.humanChecklistEdits.set(surfaceId, edits)
    s.content = next.content
    s.checklist = next.checklist
    s.checklistDirty = true
    s.updatedAt = Date.now()
    this.notify()
    return true
  }

  hasAskWaiter(surfaceId: string): boolean {
    return this.askWaiters.has(surfaceId)
  }

  submitAsk(surfaceId: string, value: string | string[] | boolean): boolean {
    const s = this.get(surfaceId)
    if (!s || s.kind !== "ask") return false
    const waiter = this.askWaiters.get(surfaceId)
    const delivered = Boolean(waiter)
    const requestId = waiter?.requestId ?? s.activeRequestId
    const answer: AskAnswer = {
      status: "submitted",
      value,
      submittedAt: Date.now(),
      ...(requestId ? { requestId } : {}),
      delivered,
    }
    s.answer = answer
    s.updatedAt = answer.submittedAt
    if (waiter) {
      s.callerLost = false
      s.callerLostReason = undefined
      this.finishAskWaiter(surfaceId, answer)
      this.setToast(`Submitted: ${s.title}`, "success")
    } else if (s.callerLost) {
      const why = s.callerLostReason === "timeout" ? "timed out" : "disconnected"
      this.setToast(`Caller ${why} — saved locally ('s' send, 'y' copy)`, "info", 4200)
    } else {
      this.setToast(`Saved locally: ${s.title} ('s' send, 'y' copy)`, "info", 3000)
    }
    return true
  }

  cancelAsk(surfaceId: string): boolean {
    const s = this.get(surfaceId)
    if (!s || s.kind !== "ask") return false
    const waiter = this.askWaiters.get(surfaceId)
    const requestId = waiter?.requestId ?? s.activeRequestId
    const answer: AskAnswer = {
      status: "cancelled",
      submittedAt: Date.now(),
      ...(requestId ? { requestId } : {}),
      reason: "user",
    }
    s.answer = answer
    s.callerLost = false
    s.callerLostReason = undefined
    s.updatedAt = answer.submittedAt
    this.finishAskWaiter(surfaceId, answer)
    this.setToast(`Cancelled: ${s.title}`, "info")
    return true
  }

  waitForAsk(surfaceId: string, timeoutMs?: number, options?: WaitOptions): Promise<AskAnswer> {
    const s = this.get(surfaceId)
    if (!s || s.kind !== "ask") {
      return Promise.resolve({
        status: "cancelled",
        submittedAt: Date.now(),
        ...(options?.requestId ? { requestId: options.requestId } : {}),
        reason: "closed",
      })
    }
    if (!options?.requestId && s.answer.status !== "pending") {
      return Promise.resolve(s.answer)
    }
    if (this.askWaiters.has(surfaceId)) {
      this.cancelAskWaiter(surfaceId, "superseded", Date.now())
    }
    const requestId = options?.requestId || this.nextRequestId()
    s.activeRequestId = requestId
    s.callerLost = false
    s.callerLostReason = undefined
    s.answer = { status: "pending", requestId }

    if (options?.signal?.aborted) {
      s.callerLost = true
      s.callerLostReason = "disconnected"
      s.updatedAt = Date.now()
      this.notify()
      return Promise.resolve({
        status: "cancelled",
        submittedAt: Date.now(),
        requestId,
        reason: "disconnected",
      })
    }

    return new Promise<AskAnswer>((resolvePromise) => {
      const waiter: AskWaiter = { requestId, resolve: resolvePromise }
      const detach = () => {
        if (waiter.timer) clearTimeout(waiter.timer)
        waiter.timer = undefined
        waiter.cleanup?.()
        waiter.cleanup = undefined
      }
      if (timeoutMs && timeoutMs > 0) {
        waiter.timer = setTimeout(() => {
          if (this.askWaiters.get(surfaceId) !== waiter) return
          this.askWaiters.delete(surfaceId)
          detach()
          const cur = this.get(surfaceId)
          if (cur && cur.kind === "ask" && cur.activeRequestId === requestId) {
            cur.callerLost = true
            cur.callerLostReason = "timeout"
            cur.updatedAt = Date.now()
            this.notify()
          }
          resolvePromise({ status: "timeout", requestId, timedOutAt: Date.now() })
        }, timeoutMs)
      }
      if (options?.signal) {
        const onAbort = () => {
          if (this.askWaiters.get(surfaceId) !== waiter) return
          this.askWaiters.delete(surfaceId)
          detach()
          const cur = this.get(surfaceId)
          if (cur && cur.kind === "ask" && cur.activeRequestId === requestId) {
            cur.callerLost = true
            cur.callerLostReason = "disconnected"
            cur.updatedAt = Date.now()
            this.notify()
          }
          resolvePromise({
            status: "cancelled",
            submittedAt: Date.now(),
            requestId,
            reason: "disconnected",
          })
        }
        options.signal.addEventListener("abort", onAbort, { once: true })
        waiter.cleanup = () => options.signal?.removeEventListener("abort", onAbort)
      }
      this.askWaiters.set(surfaceId, waiter)
    })
  }

  private finishAskWaiter(surfaceId: string, answer: AskAnswer): void {
    const w = this.askWaiters.get(surfaceId)
    if (!w) return
    this.askWaiters.delete(surfaceId)
    if (w.timer) clearTimeout(w.timer)
    w.cleanup?.()
    w.resolve(answer)
  }

  private cancelAskWaiter(surfaceId: string, reason: "superseded" | "closed", now: number): void {
    const w = this.askWaiters.get(surfaceId)
    if (!w) return
    this.finishAskWaiter(surfaceId, {
      status: "cancelled",
      submittedAt: now,
      requestId: w.requestId,
      reason,
    })
  }

  setUiValue(surfaceId: string, key: string, value: unknown): boolean {
    const s = this.get(surfaceId)
    if (!s || s.kind !== "ui") return false
    s.state[key] = value
    s.updatedAt = Date.now()
    this.notify()
    return true
  }

  recordUiAction(surfaceId: string, action: string): boolean {
    const s = this.get(surfaceId)
    if (!s || s.kind !== "ui") return false
    const now = Date.now()
    s.lastAction = { action, at: now }
    s.updatedAt = now
    this.setToast(`Action: ${action} (press 's' to send state to agent)`, "info", 2200)
    return true
  }

  hasUiWaiter(surfaceId: string): boolean {
    return this.uiWaiters.has(surfaceId)
  }

  submitUi(surfaceId: string, action: string, result?: unknown): boolean {
    const s = this.get(surfaceId)
    if (!s || s.kind !== "ui") return false
    const now = Date.now()
    const waiter = this.uiWaiters.get(surfaceId)
    const delivered = Boolean(waiter)
    const requestId = waiter?.requestId ?? s.activeRequestId
    const submission: UiSubmission = {
      status: "submitted",
      action,
      state: structuredClone(s.state),
      ...(result !== undefined ? { result } : {}),
      submittedAt: now,
      ...(requestId ? { requestId } : {}),
      delivered,
    }
    s.submission = submission
    s.lastAction = { action, at: now }
    s.updatedAt = now
    if (waiter) {
      s.callerLost = false
      s.callerLostReason = undefined
      this.finishUiWaiter(surfaceId, submission)
      this.setToast(`Submitted: ${s.title} (${action})`, "success")
    } else if (s.callerLost) {
      const why = s.callerLostReason === "timeout" ? "timed out" : "disconnected"
      this.setToast(`Caller ${why} — saved locally ('s' send, 'y' copy)`, "info", 4200)
    } else {
      this.setToast(`Submitted: ${s.title} (${action})`, "success")
    }
    return true
  }

  cancelUi(surfaceId: string): boolean {
    const s = this.get(surfaceId)
    if (!s || s.kind !== "ui") return false
    const waiter = this.uiWaiters.get(surfaceId)
    const requestId = waiter?.requestId ?? s.activeRequestId
    const submission: UiSubmission = {
      status: "cancelled",
      submittedAt: Date.now(),
      ...(requestId ? { requestId } : {}),
      reason: "user",
    }
    s.submission = submission
    s.callerLost = false
    s.callerLostReason = undefined
    s.updatedAt = submission.submittedAt
    this.finishUiWaiter(surfaceId, submission)
    this.setToast(`Cancelled: ${s.title}`, "info")
    return true
  }

  waitForUi(surfaceId: string, timeoutMs?: number, options?: WaitOptions): Promise<UiSubmission> {
    const s = this.get(surfaceId)
    if (!s || s.kind !== "ui") {
      return Promise.resolve({
        status: "cancelled",
        submittedAt: Date.now(),
        ...(options?.requestId ? { requestId: options.requestId } : {}),
        reason: "closed",
      })
    }
    if (!options?.requestId && (s.submission.status === "submitted" || s.submission.status === "cancelled")) {
      return Promise.resolve(s.submission)
    }
    if (this.uiWaiters.has(surfaceId)) {
      this.cancelUiWaiter(surfaceId, "superseded", Date.now())
    }
    const requestId = options?.requestId || this.nextRequestId()
    s.activeRequestId = requestId
    s.callerLost = false
    s.callerLostReason = undefined
    s.submission = { status: "pending", requestId }

    if (options?.signal?.aborted) {
      s.callerLost = true
      s.callerLostReason = "disconnected"
      s.updatedAt = Date.now()
      this.notify()
      return Promise.resolve({
        status: "cancelled",
        submittedAt: Date.now(),
        requestId,
        reason: "disconnected",
      })
    }

    return new Promise<UiSubmission>((resolvePromise) => {
      const waiter: UiWaiter = { requestId, resolve: resolvePromise }
      const detach = () => {
        if (waiter.timer) clearTimeout(waiter.timer)
        waiter.timer = undefined
        waiter.cleanup?.()
        waiter.cleanup = undefined
      }
      if (timeoutMs && timeoutMs > 0) {
        waiter.timer = setTimeout(() => {
          if (this.uiWaiters.get(surfaceId) !== waiter) return
          this.uiWaiters.delete(surfaceId)
          detach()
          const cur = this.get(surfaceId)
          if (cur && cur.kind === "ui" && cur.activeRequestId === requestId) {
            cur.callerLost = true
            cur.callerLostReason = "timeout"
            cur.updatedAt = Date.now()
            this.notify()
          }
          resolvePromise({ status: "timeout", requestId, timedOutAt: Date.now() })
        }, timeoutMs)
      }
      if (options?.signal) {
        const onAbort = () => {
          if (this.uiWaiters.get(surfaceId) !== waiter) return
          this.uiWaiters.delete(surfaceId)
          detach()
          const cur = this.get(surfaceId)
          if (cur && cur.kind === "ui" && cur.activeRequestId === requestId) {
            cur.callerLost = true
            cur.callerLostReason = "disconnected"
            cur.updatedAt = Date.now()
            this.notify()
          }
          resolvePromise({
            status: "cancelled",
            submittedAt: Date.now(),
            requestId,
            reason: "disconnected",
          })
        }
        options.signal.addEventListener("abort", onAbort, { once: true })
        waiter.cleanup = () => options.signal?.removeEventListener("abort", onAbort)
      }
      this.uiWaiters.set(surfaceId, waiter)
    })
  }

  private finishUiWaiter(surfaceId: string, submission: UiSubmission): void {
    const w = this.uiWaiters.get(surfaceId)
    if (!w) return
    this.uiWaiters.delete(surfaceId)
    if (w.timer) clearTimeout(w.timer)
    w.cleanup?.()
    w.resolve(submission)
  }

  private cancelUiWaiter(surfaceId: string, reason: "superseded" | "closed", now: number): void {
    const w = this.uiWaiters.get(surfaceId)
    if (!w) return
    this.finishUiWaiter(surfaceId, {
      status: "cancelled",
      submittedAt: now,
      requestId: w.requestId,
      reason,
    })
  }

  setAppState(surfaceId: string, nextState: Record<string, unknown>, customSummary?: string): boolean {
    const s = this.get(surfaceId)
    if (!s || s.kind !== "app") return false
    s.state = { ...nextState }
    if (customSummary !== undefined) s.customSummary = customSummary || undefined
    s.updatedAt = Date.now()
    this.notify()
    return true
  }

  setAppMeta(
    surfaceId: string,
    meta: { hints?: string[]; captureKeys?: boolean; customSummary?: string },
  ): boolean {
    const s = this.get(surfaceId)
    if (!s || s.kind !== "app") return false
    if (meta.hints !== undefined) s.hints = meta.hints
    if (meta.captureKeys !== undefined) s.captureKeys = meta.captureKeys
    if (meta.customSummary !== undefined) s.customSummary = meta.customSummary || undefined
    this.notify()
    return true
  }

  setAppRuntime(
    surfaceId: string,
    status: AppSurface["runtimeStatus"],
    error?: string,
  ): boolean {
    const s = this.get(surfaceId)
    if (!s || s.kind !== "app") return false
    s.runtimeStatus = status
    s.runtimeError = error
    s.updatedAt = Date.now()
    this.notify()
    return true
  }

  hasAppWaiter(surfaceId: string): boolean {
    return this.appWaiters.has(surfaceId)
  }

  submitApp(surfaceId: string, action: string, state?: Record<string, unknown>): boolean {
    const s = this.get(surfaceId)
    if (!s || s.kind !== "app") return false
    if (state) s.state = { ...state }
    const now = Date.now()
    const waiter = this.appWaiters.get(surfaceId)
    const delivered = Boolean(waiter)
    const requestId = waiter?.requestId ?? s.activeRequestId
    const submission: UiSubmission = {
      status: "submitted",
      action,
      state: { ...s.state },
      submittedAt: now,
      ...(requestId ? { requestId } : {}),
      delivered,
    }
    s.submission = submission
    s.updatedAt = now
    if (waiter) {
      s.callerLost = false
      s.callerLostReason = undefined
      this.finishAppWaiter(surfaceId, submission)
      this.setToast(`Submitted: ${s.title} (${action})`, "success")
    } else if (s.callerLost) {
      const why = s.callerLostReason === "timeout" ? "timed out" : "disconnected"
      this.setToast(`Caller ${why} — saved locally ('s' send, 'y' copy)`, "info", 4200)
    } else {
      this.setToast(`Submitted: ${s.title} (${action})`, "success")
    }
    return true
  }

  cancelApp(surfaceId: string): boolean {
    const s = this.get(surfaceId)
    if (!s || s.kind !== "app") return false
    const waiter = this.appWaiters.get(surfaceId)
    const requestId = waiter?.requestId ?? s.activeRequestId
    const submission: UiSubmission = {
      status: "cancelled",
      submittedAt: Date.now(),
      ...(requestId ? { requestId } : {}),
      reason: "user",
    }
    s.submission = submission
    s.callerLost = false
    s.callerLostReason = undefined
    s.updatedAt = submission.submittedAt
    this.finishAppWaiter(surfaceId, submission)
    this.setToast(`Cancelled: ${s.title}`, "info")
    return true
  }

  waitForApp(surfaceId: string, timeoutMs?: number, options?: WaitOptions): Promise<UiSubmission> {
    const s = this.get(surfaceId)
    if (!s || s.kind !== "app") {
      return Promise.resolve({
        status: "cancelled",
        submittedAt: Date.now(),
        ...(options?.requestId ? { requestId: options.requestId } : {}),
        reason: "closed",
      })
    }
    if (!options?.requestId && (s.submission.status === "submitted" || s.submission.status === "cancelled")) {
      return Promise.resolve(s.submission)
    }
    if (this.appWaiters.has(surfaceId)) {
      this.cancelAppWaiter(surfaceId, "superseded", Date.now())
    }
    const requestId = options?.requestId || this.nextRequestId()
    s.activeRequestId = requestId
    s.callerLost = false
    s.callerLostReason = undefined
    s.submission = { status: "pending", requestId }

    if (options?.signal?.aborted) {
      s.callerLost = true
      s.callerLostReason = "disconnected"
      s.updatedAt = Date.now()
      this.notify()
      return Promise.resolve({
        status: "cancelled",
        submittedAt: Date.now(),
        requestId,
        reason: "disconnected",
      })
    }

    return new Promise<UiSubmission>((resolvePromise) => {
      const waiter: UiWaiter = { requestId, resolve: resolvePromise }
      const detach = () => {
        if (waiter.timer) clearTimeout(waiter.timer)
        waiter.timer = undefined
        waiter.cleanup?.()
        waiter.cleanup = undefined
      }
      if (timeoutMs && timeoutMs > 0) {
        waiter.timer = setTimeout(() => {
          if (this.appWaiters.get(surfaceId) !== waiter) return
          this.appWaiters.delete(surfaceId)
          detach()
          const cur = this.get(surfaceId)
          if (cur && cur.kind === "app" && cur.activeRequestId === requestId) {
            cur.callerLost = true
            cur.callerLostReason = "timeout"
            cur.updatedAt = Date.now()
            this.notify()
          }
          resolvePromise({ status: "timeout", requestId, timedOutAt: Date.now() })
        }, timeoutMs)
      }
      if (options?.signal) {
        const onAbort = () => {
          if (this.appWaiters.get(surfaceId) !== waiter) return
          this.appWaiters.delete(surfaceId)
          detach()
          const cur = this.get(surfaceId)
          if (cur && cur.kind === "app" && cur.activeRequestId === requestId) {
            cur.callerLost = true
            cur.callerLostReason = "disconnected"
            cur.updatedAt = Date.now()
            this.notify()
          }
          resolvePromise({
            status: "cancelled",
            submittedAt: Date.now(),
            requestId,
            reason: "disconnected",
          })
        }
        options.signal.addEventListener("abort", onAbort, { once: true })
        waiter.cleanup = () => options.signal?.removeEventListener("abort", onAbort)
      }
      this.appWaiters.set(surfaceId, waiter)
    })
  }

  private finishAppWaiter(surfaceId: string, submission: UiSubmission): void {
    const w = this.appWaiters.get(surfaceId)
    if (!w) return
    this.appWaiters.delete(surfaceId)
    if (w.timer) clearTimeout(w.timer)
    w.cleanup?.()
    w.resolve(submission)
  }

  private cancelAppWaiter(surfaceId: string, reason: "superseded" | "closed", now: number): void {
    const w = this.appWaiters.get(surfaceId)
    if (!w) return
    this.finishAppWaiter(surfaceId, {
      status: "cancelled",
      submittedAt: now,
      requestId: w.requestId,
      reason,
    })
  }

  private buildMarkdown(
    id: string,
    input: PresentMarkdownInput,
    existing: Surface | undefined,
    notes: Surface["notes"],
    createdAt: number,
    now: number,
  ): MarkdownSurface {
    const prev = existing && existing.kind === "markdown" ? existing : undefined
    if (input.resetChecklist) {
      this.humanChecklistEdits.delete(id)
    }
    let content = input.content
    let checklist = extractChecklist(content)
    const edits = this.humanChecklistEdits.get(id)
    if (edits && edits.size > 0 && checklist.length > 0) {
      const counts = new Map<string, number>()
      for (const item of checklist) {
        counts.set(item.text, (counts.get(item.text) ?? 0) + 1)
      }
      const checkedIndexes = new Set<number>()
      let changed = false
      for (const item of checklist) {
        const overridden = counts.get(item.text) === 1 && edits.has(item.text) ? edits.get(item.text)! : item.checked
        if (overridden !== item.checked) changed = true
        if (overridden) checkedIndexes.add(item.index)
      }
      if (changed) {
        const applied = applyChecklistState(content, checkedIndexes)
        content = applied.content
        checklist = applied.checklist
      }
    }
    return {
      id,
      kind: "markdown",
      title: input.title || "Document",
      content,
      checklist,
      ...(prev?.checklistDirty && !input.resetChecklist ? { checklistDirty: true } : {}),
      ...(prev?.checklistCollapsed !== undefined ? { checklistCollapsed: prev.checklistCollapsed } : {}),
      origin: input.origin,
      notes,
      unread: false,
      createdAt,
      updatedAt: now,
    }
  }

  private buildFileOrImage(
    id: string,
    input: PresentFileInput,
    notes: Surface["notes"],
    createdAt: number,
    now: number,
  ): FileSurface | ImageSurface {
    const absPath = resolve(input.origin?.cwd ?? process.cwd(), input.path)
    const ext = extname(absPath).toLowerCase()
    const title = input.title || basename(absPath)

    if (input.content === undefined && IMAGE_EXTS.has(ext) && ext !== ".svg") {
      return this.buildImage(
        id,
        {
          id,
          kind: "image",
          title,
          path: absPath,
          origin: input.origin,
          focus: input.focus,
        },
        notes,
        createdAt,
        now,
      )
    }

    let content = input.content
    let binary = false
    let sizeBytes: number | undefined
    const mimeHint = mimeHintFor(absPath)

    if (content === undefined) {
      try {
        const st = statSync(absPath)
        sizeBytes = st.size
        if (BINARY_EXTS.has(ext) || st.size > 2 * 1024 * 1024) {
          binary = true
        } else {
          const buf = readFileSync(absPath)
          if (looksBinaryBuffer(buf)) {
            binary = true
          } else {
            content = buf.toString("utf8")
          }
        }
      } catch (err) {
        content = `Unable to read file: ${(err as Error).message}`
      }
    } else {
      sizeBytes = Buffer.byteLength(content, "utf8")
    }

    return {
      id,
      kind: "file",
      title,
      path: absPath,
      content,
      binary,
      sizeBytes,
      mimeHint,
      highlightStart: input.highlightStart,
      highlightEnd: input.highlightEnd,
      origin: input.origin,
      notes,
      unread: false,
      createdAt,
      updatedAt: now,
    }
  }

  private buildDiff(
    id: string,
    input: PresentDiffInput,
    notes: Surface["notes"],
    createdAt: number,
    now: number,
  ): DiffSurface {
    const cwd = input.origin?.cwd ?? process.cwd()
    let rawDiff = input.diff
    let base = input.base
    let absPath = input.path ? resolve(cwd, input.path) : undefined
    let error: string | undefined

    if (rawDiff === undefined) {
      const computed = computeGitDiff({ path: input.path, base: input.base, cwd })
      rawDiff = computed.diff
      base = computed.base
      absPath = computed.path ?? absPath
      error = computed.error
    }

    const parsed = parseUnifiedDiff(rawDiff)
    const fallbackTitle = absPath
      ? `${basename(absPath)} (diff)`
      : parsed.files.length === 1
        ? `${basename(parsed.files[0]!)} (diff)`
        : base
          ? `Diff (${base})`
          : "Diff"

    return {
      id,
      kind: "diff",
      title: input.title || fallbackTitle,
      diff: rawDiff,
      ...(absPath ? { path: absPath } : {}),
      ...(base ? { base } : {}),
      lines: parsed.lines,
      added: parsed.added,
      removed: parsed.removed,
      files: parsed.files,
      ...(error ? { error } : {}),
      origin: input.origin,
      notes,
      unread: false,
      createdAt,
      updatedAt: now,
    }
  }

  private buildImage(
    id: string,
    input: PresentImageInput,
    notes: Surface["notes"],
    createdAt: number,
    now: number,
  ): ImageSurface {
    const absPath = resolve(input.origin?.cwd ?? process.cwd(), input.path)
    const title = input.title || basename(absPath)
    let sizeBytes: number | undefined
    let width: number | undefined
    let height: number | undefined
    let rgba: Uint8Array | undefined
    let error: string | undefined

    try {
      const buf = readFileSync(absPath)
      sizeBytes = buf.length
      if (isPngBuffer(buf)) {
        const decoded = decodePng(buf)
        width = decoded.width
        height = decoded.height
        rgba = decoded.rgba
      } else {
        error = `Inline preview supports PNG (${mimeHintFor(absPath)} detected). Press 'o' to open on host.`
      }
    } catch (err) {
      error = (err as Error).message
    }

    return {
      id,
      kind: "image",
      title,
      path: absPath,
      width,
      height,
      sizeBytes,
      caption: input.caption,
      rgba,
      error,
      origin: input.origin,
      notes,
      unread: false,
      createdAt,
      updatedAt: now,
    }
  }

  private buildTable(
    id: string,
    input: PresentTableInput,
    existing: Surface | undefined,
    notes: Surface["notes"],
    createdAt: number,
    now: number,
  ): TableSurface {
    const columns: TableColumnDef[] = input.columns.map((c) =>
      typeof c === "string" ? { key: c, label: c } : c,
    )
    const rows = input.rows.map((r, index) => {
      if (Array.isArray(r)) {
        return { id: String(index), cells: r.map((v) => String(v ?? "")) }
      }
      return {
        id: String(r.id ?? index),
        cells: columns.map((col) => {
          const val = r[col.key] ?? r[col.label]
          return val === undefined || val === null ? "" : String(val)
        }),
      }
    })

    const prev = existing && existing.kind === "table" ? existing : undefined
    return {
      id,
      kind: "table",
      title: input.title || "Table",
      columns,
      rows,
      filter: prev?.filter ?? "",
      sortColumn: prev?.sortColumn ?? -1,
      sortDir: prev?.sortDir ?? "asc",
      selectedRowId: prev?.selectedRowId ?? rows[0]?.id ?? "",
      highlightedRowId: prev?.highlightedRowId ?? rows[0]?.id ?? "",
      origin: input.origin,
      notes,
      unread: false,
      createdAt,
      updatedAt: now,
    }
  }

  private buildChart(
    id: string,
    input: PresentChartInput,
    notes: Surface["notes"],
    createdAt: number,
    now: number,
  ): ChartSurface {
    return {
      id,
      kind: "chart",
      title: input.title || "Chart",
      series: input.series.map((s) => ({
        name: s.name,
        values: s.values.map((v) => Number(v)),
        color: s.color,
      })),
      unit: input.unit,
      min: input.min,
      max: input.max,
      caption: input.caption,
      origin: input.origin,
      notes,
      unread: false,
      createdAt,
      updatedAt: now,
    }
  }

  private buildLog(
    id: string,
    input: PresentLogInput,
    existing: Surface | undefined,
    notes: Surface["notes"],
    createdAt: number,
    now: number,
  ): LogSurface {
    const prev = existing && existing.kind === "log" ? existing : undefined
    const lines = capLogLines(input.append && prev ? [...prev.lines, ...input.lines] : [...input.lines])
    return {
      id,
      kind: "log",
      title: input.title || "Log",
      lines,
      filter: prev?.filter ?? "",
      stickToEnd: prev?.stickToEnd ?? true,
      origin: input.origin,
      notes,
      unread: false,
      createdAt,
      updatedAt: now,
    }
  }

  private buildAsk(
    id: string,
    input: PresentAskInput,
    notes: Surface["notes"],
    createdAt: number,
    now: number,
  ): AskSurface {
    const options: AskOption[] = (input.options ?? []).map((o) =>
      typeof o === "string" ? { value: o, label: o } : o,
    )
    if (input.mode === "confirm" && options.length === 0) {
      options.push(
        { value: "confirm", label: input.confirmLabel || "Approve / Confirm" },
        { value: "cancel", label: input.cancelLabel || "Decline / Cancel" },
      )
    }
    const defaultSelect =
      typeof input.defaultValue === "string" ? input.defaultValue : (options[0]?.value ?? "")
    const defaultMulti = Array.isArray(input.defaultValue) ? [...input.defaultValue] : []
    const defaultText = typeof input.defaultValue === "string" ? input.defaultValue : ""

    return {
      id,
      kind: "ask",
      title: input.title || "Decision",
      mode: input.mode,
      prompt: input.prompt,
      context: input.context,
      options,
      defaultValue: input.defaultValue,
      placeholder: input.placeholder,
      confirmLabel: input.confirmLabel,
      cancelLabel: input.cancelLabel,
      draftSelect: defaultSelect,
      draftMulti: defaultMulti,
      draftText: defaultText,
      answer: { status: "pending" },
      origin: input.origin,
      notes,
      unread: false,
      createdAt,
      updatedAt: now,
    }
  }

  private buildUi(
    id: string,
    input: PresentUiInput,
    existing: Surface | undefined,
    notes: Surface["notes"],
    createdAt: number,
    now: number,
  ): UiSurface {
    const prev = existing && existing.kind === "ui" ? existing : undefined
    const preserve = input.preserveState !== false
    const incomingSpec: Spec | undefined = input.spec
      ? {
          ...input.spec,
          ...(input.state
            ? {
                state: {
                  ...(input.spec.state ?? {}),
                  ...input.state,
                },
              }
            : {}),
        }
      : undefined
    const spec: Spec = incomingSpec ?? prev?.spec ?? EMPTY_UI_SPEC

    const state: Record<string, unknown> = structuredClone(
      prev
        ? preserve
          ? {
              ...(incomingSpec?.state ?? {}),
              ...prev.state,
              ...(input.state ?? {}),
            }
          : {
              ...(incomingSpec?.state ?? {}),
              ...(input.state ?? {}),
            }
        : {
            ...(spec.state ?? {}),
            ...(input.state ?? {}),
          },
    )

    const effectiveStatePatch =
      input.statePatch || input.patchState
        ? { ...(input.patchState ?? {}), ...(input.statePatch ?? {}) }
        : undefined
    if (effectiveStatePatch) {
      for (const [key, value] of Object.entries(effectiveStatePatch)) {
        const path = key.startsWith("/") ? key : `/${key}`
        setByPath(state, path, value)
      }
    }

    const pendingUpdates: UiPendingUpdate[] = prev ? [...prev.pendingUpdates] : []
    const hasPatches = Boolean(input.patches && input.patches.length > 0)
    const hasStatePatch = Boolean(effectiveStatePatch && Object.keys(effectiveStatePatch).length > 0)
    const hasStateOverride = Boolean(input.state && Object.keys(input.state).length > 0)
    if (prev) {
      if (incomingSpec || hasPatches || hasStatePatch || hasStateOverride) {
        pendingUpdates.push({
          spec: input.spec,
          patches: hasPatches ? input.patches : undefined,
          statePatch: hasStatePatch ? effectiveStatePatch : hasStateOverride && !incomingSpec ? input.state : undefined,
          stateOverride: incomingSpec && hasStateOverride ? input.state : undefined,
          preserveState: preserve,
        })
      }
    } else if (hasPatches) {
      pendingUpdates.push({
        patches: input.patches,
        preserveState: true,
      })
    }

    const keepWaitingState = !input.wait && Boolean(prev && (this.uiWaiters.has(id) || prev.submission.status !== "idle"))
    const submission: UiSubmission = input.wait
      ? { status: "pending" }
      : keepWaitingState
        ? prev!.submission
        : { status: "idle" }

    return {
      id,
      kind: "ui",
      title: input.title || prev?.title || "Interactive UI",
      spec,
      revision: prev ? prev.revision + 1 : 1,
      state,
      pendingUpdates,
      lastAction: prev?.lastAction,
      submission,
      activeRequestId: input.wait ? undefined : keepWaitingState ? prev?.activeRequestId : undefined,
      callerLost: input.wait ? false : keepWaitingState ? prev?.callerLost : false,
      callerLostReason: input.wait ? undefined : keepWaitingState ? prev?.callerLostReason : undefined,
      origin: input.origin ?? prev?.origin,
      notes,
      unread: false,
      createdAt,
      updatedAt: now,
    }
  }

  private buildApp(
    id: string,
    input: PresentAppInput,
    existing: Surface | undefined,
    notes: Surface["notes"],
    createdAt: number,
    now: number,
  ): AppSurface {
    const prev = existing && existing.kind === "app" ? existing : undefined
    const resolvedPath = input.path ? resolve(input.path) : undefined
    const hasNewSource = Boolean(resolvedPath || input.code !== undefined)
    const entryPath = resolvedPath ?? (input.code !== undefined ? undefined : prev?.entryPath)
    const code = input.code !== undefined ? input.code : resolvedPath ? undefined : prev?.code

    // Live state patch onto an existing running app without restarting its worker when no new source was sent.
    const stateOnlyUpdate = Boolean(prev && !hasNewSource)
    const revision = prev ? (stateOnlyUpdate ? prev.revision : prev.revision + 1) : 1
    const stateRevision = prev ? (input.state ? prev.stateRevision + 1 : prev.stateRevision) : 1
    const state: Record<string, unknown> = stateOnlyUpdate
      ? { ...prev!.state, ...(input.state ?? {}) }
      : { ...(input.state ?? {}) }

    const keepAppWaitState = !input.wait && Boolean(prev && (this.appWaiters.has(id) || (prev.submission.status !== "idle" && stateOnlyUpdate)))
    const submission: UiSubmission = input.wait
      ? { status: "pending" }
      : keepAppWaitState
        ? prev!.submission
        : { status: "idle" }

    const defaultTitle = entryPath ? basename(entryPath) : "Custom App"

    return {
      id,
      kind: "app",
      title: input.title || prev?.title || defaultTitle,
      entryPath,
      code,
      revision,
      stateRevision,
      state,
      customSummary: stateOnlyUpdate ? prev?.customSummary : undefined,
      hints: stateOnlyUpdate ? prev?.hints : undefined,
      captureKeys: stateOnlyUpdate ? prev?.captureKeys : undefined,
      submission,
      activeRequestId: input.wait ? undefined : keepAppWaitState ? prev?.activeRequestId : undefined,
      callerLost: input.wait ? false : keepAppWaitState ? prev?.callerLost : false,
      callerLostReason: input.wait ? undefined : keepAppWaitState ? prev?.callerLostReason : undefined,
      runtimeStatus: stateOnlyUpdate ? prev!.runtimeStatus : "starting",
      runtimeError: stateOnlyUpdate ? prev?.runtimeError : undefined,
      origin: input.origin ?? prev?.origin,
      notes,
      unread: false,
      createdAt,
      updatedAt: now,
    }
  }

  private buildActivity(
    id: string,
    input: PresentActivityInput,
    existing: Surface | undefined,
    notes: Surface["notes"],
    createdAt: number,
    now: number,
  ): ActivitySurface {
    const prev = existing && existing.kind === "activity" ? existing : undefined
    const incoming = Array.isArray(input.events) ? input.events : []
    let combined: ActivityEvent[]
    if (input.append && prev) {
      const seen = new Set(prev.events.map((e) => e.id))
      combined = [...prev.events]
      for (const ev of incoming) {
        if (!seen.has(ev.id)) {
          seen.add(ev.id)
          combined.push(ev)
        }
      }
    } else {
      combined = [...incoming]
    }
    const bounded = combined.length > 1500 ? combined.slice(-1500) : combined

    return {
      id,
      kind: "activity",
      title: input.title || prev?.title || "Activity",
      events: bounded,
      viewMode: input.viewMode ?? prev?.viewMode ?? "milestones",
      filter: prev?.filter ?? "",
      highlightedId: prev?.highlightedId ?? "",
      expandedIds: prev?.expandedIds ? [...prev.expandedIds] : [],
      stickToEnd: prev?.stickToEnd ?? true,
      origin: input.origin ?? prev?.origin,
      notes,
      unread: false,
      createdAt,
      updatedAt: now,
    }
  }

  listSummaries(): SurfaceSummary[] {
    return this.surfaces.map((s) => ({
      id: s.id,
      kind: s.kind,
      title: s.title,
      unread: s.unread,
      active: s.id === this.activeId,
      notesCount: s.notes.length,
      updatedAt: s.updatedAt,
      origin: s.origin,
      status:
        s.kind === "ask"
          ? s.answer.status
          : s.kind === "ui" && s.submission.status !== "idle"
            ? s.submission.status
            : s.kind === "app"
              ? s.runtimeStatus === "error"
                ? "error"
                : s.submission.status !== "idle"
                  ? s.submission.status
                  : s.runtimeStatus
              : s.kind === "activity"
                ? (() => {
                    const stats = aggregateActivity(s.events).stats
                    return stats.running > 0 ? "running" : stats.errors > 0 ? "error" : undefined
                  })()
                : undefined,
    }))
  }

  /** Compact receipt returned by `present` calls so MCP/CLI callers do not echo whole files or documents back into context. */
  serializeReceipt(surface: Surface): Record<string, unknown> {
    const base: Record<string, unknown> = {
      id: surface.id,
      kind: surface.kind,
      title: surface.title,
      active: surface.id === this.activeId,
      notesCount: surface.notes.length,
      updatedAt: surface.updatedAt,
    }
    switch (surface.kind) {
      case "markdown": {
        const checked = surface.checklist.filter((c) => c.checked).length
        return {
          ...base,
          bytes: Buffer.byteLength(surface.content, "utf8"),
          lines: surface.content ? surface.content.split(/\r?\n/).length : 0,
          ...(surface.checklist.length > 0
            ? { checklist: { checked, total: surface.checklist.length } }
            : {}),
        }
      }
      case "file":
        return {
          ...base,
          path: surface.path,
          binary: surface.binary,
          ...(surface.sizeBytes !== undefined ? { sizeBytes: surface.sizeBytes } : {}),
          ...(surface.content !== undefined ? { lines: surface.content.split(/\r?\n/).length } : {}),
          ...(surface.highlightStart !== undefined ? { highlightStart: surface.highlightStart } : {}),
          ...(surface.highlightEnd !== undefined ? { highlightEnd: surface.highlightEnd } : {}),
        }
      case "diff":
        return {
          ...base,
          ...(surface.path ? { path: surface.path } : {}),
          ...(surface.base ? { base: surface.base } : {}),
          filesCount: surface.files.length,
          added: surface.added,
          removed: surface.removed,
          linesCount: surface.lines.length,
          ...(surface.error ? { error: surface.error } : {}),
        }
      case "image":
        return {
          ...base,
          path: surface.path,
          ...(surface.width !== undefined ? { width: surface.width } : {}),
          ...(surface.height !== undefined ? { height: surface.height } : {}),
          ...(surface.sizeBytes !== undefined ? { sizeBytes: surface.sizeBytes } : {}),
          hasPixels: Boolean(surface.rgba),
          ...(surface.error ? { error: surface.error } : {}),
        }
      case "table":
        return {
          ...base,
          rowCount: surface.rows.length,
          columnCount: surface.columns.length,
        }
      case "chart":
        return {
          ...base,
          seriesCount: surface.series.length,
          ...(surface.unit ? { unit: surface.unit } : {}),
        }
      case "log":
        return {
          ...base,
          lineCount: surface.lines.length,
        }
      case "ask":
        return {
          ...base,
          mode: surface.mode,
          status: surface.answer.status,
          ...(surface.activeRequestId ? { requestId: surface.activeRequestId } : {}),
        }
      case "ui":
        return {
          ...base,
          status: surface.submission.status,
          stateKeys: Object.keys(surface.state),
          ...(surface.activeRequestId ? { requestId: surface.activeRequestId } : {}),
        }
      case "app":
        return {
          ...base,
          ...(surface.entryPath ? { entryPath: surface.entryPath } : {}),
          revision: surface.revision,
          stateRevision: surface.stateRevision,
          runtimeStatus: surface.runtimeStatus,
          status: surface.submission.status,
          ...(surface.activeRequestId ? { requestId: surface.activeRequestId } : {}),
        }
      case "activity": {
        const agg = aggregateActivity(surface.events)
        return {
          ...base,
          eventCount: surface.events.length,
          stats: agg.stats,
          activityMode: agg.stats.hooksActive ? "hooks" : "agent",
        }
      }
    }
  }

  serializeSurface(surface: Surface): Record<string, unknown> {
    if (surface.kind === "diff") {
      const { lines: _omitLines, ...rest } = surface
      return { ...rest, linesCount: surface.lines.length }
    }
    if (surface.kind === "image") {
      const { rgba: _omit, ...rest } = surface
      return { ...rest, hasPixels: Boolean(surface.rgba) }
    }
    if (surface.kind === "app") {
      const { code: rawCode, ...rest } = surface
      return { ...rest, hasInlineCode: Boolean(rawCode), codeLength: rawCode?.length ?? 0 }
    }
    if (surface.kind === "table") {
      const selected = surface.rows.find((r) => r.id === surface.selectedRowId)
      const highlighted = surface.rows.find((r) => r.id === surface.highlightedRowId)
      return {
        id: surface.id,
        kind: surface.kind,
        title: surface.title,
        filter: surface.filter,
        sortColumn: surface.sortColumn,
        sortDir: surface.sortDir,
        rowCount: surface.rows.length,
        columns: surface.columns,
        selectedRow: selected,
        highlightedRow: highlighted,
        notes: surface.notes,
        origin: surface.origin,
        updatedAt: surface.updatedAt,
      }
    }
    if (surface.kind === "log") {
      return {
        id: surface.id,
        kind: surface.kind,
        title: surface.title,
        lineCount: surface.lines.length,
        filter: surface.filter,
        tail: surface.lines.slice(-20),
        notes: surface.notes,
        origin: surface.origin,
        updatedAt: surface.updatedAt,
      }
    }
    if (surface.kind === "activity") {
      const agg = aggregateActivity(surface.events)
      return {
        id: surface.id,
        kind: surface.kind,
        title: surface.title,
        viewMode: surface.viewMode,
        filter: surface.filter,
        highlightedId: surface.highlightedId,
        highlighted: describeActivitySelection(surface),
        stats: agg.stats,
        activityMode: agg.stats.hooksActive ? "hooks" : "agent",
        recentMilestones: agg.rows
          .filter((r) => r.rowType !== "phase")
          .slice(-12)
          .map((r) => ({
            id: r.id,
            phase: r.phase,
            kind: r.kind,
            status: r.status,
            title: r.title,
            artifacts: r.artifacts.map((a) => a.label),
          })),
        filesTouched: agg.files.slice(0, 20).map((f) => ({
          path: f.displayPath,
          action: f.action,
          edits: f.edits,
          added: f.added,
          removed: f.removed,
        })),
        notes: surface.notes,
        origin: surface.origin,
        updatedAt: surface.updatedAt,
      }
    }
    return { ...surface }
  }

  serializeState(surfaceId?: string): Record<string, unknown> {
    if (surfaceId) {
      const s = this.get(surfaceId)
      if (!s) return { error: `Surface "${surfaceId}" not found` }
      return this.serializeSurface(s)
    }
    const active = this.activeSurface()
    const act = this.activityInfo()
    return {
      session: this.session,
      activeId: this.activeId,
      activityMode: act.activityMode,
      hooksActive: act.hooksActive,
      hookHarnesses: act.harnesses,
      surfaces: this.listSummaries(),
      active: active ? this.serializeSurface(active) : null,
    }
  }
}

export function sortTableRows(surface: TableSurface): { id: string; cells: string[] }[] {
  const rows = [...surface.rows]
  if (surface.sortColumn < 0 || surface.sortColumn >= surface.columns.length) {
    return rows
  }
  const col = surface.sortColumn
  const dir = surface.sortDir === "asc" ? 1 : -1
  rows.sort((a, b) => {
    const av = a.cells[col] ?? ""
    const bv = b.cells[col] ?? ""
    const an = Number.parseFloat(av.replace(/[,%$]/g, ""))
    const bn = Number.parseFloat(bv.replace(/[,%$]/g, ""))
    if (!Number.isNaN(an) && !Number.isNaN(bn) && /^\s*[-+]?[\d.,]+/.test(av) && /^\s*[-+]?[\d.,]+/.test(bv)) {
      return (an - bn) * dir
    }
    return av.localeCompare(bv) * dir
  })
  return rows
}

function compactQuote(raw: string, maxLen = 120): string {
  const flat = raw.replace(/\s+/g, " ").trim()
  if (flat.length <= maxLen) return `"${flat}"`
  return `"${flat.slice(0, Math.max(1, maxLen - 1)).trimEnd()}…"`
}

/**
 * Captures a concise snapshot of the surface's active state/selection at the moment a note is created.
 */
export function captureNoteContext(surface: Surface): string | undefined {
  if (surface.kind === "ui") {
    const entries = Object.entries(surface.state)
    if (entries.length === 0) return undefined
    return entries.map(([k, v]) => `${k}=${JSON.stringify(v)}`).join(", ")
  }
  if (surface.kind === "app") {
    if (surface.customSummary) return surface.customSummary
    const entries = Object.entries(surface.state)
    if (entries.length === 0) return undefined
    return entries.map(([k, v]) => `${k}=${JSON.stringify(v)}`).join(", ")
  }
  if (surface.kind === "table") {
    const row =
      surface.rows.find((r) => r.id === surface.selectedRowId) ??
      surface.rows.find((r) => r.id === surface.highlightedRowId)
    if (row) {
      const first = row.cells[0] ?? row.id
      const second = row.cells[1]
      return second ? `${first} (${second})` : first
    }
    return surface.filter ? `filter="${surface.filter}"` : undefined
  }
  if (surface.kind === "file") {
    const name = basename(surface.path)
    if (surface.selection?.text) {
      const s = surface.selection.startLine
      const e = surface.selection.endLine
      const range = s !== undefined ? `:L${s}${e && e !== s ? `-${e}` : ""}` : ""
      return `${name}${range} ${compactQuote(surface.selection.text, 80)}`
    }
    if (surface.highlightStart !== undefined) {
      const range =
        surface.highlightEnd && surface.highlightEnd !== surface.highlightStart
          ? `L${surface.highlightStart}-${surface.highlightEnd}`
          : `L${surface.highlightStart}`
      return `${name}:${range}`
    }
    return name
  }
  if (surface.kind === "diff") {
    const fileName = surface.selection?.filePath || (surface.path ? basename(surface.path) : surface.files[0])
    if (surface.selection?.text) {
      const s = surface.selection.startLine
      const e = surface.selection.endLine
      const range = s !== undefined ? `:L${s}${e && e !== s ? `-${e}` : ""}` : ""
      return `${fileName ? `${fileName}${range} ` : ""}${compactQuote(surface.selection.text, 80)}`
    }
    return fileName
      ? `${fileName} (${surface.base || "diff"} +${surface.added} -${surface.removed})`
      : `${surface.base || "diff"} +${surface.added} -${surface.removed}`
  }
  if (surface.kind === "markdown") {
    if (surface.selection?.text) {
      return compactQuote(surface.selection.text, 100)
    }
    if (surface.checklist.length > 0) {
      const done = surface.checklist.filter((c) => c.checked).length
      return `${done}/${surface.checklist.length} checked`
    }
    return undefined
  }
  if (surface.kind === "log") {
    return surface.filter ? `filter="${surface.filter}"` : undefined
  }
  if (surface.kind === "ask") {
    return surface.answer.status === "submitted"
      ? `answer=${JSON.stringify(surface.answer.value)}`
      : undefined
  }
  if (surface.kind === "activity") {
    return describeActivitySelection(surface)
  }
  return undefined
}

function shallowStateEqual(a: Record<string, unknown>, b: Record<string, unknown>): boolean {
  const ka = Object.keys(a)
  const kb = Object.keys(b)
  if (ka.length !== kb.length) return false
  for (const k of ka) {
    if (JSON.stringify(a[k]) !== JSON.stringify(b[k])) return false
  }
  return true
}

export interface FeedbackFormatOptions {
  /** Emit only this newly added note under the current state (used on `n` -> Enter). */
  singleNote?: SurfaceNote
  /** Include already-transmitted notes as well (used for clipboard copy `y`). */
  includeAllNotes?: boolean
}

/**
 * Formats a compact, clean feedback message for human -> agent push-back.
 * By default omits notes already transmitted to the agent pane so consecutive sends never duplicate them.
 */
export function formatFeedbackSummary(surface: Surface, options?: FeedbackFormatOptions): string {
  const singleNote = options?.singleNote
  const lines: string[] = [`[bypane · ${surface.title} (${surface.kind})]`]

  if (surface.kind === "markdown") {
    const hasQuote = Boolean(surface.selection?.text)
    if (hasQuote) {
      lines.push(`Quote: ${compactQuote(surface.selection!.text, 280)}`)
    }
    const pendingNotes = singleNote
      ? [singleNote]
      : options?.includeAllNotes
        ? surface.notes
        : surface.notes.filter((n) => n.sentAt === undefined)
    const includeChecklist =
      surface.checklist.length > 0 &&
      !hasQuote &&
      (Boolean(options?.includeAllNotes) ||
        Boolean(surface.checklistDirty) ||
        pendingNotes.length === 0)
    if (includeChecklist) {
      const done = surface.checklist.filter((c) => c.checked).map((c) => c.text)
      const todo = surface.checklist.filter((c) => !c.checked).map((c) => c.text)
      if (done.length > 0) lines.push(`Checked (${done.length}): ${done.join("; ")}`)
      if (todo.length > 0) lines.push(`Unchecked (${todo.length}): ${todo.join("; ")}`)
    }
  } else if (surface.kind === "file") {
    const start = surface.selection?.startLine ?? surface.highlightStart
    const end = surface.selection?.endLine ?? surface.highlightEnd
    const range = start !== undefined ? `:${start}${end && end !== start ? `-${end}` : ""}` : ""
    lines.push(`File: ${surface.path}${range}`)
    if (surface.selection?.text) {
      lines.push(`Quote: ${compactQuote(surface.selection.text, 280)}`)
    }
  } else if (surface.kind === "diff") {
    const target = surface.selection?.filePath ?? surface.path ?? (surface.files.length === 1 ? surface.files[0] : undefined)
    const start = surface.selection?.startLine
    const end = surface.selection?.endLine
    const range = start !== undefined ? `:${start}${end && end !== start ? `-${end}` : ""}` : ""
    const stats = `+${surface.added} -${surface.removed}`
    lines.push(
      `Diff: ${target ? `${target}${range}` : `${surface.files.length} files`} (${surface.base ? `${surface.base} · ` : ""}${stats})`,
    )
    if (surface.selection?.text) {
      lines.push(`Quote: ${compactQuote(surface.selection.text, 280)}`)
    }
  } else if (surface.kind === "image") {
    lines.push(`Image: ${surface.path}`)
    if (surface.caption) lines.push(`Caption: ${surface.caption}`)
  } else if (surface.kind === "table") {
    const row =
      surface.rows.find((r) => r.id === surface.selectedRowId) ??
      surface.rows.find((r) => r.id === surface.highlightedRowId)
    if (row) {
      const pairs = surface.columns.map((c, i) => `${c.label}=${row.cells[i] ?? ""}`)
      lines.push(`Selected row: ${pairs.join(", ")}`)
    }
    if (surface.filter) lines.push(`Filter: "${surface.filter}"`)
  } else if (surface.kind === "chart") {
    const stats = surface.series.map((s) => {
      const last = s.values[s.values.length - 1]
      return `${s.name}=${last ?? "n/a"}${surface.unit ? ` ${surface.unit}` : ""}`
    })
    lines.push(`Series: ${stats.join(", ")}`)
  } else if (surface.kind === "log") {
    lines.push(`Lines: ${surface.lines.length}${surface.filter ? ` (filter: "${surface.filter}")` : ""}`)
  } else if (surface.kind === "ask") {
    if (surface.answer.status === "submitted") {
      lines.push(`Answer: ${JSON.stringify(surface.answer.value)}`)
    } else {
      lines.push(`Status: ${surface.answer.status}`)
    }
  } else if (surface.kind === "ui") {
    const entries = Object.entries(surface.state)
    if (entries.length > 0) {
      const formatted = entries.map(([k, v]) => `${k}=${JSON.stringify(v)}`).join(", ")
      lines.push(`State: ${formatted}`)
    }
    if (!singleNote) {
      if (
        surface.submission.status === "submitted" &&
        shallowStateEqual(surface.state, surface.submission.state)
      ) {
        lines.push(`Submitted action: ${surface.submission.action}`)
        if (surface.submission.result !== undefined) {
          lines.push(`Result: ${JSON.stringify(surface.submission.result)}`)
        }
      } else if (surface.lastAction && surface.submission.status !== "submitted") {
        lines.push(`Last action: ${surface.lastAction.action}`)
      }
    }
  } else if (surface.kind === "app") {
    if (surface.customSummary) {
      lines.push(`Summary: ${surface.customSummary}`)
    }
    const entries = Object.entries(surface.state)
    if (entries.length > 0) {
      const formatted = entries.map(([k, v]) => `${k}=${JSON.stringify(v)}`).join(", ")
      lines.push(`State: ${formatted}`)
    }
    if (
      !singleNote &&
      surface.submission.status === "submitted" &&
      shallowStateEqual(surface.state, surface.submission.state)
    ) {
      lines.push(`Submitted action: ${surface.submission.action}`)
    }
  } else if (surface.kind === "activity") {
    const selected = describeActivitySelection(surface)
    if (selected) {
      lines.push(`Selected step: ${selected}`)
    }
    const stats = aggregateActivity(surface.events).stats
    lines.push(
      `Summary: ${stats.milestones} milestones, ${stats.filesEdited} files edited (+${stats.added} -${stats.removed}), mode=${stats.hooksActive ? "hooks" : "agent"}`,
    )
    if (surface.filter) lines.push(`Filter: "${surface.filter}"`)
  }

  if (singleNote) {
    lines.push(`Note: ${singleNote.text}`)
  } else {
    const notes = options?.includeAllNotes
      ? surface.notes
      : surface.notes.filter((n) => n.sentAt === undefined)
    if (notes.length > 0) {
      lines.push(notes.length > 1 ? `Notes (${notes.length}):` : "Notes:")
      for (const n of notes) {
        lines.push(`- ${n.context ? `[${n.context}] ` : ""}${n.text}`)
      }
    }
  }

  return lines.join("\n")
}
