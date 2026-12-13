import type { ActionBinding, JsonPatch, Spec, StateModel } from "@json-render/core"
import {
  type ComponentRegistry,
  type ComponentRenderContext,
  createSession,
  renderSession,
  standardComponents,
  type TuiSession,
} from "@json-render/tui"
import { type Frame, inset, type Rect, split, text, truncate } from "tui"
import {
  Segmented,
  type SegmentedOption,
  Slider,
  Timeline,
  type TimelineItem,
  Toggle,
} from "./primitives.ts"
import type { WorkspaceStore } from "./state.ts"
import type { UiSurface } from "./types.ts"

export const EMPTY_UI_SPEC: Spec = {
  root: "empty",
  elements: {
    empty: {
      type: "Text",
      props: { content: "(empty ui surface)", tone: "muted" },
      children: [],
    },
  },
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return Boolean(v) && typeof v === "object" && !Array.isArray(v)
}

function cloneJson<T>(value: T): T {
  if (value === undefined) return value
  return structuredClone(value)
}

function cloneState(state: StateModel): Record<string, unknown> {
  return isRecord(state) ? cloneJson({ ...state }) : {}
}

function normalizeOptions(raw: unknown): SegmentedOption[] {
  if (!Array.isArray(raw)) return []
  const out: SegmentedOption[] = []
  for (const item of raw) {
    if (typeof item === "string") {
      out.push({ value: item, label: item })
    } else if (isRecord(item) && typeof item.value === "string") {
      out.push({
        value: item.value,
        label: typeof item.label === "string" ? item.label : item.value,
      })
    }
  }
  return out
}

function normalizeTimelineItems(raw: unknown): TimelineItem[] {
  if (!Array.isArray(raw)) return []
  const out: TimelineItem[] = []
  for (const item of raw) {
    if (!isRecord(item)) continue
    const id = typeof item.id === "string" ? item.id : String(item.id ?? out.length)
    const label = typeof item.label === "string" ? item.label : id
    const status =
      item.status === "done" ||
      item.status === "active" ||
      item.status === "pending" ||
      item.status === "warn" ||
      item.status === "error"
        ? item.status
        : undefined
    out.push({
      id,
      label,
      status,
      start: typeof item.start === "number" ? item.start : undefined,
      end: typeof item.end === "number" ? item.end : undefined,
      meta: typeof item.meta === "string" ? item.meta : undefined,
      detail: typeof item.detail === "string" ? item.detail : undefined,
    })
  }
  return out
}

function defaultCustomSize(type: string, props: Record<string, unknown>): number | undefined {
  if (typeof props.size === "number" && Number.isInteger(props.size) && props.size !== 0) {
    return undefined
  }
  switch (type) {
    case "Slider":
      return 2
    case "Toggle":
      return 1
    case "Segmented":
      return props.label ? 2 : 1
    case "Timeline": {
      if (typeof props.rows === "number" && Number.isInteger(props.rows) && props.rows > 0) {
        return props.rows
      }
      const count = Array.isArray(props.items) ? props.items.length : 3
      const extra = props.mode === "gantt" ? 1 : 0
      return Math.max(3, count + extra)
    }
    default:
      return undefined
  }
}

function stripHumanActions(binding: unknown): unknown {
  if (Array.isArray(binding)) {
    const filtered = binding.filter(
      (b) => !(isRecord(b) && (b.action === "submit" || b.action === "exit" || b.action === "send")),
    )
    return filtered.length > 0 ? filtered : undefined
  }
  if (isRecord(binding) && (binding.action === "submit" || binding.action === "exit" || binding.action === "send")) {
    return undefined
  }
  return binding
}

function sanitizeWatch(watch: unknown): Record<string, unknown> | undefined {
  if (!isRecord(watch)) return undefined
  const out: Record<string, unknown> = {}
  for (const [path, binding] of Object.entries(watch)) {
    const cleaned = stripHumanActions(binding)
    if (cleaned !== undefined) {
      out[path] = cleaned
    }
  }
  return Object.keys(out).length > 0 ? out : undefined
}

function collectHorizontalChildren(elements: unknown): Set<string> {
  const horizontal = new Set<string>()
  if (!isRecord(elements)) return horizontal
  for (const rawEl of Object.values(elements)) {
    if (!isRecord(rawEl) || rawEl.type !== "Stack") continue
    if (isRecord(rawEl.props) && rawEl.props.direction === "horizontal" && Array.isArray(rawEl.children)) {
      for (const childKey of rawEl.children) {
        if (typeof childKey === "string") horizontal.add(childKey)
      }
    }
  }
  return horizontal
}

function normalizeElement(el: unknown, inHorizontalStack = false): unknown {
  if (!isRecord(el) || typeof el.type !== "string") return el
  const props = isRecord(el.props) ? { ...el.props } : {}
  if (!inHorizontalStack) {
    const autoSize = defaultCustomSize(el.type, props)
    if (autoSize !== undefined) {
      props.size = autoSize
    }
  }
  const normalized: Record<string, unknown> = {
    ...el,
    props,
    children: Array.isArray(el.children) ? el.children : [],
  }
  if ("watch" in normalized) {
    const cleanedWatch = sanitizeWatch(normalized.watch)
    if (cleanedWatch) {
      normalized.watch = cleanedWatch
    } else {
      delete normalized.watch
    }
  }
  return normalized
}

/**
 * Clones a `@json-render/tui` spec and fills in intrinsic `props.size` defaults
 * for bypane's custom controls (`Slider`, `Toggle`, `Segmented`, `Timeline`)
 * in vertical layouts, since `@json-render/tui`'s layout engine treats unknown
 * types as flex (-1). Children of horizontal stacks stay flex so they do not
 * collapse to row-sized column widths.
 */
export function normalizeSpecForBypane(spec: Spec): Spec {
  const cloned = cloneJson(spec)
  const horizontalChildren = collectHorizontalChildren(cloned.elements)
  const elements: Spec["elements"] = {}
  if (isRecord(cloned.elements)) {
    for (const [key, rawEl] of Object.entries(cloned.elements)) {
      elements[key] = normalizeElement(rawEl, horizontalChildren.has(key)) as Spec["elements"][string]
    }
  }
  return {
    ...cloned,
    elements,
  }
}

function normalizePatchForBypane(patch: JsonPatch, currentSpec?: Spec | null): JsonPatch {
  if ((patch.op === "add" || patch.op === "replace") && typeof patch.path === "string") {
    if (patch.path === "" && isRecord(patch.value) && typeof patch.value.root === "string" && isRecord(patch.value.elements)) {
      return {
        ...patch,
        value: normalizeSpecForBypane(patch.value as unknown as Spec),
      }
    }
    if (patch.path === "/elements" && isRecord(patch.value)) {
      const horizontalChildren = collectHorizontalChildren(patch.value)
      const elements: Record<string, unknown> = {}
      for (const [key, rawEl] of Object.entries(patch.value)) {
        elements[key] = normalizeElement(rawEl, horizontalChildren.has(key))
      }
      return {
        ...patch,
        value: elements,
      }
    }
    const elMatch = /^\/elements\/([^/]+)$/.exec(patch.path)
    if (elMatch && isRecord(patch.value) && typeof patch.value.type === "string") {
      const horizontalChildren = collectHorizontalChildren(currentSpec?.elements)
      return {
        ...patch,
        value: normalizeElement(patch.value, horizontalChildren.has(elMatch[1]!)),
      }
    }
    if (/^\/elements\/[^/]+\/watch$/.test(patch.path)) {
      return {
        ...patch,
        value: sanitizeWatch(patch.value) ?? {},
      }
    }
    if (/^\/elements\/[^/]+\/watch\/.+/.test(patch.path)) {
      const cleaned = stripHumanActions(patch.value)
      return {
        ...patch,
        value: cleaned ?? [],
      }
    }
  }
  return patch
}

function renderBypaneSlider(ctx: ComponentRenderContext): void {
  const p = ctx.node.props
  const min = typeof p.min === "number" && Number.isFinite(p.min) ? p.min : 0
  const max = typeof p.max === "number" && Number.isFinite(p.max) && p.max > min ? p.max : min + 100
  const step = typeof p.step === "number" && p.step > 0 ? p.step : 1
  const label = typeof p.label === "string" ? p.label : ""
  const unit = typeof p.unit === "string" ? p.unit : undefined
  const bound = ctx.readBinding("value")
  const raw = bound !== undefined ? bound : p.value
  const value = typeof raw === "number" && Number.isFinite(raw) ? raw : min

  Slider.Root(
    ctx.frame,
    {
      id: ctx.node.id,
      label,
      min,
      max,
      step,
      unit,
      value,
      onValueChange: (next) => {
        ctx.writeBinding("value", next)
        ctx.emit("change")
      },
    },
    (root) => Slider.Track(root, ctx.rect),
  )
}

function renderBypaneToggle(ctx: ComponentRenderContext): void {
  const p = ctx.node.props
  const label = typeof p.label === "string" ? p.label : ""
  const onLabel = typeof p.onLabel === "string" ? p.onLabel : undefined
  const offLabel = typeof p.offLabel === "string" ? p.offLabel : undefined
  const description = typeof p.description === "string" ? p.description : undefined
  const bound = ctx.readBinding("value")
  const raw = bound !== undefined ? bound : p.value
  const value = Boolean(raw)

  Toggle.Root(
    ctx.frame,
    {
      id: ctx.node.id,
      label,
      onLabel,
      offLabel,
      description,
      value,
      onValueChange: (next) => {
        ctx.writeBinding("value", next)
        ctx.emit("change")
      },
    },
    (root) => Toggle.Switch(root, ctx.rect),
  )
}

function renderBypaneSegmented(ctx: ComponentRenderContext): void {
  const p = ctx.node.props
  const label = typeof p.label === "string" ? p.label : undefined
  const options = normalizeOptions(p.options)
  const bound = ctx.readBinding("value")
  const raw = bound !== undefined ? bound : p.value
  const value = typeof raw === "string" ? raw : (options[0]?.value ?? "")

  Segmented.Root(
    ctx.frame,
    {
      id: ctx.node.id,
      label,
      options,
      value,
      onValueChange: (next) => {
        ctx.writeBinding("value", next)
        ctx.emit("change")
      },
    },
    (root) => Segmented.Group(root, ctx.rect),
  )
}

function renderBypaneTimeline(ctx: ComponentRenderContext): void {
  const p = ctx.node.props
  const label = typeof p.label === "string" ? p.label : undefined
  const mode: "steps" | "gantt" = p.mode === "gantt" ? "gantt" : "steps"
  const items = normalizeTimelineItems(p.items)
  const min = typeof p.min === "number" ? p.min : undefined
  const max = typeof p.max === "number" ? p.max : undefined
  const unit = typeof p.unit === "string" ? p.unit : undefined
  const bound = ctx.readBinding("value")
  const raw = bound !== undefined ? bound : p.value
  const value = typeof raw === "string" ? raw : (items[0]?.id ?? "")

  Timeline.Root(
    ctx.frame,
    {
      id: ctx.node.id,
      label,
      mode,
      items,
      min,
      max,
      unit,
      value,
      onValueChange: (next) => {
        ctx.writeBinding("value", next)
        ctx.emit("change")
      },
    },
    (root) => Timeline.Track(root, ctx.rect),
  )
}

/**
 * Full `@json-render/tui` component registry for bypane:
 * all 16 standard widgets plus bypane's 4 custom controls.
 */
export const bypaneComponentRegistry: ComponentRegistry = {
  ...standardComponents,
  Slider: renderBypaneSlider,
  Toggle: renderBypaneToggle,
  Segmented: renderBypaneSegmented,
  Timeline: renderBypaneTimeline,
}

let nextUiFrameSerial = 1_000_000

/**
 * Creates a lightweight Frame proxy that overrides `rect` to `subRect` and
 * `serial` to a per-surface ID so `@json-render/tui`'s `renderSession` draws
 * strictly inside bypane's tab body and isolates uncontrolled widget state
 * across UI tabs.
 */
function createSubRectFrame(frame: Frame, subRect: Rect, serial?: number): Frame {
  return new Proxy(frame, {
    get(target, prop, receiver) {
      if (prop === "rect") return subRect
      if (prop === "serial" && serial !== undefined) return serial
      const value = Reflect.get(target, prop, receiver)
      return typeof value === "function" ? value.bind(target) : value
    },
    set(target, prop, value) {
      return Reflect.set(target, prop, value, target)
    },
  })
}

export interface UiSessionHooks {
  onUiSubmit?: (surface: UiSurface) => void
  onUiSend?: (surface: UiSurface, message?: string) => void
  onRedraw?: () => void
}

interface ManagedSession {
  session: TuiSession
  unsubscribe: () => void
  closedHandled: boolean
  renderedOpenModal?: boolean
  frameSerial: number
}

function bindingHasHumanAction(binding: ActionBinding | ActionBinding[] | undefined): boolean {
  if (!binding) return false
  const list = Array.isArray(binding) ? binding : [binding]
  return list.some((b) => b && (b.action === "submit" || b.action === "exit" || b.action === "send"))
}

function isDialogOpen(session: TuiSession, props: Record<string, unknown>): boolean {
  const open = props.open
  if (open === true) return true
  if (isRecord(open)) {
    const path =
      typeof open.$bindState === "string"
        ? open.$bindState
        : typeof open.$state === "string"
          ? open.$state
          : undefined
    if (path) {
      return Boolean(session.getValue(path))
    }
  }
  return false
}

/**
 * Manages one live `@json-render/tui` `TuiSession` per `ui` surface ID.
 * Handles in-place spec updates, streaming JSON patches, statePatch sync,
 * custom action bridging (`submit`, `send`, `toast`, `exit`), and cleanup.
 */
export class UiSessionManager {
  private readonly sessions = new Map<string, ManagedSession>()
  private readonly store: WorkspaceStore
  private readonly hooks: UiSessionHooks
  private syncing = false

  constructor(store: WorkspaceStore, hooks: UiSessionHooks = {}) {
    this.store = store
    this.hooks = hooks
  }

  private createManaged(surface: UiSurface): ManagedSession {
    const normalizedSpec = normalizeSpecForBypane(surface.spec)
    const initialState: StateModel = {
      ...(isRecord(normalizedSpec.state) ? cloneJson(normalizedSpec.state) : {}),
      ...cloneJson(surface.state),
    }

    const session = createSession({
      spec: { ...normalizedSpec, state: cloneJson(initialState) },
      state: initialState,
      actions: {
        submit: (params, ctx) => {
          if (this.syncing) return
          const latest = this.store.get(surface.id)
          if (!latest || latest.kind !== "ui") return
          const action =
            typeof params.action === "string" && params.action.trim() ? params.action.trim() : "submit"
          const result = params.result
          latest.state = cloneState(ctx.state)
          const hadWaiter = this.store.hasUiWaiter(latest.id)
          this.store.submitUi(latest.id, action, result)
          if (!hadWaiter && !latest.callerLost) {
            this.hooks.onUiSubmit?.(latest)
          }
        },
        send: (params, ctx) => {
          if (this.syncing) return
          const latest = this.store.get(surface.id)
          if (!latest || latest.kind !== "ui") return
          const action = typeof params.action === "string" && params.action.trim() ? params.action.trim() : "send"
          const message = typeof params.message === "string" ? params.message : undefined
          latest.state = cloneState(ctx.state)
          this.store.recordUiAction(latest.id, action)
          this.hooks.onUiSend?.(latest, message)
        },
        toast: (params) => {
          const message =
            typeof params.message === "string"
              ? params.message
              : typeof params.text === "string"
                ? params.text
                : ""
          if (!message) return
          const tone =
            params.tone === "success" || params.tone === "error" || params.tone === "info"
              ? params.tone
              : "info"
          this.store.setToast(message, tone)
        },
      },
      onError: (err) => {
        this.store.setToast(`UI error: ${err.message}`, "error", 3200)
      },
    })

    const entry: ManagedSession = {
      session,
      unsubscribe: () => {},
      closedHandled: false,
      frameSerial: nextUiFrameSerial++,
    }

    entry.unsubscribe = session.subscribe(() => {
      const latest = this.store.get(surface.id)
      if (!latest || latest.kind !== "ui") return
      latest.state = cloneState(session.state)
      if (session.spec) {
        latest.spec = session.spec
      }

      if (session.status.phase === "closed" && !entry.closedHandled) {
        entry.closedHandled = true
        if (!this.syncing) {
          const hadWaiter = this.store.hasUiWaiter(latest.id)
          this.store.submitUi(latest.id, "exit", session.status.result)
          if (!hadWaiter && !latest.callerLost) {
            this.hooks.onUiSubmit?.(latest)
          }
          // Rebuild a fresh ready session so the live tab remains interactive instead of freezing.
          this.replaceManaged(latest)
        }
      }

      if (!this.syncing) {
        this.hooks.onRedraw?.()
      }
    })

    surface.state = cloneState(session.state)
    return entry
  }

  private replaceManaged(surface: UiSurface): ManagedSession {
    const prev = this.sessions.get(surface.id)
    if (prev) prev.unsubscribe()
    const next = this.createManaged(surface)
    this.sessions.set(surface.id, next)
    return next
  }

  ensureSession(surface: UiSurface): TuiSession {
    let entry = this.sessions.get(surface.id)
    if (!entry) {
      entry = this.createManaged(surface)
      this.sessions.set(surface.id, entry)
    }

    if (surface.pendingUpdates.length > 0) {
      const updates = surface.pendingUpdates.splice(0, surface.pendingUpdates.length)
      this.syncing = true
      try {
        for (const update of updates) {
          if (update.spec) {
            if (entry.session.status.phase === "closed" || !update.preserveState) {
              surface.spec = update.spec
              if (!update.preserveState) {
                surface.state = {
                  ...(isRecord(update.spec.state) ? cloneJson(update.spec.state) : {}),
                  ...(update.stateOverride ? cloneJson(update.stateOverride) : {}),
                }
              } else if (update.stateOverride) {
                surface.state = {
                  ...cloneState(entry.session.state),
                  ...cloneJson(update.stateOverride),
                }
              }
              entry = this.replaceManaged(surface)
            } else {
              const normalized = normalizeSpecForBypane(update.spec)
              const mergedState: StateModel = {
                ...(isRecord(normalized.state) ? cloneJson(normalized.state) : {}),
                ...cloneState(entry.session.state),
              }
              entry.session.dispatch({
                type: "spec.set",
                spec: { ...normalized, state: mergedState },
              })
            }
          } else if (entry.session.status.phase === "closed") {
            entry = this.replaceManaged(surface)
          }

          if (update.stateOverride) {
            for (const [key, value] of Object.entries(update.stateOverride)) {
              const path = key.startsWith("/") ? key : `/${key}`
              entry.session.setValue(path, value)
            }
          }

          if (update.patches && update.patches.length > 0) {
            let touchedElements = false
            for (const patch of update.patches) {
              if (typeof patch.path === "string" && (patch.path === "" || patch.path.startsWith("/elements"))) {
                touchedElements = true
              }
              entry.session.dispatch({
                type: "stream.patch",
                patch: normalizePatchForBypane(patch, entry.session.spec),
              })
            }
            if (touchedElements && entry.session.spec) {
              const normalized = normalizeSpecForBypane(entry.session.spec)
              entry.session.dispatch({
                type: "spec.set",
                spec: { ...normalized, state: cloneState(entry.session.state) },
              })
            }
          }

          if (update.statePatch) {
            for (const [key, value] of Object.entries(update.statePatch)) {
              const path = key.startsWith("/") ? key : `/${key}`
              entry.session.setValue(path, value)
            }
          }
        }
        surface.state = cloneState(entry.session.state)
        if (entry.session.spec) {
          surface.spec = entry.session.spec
        }
      } finally {
        this.syncing = false
      }
    }

    return entry.session
  }

  reconcileAll(): void {
    const activeUiIds = new Set<string>()
    for (const s of this.store.surfaces) {
      if (s.kind === "ui") {
        activeUiIds.add(s.id)
        this.ensureSession(s)
      }
    }
    for (const id of [...this.sessions.keys()]) {
      if (!activeUiIds.has(id)) {
        this.dispose(id)
      }
    }
  }

  getSession(surfaceId: string): TuiSession | undefined {
    return this.sessions.get(surfaceId)?.session
  }

  getFrameSerial(surfaceId: string): number | undefined {
    return this.sessions.get(surfaceId)?.frameSerial
  }

  recordRenderedModal(surfaceId: string, open: boolean): void {
    const entry = this.sessions.get(surfaceId)
    if (entry) {
      entry.renderedOpenModal = open
    }
  }

  hasOpenModal(surfaceId: string): boolean {
    const entry = this.sessions.get(surfaceId)
    if (!entry) return false
    const { session } = entry
    if (session.pendingConfirmation !== null) return true
    if (entry.renderedOpenModal !== undefined) return entry.renderedOpenModal
    const spec = session.spec
    if (!spec || !isRecord(spec.elements)) return false
    for (const el of Object.values(spec.elements)) {
      if (el && el.type === "Dialog" && isRecord(el.props) && isDialogOpen(session, el.props)) {
        return true
      }
    }
    return false
  }

  isHumanOnlyRef(surfaceId: string, ref: string): boolean {
    if (!ref) return false
    const entry = this.sessions.get(surfaceId)
    if (!entry) return false
    const { session } = entry
    if (ref === "__confirm_accept__" && session.pendingConfirmation !== null) {
      return true
    }
    const spec = session.spec
    if (!spec || !isRecord(spec.elements)) return false
    if (Object.hasOwn(spec.elements, ref)) {
      const direct = spec.elements[ref]
      if (direct && isRecord(direct.on)) {
        for (const binding of Object.values(direct.on)) {
          if (bindingHasHumanAction(binding as ActionBinding | ActionBinding[])) return true
        }
      }
      return false
    }
    // Also check repeated element IDs (e.g. "item-btn-0", "item-btn:0", "item-btn#0", "item-btn/field")
    for (const [key, el] of Object.entries(spec.elements)) {
      if (!el || !isRecord(el.on)) continue
      if (
        ref.startsWith(`${key}-`) ||
        ref.startsWith(`${key}:`) ||
        ref.startsWith(`${key}#`) ||
        ref.startsWith(`${key}/`)
      ) {
        for (const binding of Object.values(el.on)) {
          if (bindingHasHumanAction(binding as ActionBinding | ActionBinding[])) return true
        }
      }
    }
    return false
  }

  dispose(surfaceId: string): void {
    const entry = this.sessions.get(surfaceId)
    if (!entry) return
    entry.unsubscribe()
    this.sessions.delete(surfaceId)
  }

  disposeAll(): void {
    for (const entry of this.sessions.values()) {
      entry.unsubscribe()
    }
    this.sessions.clear()
  }
}

export function uiFooterHints(spec: Spec): string[] {
  const hints: string[] = ["Tab focus"]
  let hasSliderOrSeg = false
  let hasToggleOrCheck = false
  let hasListOrTimeline = false
  let hasSubmit = false

  if (spec && isRecord(spec.elements)) {
    for (const el of Object.values(spec.elements)) {
      if (!el) continue
      if (el.type === "Slider" || el.type === "Segmented" || el.type === "Tabs") {
        hasSliderOrSeg = true
      } else if (el.type === "Toggle" || el.type === "CheckboxGroup") {
        hasToggleOrCheck = true
      } else if (el.type === "Timeline" || el.type === "Listbox" || el.type === "Table") {
        hasListOrTimeline = true
      }
      if (isRecord(el.on)) {
        for (const binding of Object.values(el.on)) {
          if (bindingHasHumanAction(binding as ActionBinding | ActionBinding[])) {
            hasSubmit = true
          }
        }
      }
    }
  }

  if (hasSliderOrSeg) hints.push("←/→ adjust")
  if (hasToggleOrCheck) hints.push("Space toggle")
  if (hasListOrTimeline) hints.push("↑/↓ select")
  if (hasSubmit) hints.push("Enter submit")
  return hints
}

export interface UiSurfaceRenderDeps {
  sessionManager: UiSessionManager
  drawNotesStrip: (frame: Frame, rect: Rect, surface: UiSurface) => void
}

export function drawUiSurface(
  frame: Frame,
  rect: Rect,
  surface: UiSurface,
  deps: UiSurfaceRenderDeps,
): void {
  const session = deps.sessionManager.ensureSession(surface)
  const notesRows = surface.notes.length > 0 ? Math.min(4, surface.notes.length + 1) : 0
  const statusRows = surface.submission.status !== "idle" ? 1 : 0
  const [statusArea, mainArea, notesArea] = split(rect, "rows", [statusRows, -1, notesRows])

  if (statusArea && statusArea.rows > 0) {
    const sub = surface.submission
    if (sub.status === "pending") {
      if (surface.callerLost) {
        const label = surface.callerLostReason === "timeout" ? "○ CALLER TIMED OUT" : "○ CALLER DISCONNECTED"
        const x1 = text(frame, statusArea.x + 1, statusArea.y, label, { fg: 3, bold: true }, statusArea)
        text(
          frame,
          x1 + 2,
          statusArea.y,
          truncate("Submit saves locally ('s' send, 'y' copy)", Math.max(0, statusArea.columns - (x1 - statusArea.x) - 3)),
          frame.theme.muted,
          statusArea,
        )
      } else {
        text(
          frame,
          statusArea.x + 1,
          statusArea.y,
          truncate("● Awaiting human submit — adjust controls & press a submit button (Esc cancels)", statusArea.columns - 2),
          frame.theme.primary,
          statusArea,
        )
      }
    } else if (sub.status === "submitted") {
      const savedLocally = sub.delivered === false && Boolean(surface.callerLost)
      const badge = savedLocally ? `✓ SAVED LOCALLY (${sub.action})` : `✓ Submitted (${sub.action})`
      text(
        frame,
        statusArea.x + 1,
        statusArea.y,
        truncate(
          savedLocally ? `${badge} · Caller gone ('s' send, 'y' copy)` : badge,
          statusArea.columns - 2,
        ),
        savedLocally ? { fg: 3, bold: true } : frame.theme.success,
        statusArea,
      )
    } else if (sub.status === "cancelled") {
      text(
        frame,
        statusArea.x + 1,
        statusArea.y,
        "× Cancelled by human",
        frame.theme.destructive,
        statusArea,
      )
    }
  }

  if (mainArea && mainArea.rows > 0 && mainArea.columns > 0) {
    const padded = mainArea.columns >= 6 && mainArea.rows >= 3 ? inset(mainArea, [0, 1]) : mainArea
    const subFrame = createSubRectFrame(frame, padded, deps.sessionManager.getFrameSerial(surface.id))
    const trapsBefore = frame.traps.length
    renderSession(subFrame, session, bypaneComponentRegistry)
    deps.sessionManager.recordRenderedModal(surface.id, frame.traps.length > trapsBefore)
  }

  if (notesArea && notesArea.rows > 0) {
    deps.drawNotesStrip(frame, notesArea, surface)
  }
}
