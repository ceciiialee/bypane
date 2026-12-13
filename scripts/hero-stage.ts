#!/usr/bin/env node
/**
 * Opens a clean, screenshot-ready side-by-side Rex demo window:
 *   - Left pane: realistic coding-agent conversation + live composer box that renders real push-backs from bypane
 *   - Right pane: live bypane companion with 5 clean tabs (Rollout, selection, Spring, Bench, Deploy)
 *
 * Press Ctrl+C in the left pane to close both panes cleanly.
 */
import { execFileSync } from "node:child_process"
import { loadDemoSurfaces } from "../src/demo.ts"
import { sendIpc } from "../src/ipc.ts"
import { detectCallerOrigin, detectRexIdentity, resolveSessionKey } from "../src/multiplexer.ts"
import { WorkspaceStore } from "../src/state.ts"

const A = {
  reset: "\x1b[0m",
  bold: "\x1b[1m",
  dim: "\x1b[2m",
  clear: "\x1b[2J\x1b[H",
  hideCursor: "\x1b[?25l",
  showCursor: "\x1b[?25h",
  accent: "\x1b[38;2;122;162;255m",
  green: "\x1b[38;2;95;215;135m",
  amber: "\x1b[38;2;245;166;35m",
  cyan: "\x1b[38;2;125;207;255m",
  muted: "\x1b[38;2;139;147;166m",
  white: "\x1b[38;2;230;237;247m",
  border: "\x1b[38;2;70;80;102m",
  bgCard: "\x1b[48;2;22;27;38m",
}

function wrapText(str: string, width: number): string[] {
  const words = str.split(/\s+/)
  const lines: string[] = []
  let cur = ""
  for (const w of words) {
    if (!cur) {
      cur = w
    } else if (cur.length + 1 + w.length <= width) {
      cur += ` ${w}`
    } else {
      lines.push(cur)
      cur = w
    }
  }
  if (cur) lines.push(cur)
  return lines
}

function findBypaneBlock(windowId: string, selfBlockId: string): string | null {
  try {
    const raw = execFileSync("rex", ["block", "ls", "--json", "--short=false"], {
      encoding: "utf8",
      timeout: 3000,
      stdio: ["ignore", "pipe", "ignore"],
    })
    const parsed = JSON.parse(raw) as {
      blocks?: { block_id: string; label: string; window_id: string }[]
    }
    const found = (parsed.blocks ?? []).find(
      (b) => b.window_id === windowId && b.block_id !== selfBlockId && b.label === "bypane",
    )
    return found?.block_id ?? null
  } catch {
    return null
  }
}

let composerDraft = ""

function renderChat(): void {
  const cols = Math.max(44, process.stdout.columns || 72)
  const rows = Math.max(20, process.stdout.rows || 36)
  const bodyW = Math.max(30, cols - 6)
  const boxInner = Math.max(28, cols - 6)

  const lines: string[] = []
  const leftTag = `${A.accent}${A.bold}◈ agent${A.reset}${A.muted} · api-gateway (main)${A.reset}`
  const rightTag = `${A.green}●${A.reset}${A.muted} bypane MCP${A.reset}`
  const gap = Math.max(2, cols - 4 - 28 - 12)
  lines.push(`  ${leftTag}${" ".repeat(gap)}${rightTag}`)
  lines.push(`  ${A.border}${"─".repeat(Math.max(10, cols - 4))}${A.reset}`)
  lines.push("")

  // Turn 1: User asks for code review
  for (const [i, l] of wrapText(
    "Open selection.ts so I can review the click tracking.",
    bodyW,
  ).entries()) {
    lines.push(i === 0 ? `  ${A.accent}${A.bold}❯${A.reset} ${A.white}${l}${A.reset}` : `    ${A.white}${l}${A.reset}`)
  }
  lines.push("")

  for (const [i, l] of wrapText(
    "Opened selection in bypane (lines 11–14 highlighted). Drag-select any lines and press n to quote-comment.",
    bodyW,
  ).entries()) {
    lines.push(i === 0 ? `  ${A.accent}●${A.reset} ${A.muted}${l}${A.reset}` : `    ${A.muted}${l}${A.reset}`)
  }
  lines.push("")

  // Incoming drag-to-quote feedback from bypane
  const quoteCard = [
    `[bypane · selection (file)]`,
    `File: src/selection.ts:11-14`,
    `Quote: "lastClickAt?: number  lastClickRow?: number …"`,
    `Note: collapse these into a single lastClick object`,
  ]
  const cardLabel = "pushed from bypane"
  lines.push(`  ${A.border}╭─ ${A.accent}${cardLabel}${A.border} ${"─".repeat(Math.max(1, boxInner - cardLabel.length - 3))}╮${A.reset}`)
  for (const ql of quoteCard) {
    const clipped = ql.length > boxInner - 2 ? `${ql.slice(0, boxInner - 3)}…` : ql
    const pad = " ".repeat(Math.max(0, boxInner - 2 - clipped.length))
    const col = ql.startsWith("[bypane") ? A.cyan : ql.startsWith("Note:") ? A.white : A.muted
    lines.push(`  ${A.border}│${A.reset} ${col}${clipped}${A.reset}${pad} ${A.border}│${A.reset}`)
  }
  lines.push(`  ${A.border}╰${"─".repeat(boxInner)}╯${A.reset}`)
  lines.push("")

  for (const [i, l] of wrapText(
    "Collapsed lastClickAt/Row/Col into a single optional lastClick object in src/selection.ts. All 18 tests passing.",
    bodyW,
  ).entries()) {
    lines.push(i === 0 ? `  ${A.green}✓${A.reset} ${A.white}${l}${A.reset}` : `    ${A.white}${l}${A.reset}`)
  }
  lines.push("")

  // Turn 2: User asks for live rollout tuner
  for (const [i, l] of wrapText(
    "Now help me tune the canary rollout — replicas, traffic split, region, and projected p99.",
    bodyW,
  ).entries()) {
    lines.push(i === 0 ? `  ${A.accent}${A.bold}❯${A.reset} ${A.white}${l}${A.reset}` : `    ${A.white}${l}${A.reset}`)
  }
  lines.push("")

  for (const [i, l] of wrapText(
    "Opened Rollout Tuner in bypane (tab 1) with live cost, p99 latency curve, and presets. Adjust the sliders and click Apply Rollout when ready — Spring, Bench, and Deploy are open in tabs 3–5.",
    bodyW,
  ).entries()) {
    lines.push(i === 0 ? `  ${A.accent}●${A.reset} ${A.muted}${l}${A.reset}` : `    ${A.muted}${l}${A.reset}`)
  }

  // Bottom composer box (shows live incoming bypane push-backs if user clicks Apply Rollout or adds a note!)
  const composerLines = composerDraft.trim()
    ? composerDraft.trim().split(/\r?\n/).slice(-5)
    : ["Adjust sliders in bypane, or type a message…"]
  const composerHeight = composerLines.length + 2

  process.stdout.write(A.clear)
  const maxBodyRows = Math.max(4, rows - composerHeight - 1)
  for (let i = 0; i < Math.min(lines.length, maxBodyRows); i++) {
    process.stdout.write(`${lines[i]}\n`)
  }
  const padRows = Math.max(0, rows - composerHeight - Math.min(lines.length, maxBodyRows) - 1)
  for (let i = 0; i < padRows; i++) process.stdout.write("\n")

  const topRule = `${A.border}╭${"─".repeat(boxInner)}╮${A.reset}`
  const botRule = `${A.border}╰${"─".repeat(boxInner)}╯${A.reset}`
  process.stdout.write(`  ${topRule}\n`)
  for (let i = 0; i < composerLines.length; i++) {
    const raw = composerLines[i]!
    const prefix = i === 0 ? "❯ " : "  "
    const maxLen = Math.max(8, boxInner - 2 - prefix.length)
    const clipped = raw.length > maxLen ? `${raw.slice(0, maxLen - 1)}…` : raw
    const pad = " ".repeat(Math.max(0, maxLen - clipped.length))
    const color = composerDraft.trim()
      ? raw.startsWith("[bypane")
        ? A.cyan
        : raw.startsWith("Submitted")
          ? A.green
          : A.white
      : A.dim
    process.stdout.write(
      `  ${A.border}│${A.reset} ${A.accent}${prefix}${A.reset}${color}${clipped}${A.reset}${pad} ${A.border}│${A.reset}\n`,
    )
  }
  process.stdout.write(`  ${botRule}`)
}

async function main(): Promise<void> {
  const rex = detectRexIdentity()
  const session = resolveSessionKey()
  const origin = detectCallerOrigin("agent")

  const store = new WorkspaceStore("tmp")
  loadDemoSurfaces(store)
  const tuner = store.get("demo-tuner")!
  const table = store.get("demo-table")!

  // Present all 5 clean screenshot tabs (auto-docks bypane right beside this window!)
  if (tuner.kind === "ui") {
    await sendIpc(
      session,
      {
        id: "hero-tuner",
        op: "present",
        payload: {
          id: "ex-tuner",
          kind: "ui",
          title: "Rollout",
          state: { replicas: 9, canaryPct: 20, region: "us-east", autoRollback: true },
          spec: tuner.spec,
          origin,
          focus: true,
        },
      },
      { autoDock: true },
    )
  }

  await sendIpc(
    session,
    {
      id: "hero-code",
      op: "present",
      payload: {
        id: "ex-code",
        kind: "file",
        title: "selection",
        path: "/home/exedev/dev/bypane/src/selection.ts",
        highlightStart: 11,
        highlightEnd: 14,
        origin,
        focus: false,
      },
    },
    { autoDock: false },
  )

  await sendIpc(
    session,
    {
      id: "hero-spring",
      op: "present",
      payload: {
        id: "ex-spring",
        kind: "app",
        title: "Spring",
        path: "/home/exedev/dev/bypane/examples/spring-studio.ts",
        origin,
        focus: false,
      },
    },
    { autoDock: false },
  )

  if (table.kind === "table") {
    await sendIpc(
      session,
      {
        id: "hero-table",
        op: "present",
        payload: {
          id: "ex-table",
          kind: "table",
          title: "Bench",
          columns: table.columns,
          rows: table.rows.map((r) => r.cells),
          origin,
          focus: false,
        },
      },
      { autoDock: false },
    )
  }

  await sendIpc(
    session,
    {
      id: "hero-ask",
      op: "present",
      payload: {
        id: "ex-ask",
        kind: "ask",
        title: "Deploy",
        mode: "select",
        prompt: "Which distribution channel should we publish first?",
        options: [
          "Canary (20% traffic, auto-rollback)",
          "Staging + full integration soak",
          "Production (100% immediate rollout)",
        ],
        origin,
        focus: false,
      },
    },
    { autoDock: false },
  )

  // Clear unread dots and settle back on Tab 1 (Rollout)
  for (const id of ["ex-code", "ex-spring", "ex-table", "ex-tuner"]) {
    await sendIpc(session, { id: `focus-${id}`, op: "focus", surfaceId: id }, { autoDock: false })
  }

  process.stdout.write(A.hideCursor)
  renderChat()

  if (process.stdin.isTTY) {
    process.stdin.setRawMode(true)
    process.stdin.resume()
  }

  const cleanup = () => {
    if (rex?.windowId && rex.blockId) {
      const bp = findBypaneBlock(rex.windowId, rex.blockId)
      if (bp) {
        try {
          execFileSync("rex", ["send", "-b", bp, "q"], { stdio: "ignore", timeout: 2000 })
        } catch {
          // Ignore.
        }
      }
    }
    if (process.stdin.isTTY) {
      try {
        process.stdin.setRawMode(false)
      } catch {
        // Ignore.
      }
    }
    process.stdout.write(A.showCursor)
  }

  process.stdout.on("resize", () => renderChat())
  process.on("SIGTERM", () => {
    cleanup()
    process.exit(0)
  })

  process.stdin.on("data", (buf: Buffer) => {
    const s = buf.toString("utf8")
    if (s === "\x03") {
      cleanup()
      process.exit(0)
    }
    if (s === "\x1b") {
      composerDraft = ""
      renderChat()
      return
    }
    // Render real pushed feedback from bypane live inside the composer!
    composerDraft += s
    renderChat()
  })
}

main().catch((err) => {
  process.stdout.write(A.showCursor)
  process.stderr.write(`${(err as Error).message}\n`)
  process.exit(1)
})
