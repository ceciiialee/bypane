import module from "node:module"
import { pathToFileURL } from "node:url"
import {
  createTestApp,
  defaultTheme,
  type Frame,
  type Key,
  type Mouse,
  type StyleInput,
  type Theme,
} from "tui"
import type {
  BypaneAppContext,
  BypaneAppDefinition,
  HostToWorkerMsg,
  SerializedFrame,
  WorkerToHostMsg,
} from "./app-protocol.ts"

const BOLD = 1
const DIM = 2
const ITALIC = 4
const UNDERLINE = 8
const INVERSE = 16
const STRIKETHROUGH = 32
const RGB = 0x1000000

const workerExt = import.meta.url.endsWith(".ts") ? ".ts" : ".js"
const primitivesUrl = new URL(`./primitives${workerExt}`, import.meta.url).href
const protocolUrl = new URL(`./app-protocol${workerExt}`, import.meta.url).href

// Resolve "tui", "tui/*", and "bypane/primitives" from anywhere on disk (including /tmp inline apps).
if (typeof module.registerHooks === "function") {
  module.registerHooks({
    resolve(specifier, context, nextResolve) {
      if (specifier === "tui" || specifier.startsWith("tui/")) {
        return nextResolve(specifier, { ...context, parentURL: import.meta.url })
      }
      if (specifier === "bypane/primitives" || specifier === "bypane") {
        return { url: primitivesUrl, shortCircuit: true }
      }
      if (specifier === "bypane/protocol") {
        return { url: protocolUrl, shortCircuit: true }
      }
      return nextResolve(specifier, context)
    },
  })
}

const workerTheme: Theme = {
  ...defaultTheme,
}

function send(msg: WorkerToHostMsg): void {
  if (typeof process.send === "function" && process.connected) {
    process.send(msg)
  }
}

function sendError(err: unknown): void {
  const e = err instanceof Error ? err : new Error(String(err))
  send({
    type: "error",
    message: e.message || String(err),
    stack: e.stack,
  })
}

process.on("uncaughtException", (err) => {
  sendError(err)
})

process.on("unhandledRejection", (reason) => {
  sendError(reason)
})

function colorFromRaw(value: number): StyleInput["fg"] {
  if (value < 0) return "default"
  if (value >= RGB) return `#${(value & 0xffffff).toString(16).padStart(6, "0")}`
  return value
}

function encodeSgrMouse(mouse: Mouse, ctrl: boolean, alt: boolean, shift: boolean): string {
  const modBits = (shift ? 4 : 0) | (alt ? 8 : 0) | (ctrl ? 16 : 0)
  const btnIndex =
    mouse.button === "left"
      ? 0
      : mouse.button === "middle"
        ? 1
        : mouse.button === "right"
          ? 2
          : 3
  let code = modBits
  let end = "M"
  if (mouse.action === "scroll-up") code |= 64 | 0
  else if (mouse.action === "scroll-down") code |= 64 | 1
  else if (mouse.action === "scroll-left") code |= 64 | 2
  else if (mouse.action === "scroll-right") code |= 64 | 3
  else if (mouse.action === "drag") code |= 32 | btnIndex
  else if (mouse.action === "move") code |= 32 | 3
  else if (mouse.action === "release") {
    code |= btnIndex
    end = "m"
  } else {
    code |= btnIndex
  }
  return `\x1b[<${code};${Math.max(0, mouse.x | 0) + 1};${Math.max(0, mouse.y | 0) + 1}${end}`
}

function dispatchKey(app: ReturnType<typeof createTestApp>, key: Key): void {
  if (key.name === "paste") {
    app.input(`\x1b[200~${key.text}\x1b[201~`)
    return
  }
  if (key.name === "char") {
    if (!key.ctrl && !key.alt) {
      if (key.text === " ") {
        app.press(key.shift ? "shift+space" : "space")
      } else if (key.text) {
        app.type(key.text)
      }
      return
    }
    const target = key.text === " " ? "space" : key.base || key.text
    if (target === "+") {
      const mod = 1 + (key.shift ? 1 : 0) + (key.alt ? 2 : 0) + (key.ctrl ? 4 : 0)
      app.input(`\x1b[43;${mod}u`)
      return
    }
    const parts: string[] = []
    if (key.ctrl) parts.push("ctrl")
    if (key.alt) parts.push("alt")
    if (key.shift) parts.push("shift")
    parts.push(target)
    app.press(parts.join("+"))
    return
  }
  if (
    key.name === "mouse" ||
    key.name === "reply" ||
    key.name === "shift" ||
    key.name === "ctrl" ||
    key.name === "alt" ||
    key.name === "focus" ||
    key.name === "blur"
  ) {
    return
  }
  const parts: string[] = []
  if (key.ctrl) parts.push("ctrl")
  if (key.alt) parts.push("alt")
  if (key.shift) parts.push("shift")
  parts.push(key.name)
  app.press(parts.join("+"))
}

function sameTypedArray(a: Uint32Array | Uint8Array | null, b: Uint32Array | Uint8Array): boolean {
  if (!a || a.length !== b.length) return false
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false
  }
  return true
}

function sameStringArray(a: string[] | null, b: string[]): boolean {
  if (!a || a.length !== b.length) return false
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false
  }
  return true
}

let testApp: ReturnType<typeof createTestApp> | null = null
let definition: BypaneAppDefinition | null = null
let appState: Record<string, unknown> = {}
let stateListeners = new Set<(state: Record<string, unknown>) => void>()
let isActive = true
let disposed = false
let fixedFps = 0
let tickTimer: ReturnType<typeof setTimeout> | null = null
let lastTickAt = performance.now()
let sentStyleCount = 1
let sentCopies = 0

let prevCols = 0
let prevRows = 0
let prevChars: Uint32Array | null = null
let prevStyles: Uint32Array | null = null
let prevWidths: Uint8Array | null = null
let prevClusters: string[] | null = null
let prevCursorKey = ""
let prevFocusables: string[] | null = null
let prevFocused = ""
let prevHasTrap = false
let prevSummary: string | undefined = undefined

function safeSummary(): string | undefined {
  if (!definition?.summary) return undefined
  try {
    const out = definition.summary()
    return typeof out === "string" ? out.trim() : undefined
  } catch {
    return undefined
  }
}

function emitFrame(force = false): void {
  if (!testApp || disposed) return
  const f = testApp.frame
  const cells = f.cells
  const styles = f.styles

  const copied = testApp.copied()
  while (sentCopies < copied.length) {
    send({ type: "copy", text: copied[sentCopies]! })
    sentCopies++
  }

  const focusables = f.focusables.map((item) => item.id)
  const cursorKey = f.cursor ? `${f.cursor.x},${f.cursor.y}` : ""
  const hasTrap = f.traps.length > 0
  const summary = safeSummary()

  const unchanged =
    !force &&
    cells.columns === prevCols &&
    cells.rows === prevRows &&
    cursorKey === prevCursorKey &&
    f.focused === prevFocused &&
    hasTrap === prevHasTrap &&
    summary === prevSummary &&
    sameStringArray(prevFocusables, focusables) &&
    sameStringArray(prevClusters, cells.clusters) &&
    sameTypedArray(prevChars, cells.chars) &&
    sameTypedArray(prevStyles, cells.styles) &&
    sameTypedArray(prevWidths, cells.widths)

  if (unchanged) return

  const styleOffset = sentStyleCount
  const newStyles: StyleInput[] = []
  const totalStyles = styles.foregrounds.length
  for (let i = sentStyleCount; i < totalStyles; i++) {
    const attrs = styles.attributes[i] ?? 0
    const link = styles.links[i] ?? ""
    newStyles.push({
      fg: colorFromRaw(styles.foregrounds[i] ?? -1),
      bg: colorFromRaw(styles.backgrounds[i] ?? -1),
      bold: (attrs & BOLD) !== 0,
      dim: (attrs & DIM) !== 0,
      italic: (attrs & ITALIC) !== 0,
      underline: (attrs & UNDERLINE) !== 0,
      inverse: (attrs & INVERSE) !== 0,
      strikethrough: (attrs & STRIKETHROUGH) !== 0,
      ...(link ? { link } : {}),
    })
  }
  sentStyleCount = totalStyles

  const charsCopy = new Uint32Array(cells.chars)
  const stylesCopy = new Uint32Array(cells.styles)
  const widthsCopy = new Uint8Array(cells.widths)
  const clustersCopy = cells.clusters.slice()

  prevCols = cells.columns
  prevRows = cells.rows
  prevChars = charsCopy
  prevStyles = stylesCopy
  prevWidths = widthsCopy
  prevClusters = clustersCopy
  prevCursorKey = cursorKey
  prevFocusables = focusables
  prevFocused = f.focused
  prevHasTrap = hasTrap
  prevSummary = summary

  const serialized: SerializedFrame = {
    columns: cells.columns,
    rows: cells.rows,
    chars: charsCopy,
    styles: stylesCopy,
    widths: widthsCopy,
    clusters: clustersCopy,
    styleOffset,
    newStyles,
    cursor: f.cursor ? { x: f.cursor.x, y: f.cursor.y } : null,
    focusables,
    focused: f.focused,
    hasTrap,
    animating: f.animating,
  }

  send({ type: "frame", frame: serialized, summary })
}

function clearTick(): void {
  if (tickTimer) {
    clearTimeout(tickTimer)
    tickTimer = null
  }
}

function scheduleTick(): void {
  clearTick()
  if (!testApp || disposed || !isActive) return
  const intervalMs = fixedFps > 0 ? Math.max(16, Math.round(1000 / fixedFps)) : testApp.frame.animating ? 33 : 0
  if (intervalMs <= 0) return

  tickTimer = setTimeout(() => {
    tickTimer = null
    if (!testApp || disposed || !isActive) return
    const now = performance.now()
    const dt = Math.max(1, Math.min(250, now - lastTickAt))
    lastTickAt = now
    try {
      testApp.advance(dt)
      emitFrame()
    } catch (err) {
      sendError(err)
      return
    }
    scheduleTick()
  }, intervalMs)
}

async function handleInit(msg: Extract<HostToWorkerMsg, { type: "init" }>): Promise<void> {
  isActive = msg.active
  appState = { ...msg.state }
  stateListeners = new Set()
  sentStyleCount = 1
  sentCopies = 0

  const ctx: BypaneAppContext = {
    id: msg.id,
    title: msg.title,
    get state() {
      return appState
    },
    setState(patch) {
      appState = { ...appState, ...patch }
      send({ type: "state", state: { ...appState }, summary: safeSummary() })
      if (testApp && !disposed) {
        testApp.frame.redraw()
        testApp.settle()
        emitFrame()
        scheduleTick()
      }
    },
    submit(action, patch) {
      if (patch) appState = { ...appState, ...patch }
      send({ type: "submit", action, state: { ...appState }, summary: safeSummary() })
    },
    send(message, patch) {
      if (patch) appState = { ...appState, ...patch }
      send({ type: "send", message, state: { ...appState }, summary: safeSummary() })
    },
    toast(text, tone = "info") {
      send({ type: "toast", text, tone })
    },
    redraw() {
      if (testApp && !disposed) {
        testApp.frame.redraw()
        testApp.settle()
        emitFrame()
        scheduleTick()
      }
    },
    onState(listener) {
      stateListeners.add(listener)
      return () => stateListeners.delete(listener)
    },
  }

  let mod: Record<string, unknown>
  try {
    mod = (await import(pathToFileURL(msg.modulePath).href)) as Record<string, unknown>
  } catch (err) {
    sendError(err)
    return
  }

  let def: BypaneAppDefinition | null = null
  try {
    if (typeof mod.default === "function") {
      const created = await (mod.default as (c: BypaneAppContext) => unknown)(ctx)
      if (!created || typeof created !== "object" || typeof (created as BypaneAppDefinition).view !== "function") {
        throw new Error(
          "Default export function must return { view(frame), keys?(key, frame), fps?, hints?, summary?, dispose? }",
        )
      }
      def = created as BypaneAppDefinition
    } else if (
      mod.default &&
      typeof mod.default === "object" &&
      typeof (mod.default as BypaneAppDefinition).view === "function"
    ) {
      def = mod.default as BypaneAppDefinition
    } else if (typeof mod.view === "function") {
      const viewFn = mod.view as (frame: Frame, c: BypaneAppContext) => void
      const keysFn = typeof mod.keys === "function" ? (mod.keys as (key: Key, frame: Frame, c: BypaneAppContext) => boolean | void) : undefined
      const summaryFn = typeof mod.summary === "function" ? (mod.summary as (c: BypaneAppContext) => string) : undefined
      const disposeFn = typeof mod.dispose === "function" ? (mod.dispose as () => void | Promise<void>) : undefined
      def = {
        view: (frame) => viewFn(frame, ctx),
        keys: keysFn ? (key, frame) => keysFn(key, frame, ctx) : undefined,
        fps: typeof mod.fps === "number" ? mod.fps : undefined,
        hints: Array.isArray(mod.hints) ? mod.hints.map(String) : undefined,
        captureKeys: typeof mod.captureKeys === "boolean" ? mod.captureKeys : undefined,
        summary: summaryFn ? () => summaryFn(ctx) : undefined,
        dispose: disposeFn,
      }
    } else {
      throw new Error(
        "App module must export `default function (ctx) { return { view(frame) { ... } } }` or named `export function view(frame, ctx)`.",
      )
    }
  } catch (err) {
    sendError(err)
    return
  }

  definition = def
  fixedFps = typeof def.fps === "number" && def.fps > 0 ? Math.max(1, Math.min(60, Math.round(def.fps))) : 0

  try {
    testApp = createTestApp({
      columns: Math.max(10, msg.columns),
      rows: Math.max(4, msg.rows),
      mouse: true,
      graphics: false,
      fps: fixedFps || undefined,
      theme: workerTheme,
      view: (frame) => {
        try {
          def!.view(frame)
        } catch (err) {
          sendError(err)
        }
      },
      keys: (key, frame) => {
        if (!def?.keys) return false
        try {
          return Boolean(def.keys(key, frame))
        } catch (err) {
          sendError(err)
          return false
        }
      },
    })
  } catch (err) {
    sendError(err)
    return
  }

  send({
    type: "ready",
    hints: def.hints,
    captureKeys: def.captureKeys,
    fps: fixedFps || undefined,
    state: { ...appState },
    summary: safeSummary(),
  })

  lastTickAt = performance.now()
  emitFrame(true)
  scheduleTick()
}

async function handleDispose(): Promise<void> {
  if (disposed) return
  disposed = true
  clearTick()
  try {
    await definition?.dispose?.()
  } catch {
    // Ignore dispose errors on shutdown.
  }
  process.exit(0)
}

process.on("message", (msg: HostToWorkerMsg) => {
  if (!msg || typeof msg !== "object") return
  switch (msg.type) {
    case "init":
      void handleInit(msg)
      return
    case "resize":
      if (testApp && !disposed) {
        testApp.resize(Math.max(10, msg.columns), Math.max(4, msg.rows))
        emitFrame(true)
        scheduleTick()
      }
      return
    case "active":
      isActive = msg.active
      if (isActive && testApp && !disposed) {
        lastTickAt = performance.now()
        emitFrame(true)
        scheduleTick()
      } else {
        clearTick()
      }
      return
    case "focus":
      if (testApp && !disposed && testApp.frame.focused !== msg.id) {
        testApp.frame.focused = msg.id
        testApp.frame.redraw()
        testApp.settle()
        emitFrame()
        scheduleTick()
      }
      return
    case "key":
      if (testApp && !disposed) {
        try {
          dispatchKey(testApp, msg.key)
          emitFrame()
          scheduleTick()
        } catch (err) {
          sendError(err)
        }
      }
      return
    case "mouse":
      if (testApp && !disposed) {
        try {
          testApp.input(encodeSgrMouse(msg.mouse, msg.ctrl, msg.alt, msg.shift))
          emitFrame()
          scheduleTick()
        } catch (err) {
          sendError(err)
        }
      }
      return
    case "state":
      appState = { ...appState, ...msg.state }
      for (const listener of stateListeners) {
        try {
          listener({ ...appState })
        } catch (err) {
          sendError(err)
        }
      }
      if (testApp && !disposed) {
        testApp.frame.redraw()
        testApp.settle()
        emitFrame()
        scheduleTick()
      }
      return
    case "dispose":
      void handleDispose()
      return
  }
})
