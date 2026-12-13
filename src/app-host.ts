import { type ChildProcess, fork } from "node:child_process"
import { chmodSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import {
  type Frame,
  type Key,
  type Mouse,
  type Rect,
  setCell,
  setCluster,
  type StyleInput,
  type Styles,
  write,
} from "tui"
import type { HostToWorkerMsg, SerializedFrame, WorkerToHostMsg } from "./app-protocol.ts"
import { socketDir } from "./ipc.ts"
import type { WorkspaceStore } from "./state.ts"
import type { AppSurface } from "./types.ts"

const CLUSTER = 0x80000000
const PACKED = 0x80000000

const hostExt = import.meta.url.endsWith(".ts") ? ".ts" : ".js"
const WORKER_SCRIPT = fileURLToPath(new URL(`./app-worker${hostExt}`, import.meta.url))

interface ManagedApp {
  surfaceId: string
  revision: number
  stateRevision: number
  child: ChildProcess
  tempFile?: string
  styleInputs: StyleInput[]
  styleMaps: WeakMap<Styles, number[]>
  latestFrame: SerializedFrame | null
  lastCols: number
  lastRows: number
  lastActive: boolean
  stderrBuf: string
  stopping: boolean
}

export interface AppHostCallbacks {
  onRedraw: () => void
  onSubmit?: (surface: AppSurface, action: string) => void
  onSend?: (surface: AppSurface, message: string) => void
  onCopy?: (text: string) => void
}

export interface AppFrameMeta {
  focusables: string[]
  focused: string
  hasTrap: boolean
  textInputFocused: boolean
}

export class AppHostManager {
  private readonly store: WorkspaceStore
  private readonly callbacks: AppHostCallbacks
  private readonly apps = new Map<string, ManagedApp>()
  private disposed = false
  private exitHooked = false
  private readonly exitHandler: () => void

  constructor(store: WorkspaceStore, callbacks: AppHostCallbacks) {
    this.store = store
    this.callbacks = callbacks
    this.exitHandler = () => {
      this.disposeAll(true)
    }
  }

  private send(managed: ManagedApp, msg: HostToWorkerMsg): void {
    if (managed.stopping || !managed.child.connected) return
    try {
      managed.child.send(msg)
    } catch {
      // Child already disconnected.
    }
  }

  private writeTempModule(surface: AppSurface, source: string): { modulePath: string; tempFile: string } {
    const dir = join(socketDir(), "apps")
    mkdirSync(dir, { recursive: true, mode: 0o700 })
    try {
      chmodSync(dir, 0o700)
    } catch {
      // Ignore on platforms where chmod fails.
    }
    const safeId = surface.id.replace(/[^a-zA-Z0-9._-]/g, "_").slice(0, 48)
    const tempFile = join(dir, `${safeId}-r${surface.revision}-${process.pid}.ts`)
    writeFileSync(tempFile, source, { encoding: "utf8", mode: 0o600 })
    return { modulePath: tempFile, tempFile }
  }

  private resolveModulePath(surface: AppSurface): { modulePath: string; tempFile?: string } {
    if (surface.code !== undefined) {
      return this.writeTempModule(surface, surface.code)
    }
    if (surface.entryPath) {
      // Node 24 blocks built-in TS type-stripping for paths under `node_modules/`.
      // Mirror such `.ts` modules into our scratch dir so global/npx installs run cleanly.
      const isTs = surface.entryPath.endsWith(".ts") || surface.entryPath.endsWith(".mts")
      if (isTs && /(?:^|[\\/])node_modules(?:[\\/]|$)/.test(surface.entryPath)) {
        const source = readFileSync(surface.entryPath, "utf8")
        return this.writeTempModule(surface, source)
      }
      return { modulePath: surface.entryPath }
    }
    throw new Error("App surface requires either a module `path` or inline `code`.")
  }

  private cleanupTempFile(tempFile: string | undefined): void {
    if (!tempFile) return
    try {
      unlinkSync(tempFile)
    } catch {
      // Ignore cleanup errors.
    }
  }

  private startWorker(surface: AppSurface, columns: number, rows: number, active: boolean): ManagedApp | null {
    this.stop(surface.id)
    if (this.disposed) return null

    let modulePath: string
    let tempFile: string | undefined
    try {
      const resolved = this.resolveModulePath(surface)
      modulePath = resolved.modulePath
      tempFile = resolved.tempFile
    } catch (err) {
      this.store.setAppRuntime(surface.id, "error", (err as Error).message)
      return null
    }

    if (!this.exitHooked) {
      this.exitHooked = true
      process.once("exit", this.exitHandler)
    }

    const child = fork(WORKER_SCRIPT, [], {
      execArgv: [],
      serialization: "advanced",
      stdio: ["ignore", "pipe", "pipe", "ipc"],
      env: { ...process.env },
    })

    const managed: ManagedApp = {
      surfaceId: surface.id,
      revision: surface.revision,
      stateRevision: surface.stateRevision,
      child,
      tempFile,
      styleInputs: [{}],
      styleMaps: new WeakMap(),
      latestFrame: null,
      lastCols: columns,
      lastRows: rows,
      lastActive: active,
      stderrBuf: "",
      stopping: false,
    }
    this.apps.set(surface.id, managed)

    child.stderr?.on("data", (chunk: Buffer | string) => {
      managed.stderrBuf = (managed.stderrBuf + String(chunk)).slice(-2048)
    })

    child.on("message", (msg: WorkerToHostMsg) => {
      if (this.apps.get(surface.id) !== managed) return
      this.handleWorkerMessage(managed, msg)
    })

    child.on("exit", (code, signal) => {
      this.cleanupTempFile(managed.tempFile)
      managed.tempFile = undefined
      if (this.apps.get(surface.id) !== managed) return
      if (managed.stopping) return
      const surf = this.store.get(surface.id)
      if (!surf || surf.kind !== "app") return
      if (surf.runtimeStatus !== "error") {
        const detail = managed.stderrBuf.trim() || `Worker exited (${signal ?? code ?? "unknown"})`
        this.store.setAppRuntime(surface.id, code === 0 ? "exited" : "error", code === 0 ? undefined : detail)
        this.callbacks.onRedraw()
      }
    })

    child.on("error", (err) => {
      if (this.apps.get(surface.id) !== managed) return
      this.store.setAppRuntime(surface.id, "error", err.message)
      this.callbacks.onRedraw()
    })

    this.send(managed, {
      type: "init",
      id: surface.id,
      title: surface.title,
      modulePath,
      state: { ...surface.state },
      columns: Math.max(10, columns),
      rows: Math.max(4, rows),
      active,
    })

    return managed
  }

  private handleWorkerMessage(managed: ManagedApp, msg: WorkerToHostMsg): void {
    const surf = this.store.get(managed.surfaceId)
    if (!surf || surf.kind !== "app") return

    switch (msg.type) {
      case "ready":
        this.store.setAppRuntime(surf.id, "running")
        this.store.setAppMeta(surf.id, {
          hints: msg.hints,
          captureKeys: msg.captureKeys,
          customSummary: msg.summary,
        })
        this.store.setAppState(surf.id, msg.state, msg.summary)
        this.callbacks.onRedraw()
        return

      case "frame": {
        const f = msg.frame
        if (f.newStyles.length > 0) {
          for (let i = 0; i < f.newStyles.length; i++) {
            managed.styleInputs[f.styleOffset + i] = f.newStyles[i]!
          }
        }
        managed.latestFrame = f
        if (msg.summary !== undefined && surf.customSummary !== msg.summary) {
          surf.customSummary = msg.summary || undefined
        }
        if (surf.runtimeStatus === "starting") {
          this.store.setAppRuntime(surf.id, "running")
        }
        this.callbacks.onRedraw()
        return
      }

      case "state":
        this.store.setAppState(surf.id, msg.state, msg.summary)
        this.callbacks.onRedraw()
        return

      case "submit": {
        if (msg.summary !== undefined) surf.customSummary = msg.summary || undefined
        const hadWaiter = this.store.hasAppWaiter(surf.id)
        const wasCallerLost = Boolean(surf.callerLost)
        this.store.submitApp(surf.id, msg.action, msg.state)
        if (!hadWaiter && !wasCallerLost) {
          this.callbacks.onSubmit?.(surf, msg.action)
        }
        this.callbacks.onRedraw()
        return
      }

      case "send":
        this.store.setAppState(surf.id, msg.state, msg.summary)
        this.callbacks.onSend?.(surf, msg.message)
        this.callbacks.onRedraw()
        return

      case "toast":
        this.store.setToast(msg.text, msg.tone)
        this.callbacks.onRedraw()
        return

      case "copy":
        this.callbacks.onCopy?.(msg.text)
        return

      case "error": {
        const detail = msg.stack ? `${msg.message}\n${msg.stack}` : msg.message
        this.store.setAppRuntime(surf.id, "error", detail)
        this.callbacks.onRedraw()
        return
      }
    }
  }

  /**
   * Ensures the given app surface has a running worker synced to its current revision, state, size, and active status.
   */
  sync(surface: AppSurface, columns: number, rows: number, active: boolean): void {
    const cols = Math.max(10, columns)
    const rws = Math.max(4, rows)
    const existing = this.apps.get(surface.id)

    if (!existing || existing.revision !== surface.revision) {
      this.startWorker(surface, cols, rws, active)
      return
    }

    if (existing.stateRevision !== surface.stateRevision) {
      existing.stateRevision = surface.stateRevision
      this.send(existing, { type: "state", state: { ...surface.state } })
    }

    if (existing.lastCols !== cols || existing.lastRows !== rws) {
      existing.lastCols = cols
      existing.lastRows = rws
      this.send(existing, { type: "resize", columns: cols, rows: rws })
    }

    if (existing.lastActive !== active) {
      existing.lastActive = active
      this.send(existing, { type: "active", active })
    }
  }

  /**
   * Pauses inactive app workers (0% background CPU) and reaps workers for closed surfaces.
   */
  reconcile(activeSurfaceId: string): void {
    for (const [id, managed] of this.apps) {
      const surf = this.store.get(id)
      if (!surf || surf.kind !== "app") {
        this.stop(id)
        continue
      }
      const shouldBeActive = id === activeSurfaceId
      if (managed.lastActive !== shouldBeActive) {
        managed.lastActive = shouldBeActive
        this.send(managed, { type: "active", active: shouldBeActive })
      }
    }
  }

  sendKey(surfaceId: string, key: Key): void {
    const managed = this.apps.get(surfaceId)
    if (managed) this.send(managed, { type: "key", key })
  }

  sendMouse(surfaceId: string, mouse: Mouse, ctrl: boolean, alt: boolean, shift: boolean): void {
    const managed = this.apps.get(surfaceId)
    if (managed) this.send(managed, { type: "mouse", mouse, ctrl, alt, shift })
  }

  sendFocus(surfaceId: string, workerFocusId: string): void {
    const managed = this.apps.get(surfaceId)
    if (managed) this.send(managed, { type: "focus", id: workerFocusId })
  }

  getFrameMeta(surfaceId: string): AppFrameMeta {
    const f = this.apps.get(surfaceId)?.latestFrame
    if (!f) {
      return { focusables: [], focused: "", hasTrap: false, textInputFocused: false }
    }
    return {
      focusables: f.focusables,
      focused: f.focused,
      hasTrap: f.hasTrap,
      textInputFocused: f.cursor !== null,
    }
  }

  /**
   * Blits the worker's latest `Cells` snapshot into `frame.cells` inside `rect` with O(1) style remapping.
   */
  blit(surfaceId: string, frame: Frame, rect: Rect, applyCursor: boolean): boolean {
    const managed = this.apps.get(surfaceId)
    const src = managed?.latestFrame
    if (!managed || !src) return false

    let map = managed.styleMaps.get(frame.styles)
    if (!map) {
      map = [0]
      managed.styleMaps.set(frame.styles, map)
    }
    for (let i = map.length; i < managed.styleInputs.length; i++) {
      const input = managed.styleInputs[i]
      map[i] = input ? frame.styles.style(input) : 0
    }

    const copyCols = Math.min(src.columns, rect.columns)
    const copyRows = Math.min(src.rows, rect.rows)
    const rightEdge = rect.x + copyCols

    for (let r = 0; r < copyRows; r++) {
      const srcRow = r * src.columns
      const dstY = rect.y + r
      for (let c = 0; c < copyCols; c++) {
        const idx = srcRow + c
        const w = src.widths[idx] ?? 1
        if (w === 0) continue

        const rawStyle = (src.styles[idx] ?? 0) >>> 0
        const dstStyle = rawStyle === 0 || rawStyle >= PACKED ? rawStyle : (map[rawStyle] ?? 0)
        const ch = (src.chars[idx] ?? 0x20) >>> 0

        if (ch >= CLUSTER) {
          const cluster = src.clusters[ch - CLUSTER] ?? " "
          if (w === 2) {
            if (c + 1 < copyCols) {
              write(frame.cells, rect.x + c, dstY, cluster, dstStyle, rightEdge)
            }
          } else {
            setCluster(frame.cells, rect.x + c, dstY, cluster, dstStyle)
          }
        } else if (w === 2) {
          if (c + 1 < copyCols) {
            write(frame.cells, rect.x + c, dstY, String.fromCodePoint(ch), dstStyle, rightEdge)
          }
        } else {
          setCell(frame.cells, rect.x + c, dstY, ch, dstStyle)
        }
      }
    }

    if (applyCursor && src.cursor) {
      if (src.cursor.x >= 0 && src.cursor.x < copyCols && src.cursor.y >= 0 && src.cursor.y < copyRows) {
        frame.cursor = { x: rect.x + src.cursor.x, y: rect.y + src.cursor.y }
      }
    }

    return true
  }

  stop(surfaceId: string, immediate = false): void {
    const managed = this.apps.get(surfaceId)
    if (!managed) return
    this.apps.delete(surfaceId)
    managed.stopping = true
    this.cleanupTempFile(managed.tempFile)
    managed.tempFile = undefined

    const child = managed.child
    if (immediate) {
      try {
        child.kill("SIGTERM")
      } catch {
        // Ignore.
      }
      return
    }

    try {
      if (child.connected) {
        child.send({ type: "dispose" } satisfies HostToWorkerMsg)
      }
    } catch {
      // Ignore send failure on already exiting child.
    }

    const termTimer = setTimeout(() => {
      if (!child.killed) {
        try {
          child.kill("SIGTERM")
        } catch {
          // Ignore.
        }
      }
    }, 120)
    termTimer.unref()

    const killTimer = setTimeout(() => {
      if (!child.killed) {
        try {
          child.kill("SIGKILL")
        } catch {
          // Ignore.
        }
      }
    }, 350)
    killTimer.unref()

    child.once("exit", () => {
      clearTimeout(termTimer)
      clearTimeout(killTimer)
    })
  }

  disposeAll(immediate = false): void {
    if (this.disposed) return
    this.disposed = true
    if (this.exitHooked) {
      this.exitHooked = false
      process.removeListener("exit", this.exitHandler)
    }
    for (const id of [...this.apps.keys()]) {
      this.stop(id, immediate)
    }
  }
}
