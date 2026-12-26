import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from "node:fs"
import { createConnection } from "node:net"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { PassThrough } from "node:stream"
import { test } from "node:test"
import { createTestApp } from "tui"
import { createAgent } from "tui/agent"
import { selectPrompt } from "tui/prompt"
import { createIpcHandler, streamReadableToLog } from "../src/cli.ts"
import {
  activityAutoOpenedPathFor,
  activitySpoolPathFor,
  aggregateActivity,
  clearActivityAutoOpen,
  createDemoActivityEvents,
  readActivitySpool,
} from "../src/activity.ts"
import { loadConfig, saveConfig } from "../src/config.ts"
import { createDemoPng, loadDemoSurfaces } from "../src/demo.ts"
import {
  discoverHookTargets,
  ingestHookPayload,
  parseHarnessHookPayload,
  removeHookTarget,
} from "../src/hooks.ts"
import { MAX_SOCKET_PATH_BYTES, sendIpc, socketPathFor, startIpcServer } from "../src/ipc.ts"
import { handleMcpToolCall } from "../src/mcp.ts"
import { discoverMcpTargets, removeMcpTarget } from "../src/mcp-register.ts"
import {
  autoDockPane,
  canAutoDock,
  detectCallerOrigin,
  detectGhosttyIdentity,
  detectHerdrIdentity,
  focusOriginPane,
  inspectSessionDiagnostics,
  resolveSessionKey,
  sendToOriginPane,
  setGhosttyScriptRunner,
} from "../src/multiplexer.ts"
import { decodePng, isPngBuffer } from "../src/png.ts"
import { runHooksSubcommand, runSetupWizard } from "../src/setup.ts"
import { BYPANE_SKILL_MD, discoverSkillTargets, installSkillTo, removeSkillFrom } from "../src/skill.ts"
import { MAX_LOG_LINES, WorkspaceStore } from "../src/state.ts"
import { openActivityEntry } from "../src/activity-surface.ts"
import { parseUnifiedDiff } from "../src/diff.ts"
import {
  checkForUpdate,
  detectInstallMethod,
  getCachedUpdateInfo,
  isNewerVersion,
  runUpdateCommand,
  UPDATE_CHECK_TTL_MS,
} from "../src/update.ts"
import { bypaneTheme, createBypaneUi } from "../src/ui.ts"

// Keep tests hermetic when run inside a real Ghostty or Rex: never probe or split the developer's terminal.
process.env.BYPANE_GHOSTTY = "0"
process.env.BYPANE_ACTIVITY_AUTODOCK = "0"

test("PNG pure-TS decoder roundtrips generated demo PNG and renders via Kitty and half-blocks", () => {
  const png = createDemoPng(32, 20)
  assert.equal(isPngBuffer(png), true)
  const decoded = decodePng(png)
  assert.equal(decoded.width, 32)
  assert.equal(decoded.height, 20)
  assert.equal(decoded.rgba.length, 32 * 20 * 4)
  assert.equal(decoded.rgba[3], 255)

  const imgPath = join(tmpdir(), `bypane-test-${process.pid}.png`)
  writeFileSync(imgPath, png)
  try {
    const store = new WorkspaceStore("test-img")
    store.present({ kind: "image", title: "shot.png", path: imgPath, caption: "Test shot" })

    const uiKitty = createBypaneUi(store, "/tmp/test.sock")
    const appKitty = createTestApp({ columns: 70, rows: 22, graphics: true, theme: bypaneTheme, view: uiKitty.view, keys: uiKitty.keys })
    assert.ok(appKitty.graphics().length > 0, "Expected Kitty graphics output")
    assert.ok(appKitty.screen().join("\n").includes("shot.png"))

    const uiBlocks = createBypaneUi(store, "/tmp/test.sock")
    const appBlocks = createTestApp({ columns: 70, rows: 22, graphics: false, theme: bypaneTheme, view: uiBlocks.view, keys: uiBlocks.keys })
    assert.equal(appBlocks.graphics().length, 0)
    assert.ok(appBlocks.screen().join("\n").includes("Test shot"))
  } finally {
    unlinkSync(imgPath)
  }
})

test("Markdown surface syncs checklist toggles, saves notes, and sends structured feedback on 's'", () => {
  const store = new WorkspaceStore("test-md")
  store.present({
    id: "plan",
    kind: "markdown",
    title: "Plan",
    content: "# Ship Plan\n\n- [x] Done task\n- [ ] Next task\n\n```bash\n- [ ] Not a real checklist item\n```\n",
    origin: { mux: "rex", paneId: "block:test-origin" },
  })

  const sent: { summary: string }[] = []
  const ui = createBypaneUi(store, "/tmp/test.sock", {
    onSendFeedback: (_s, summary) => {
      sent.push({ summary })
      return { ok: true, via: "mock-rex" }
    },
  })
  const app = createTestApp({ columns: 80, rows: 24, mouse: true, theme: bypaneTheme, view: ui.view, keys: ui.keys })

  const initial = app.screen().join("\n")
  assert.ok(initial.includes("Ship Plan"))
  assert.ok(initial.includes("Checklist (1/2)"))

  // Checklist strip defaults to collapsed — expand it with 'x' first.
  app.press("x")

  // Tab from ScrollArea to CheckboxGroup, move to second task, toggle with Space.
  app.press("tab")
  app.press("down")
  app.press("space")

  const surface = store.get("plan")
  assert.ok(surface && surface.kind === "markdown")
  assert.equal(surface.checklist[1]?.checked, true)
  assert.ok(surface.content.includes("- [x] Next task"))
  assert.ok(app.screen().join("\n").includes("Checklist (2/2)"))

  // Add a note with Ctrl+E (works even when CheckboxGroup has focus) — Enter saves AND pushes only that note immediately!
  app.press("ctrl+e")
  app.type("Looks ready to ship")
  app.press("enter")
  assert.equal(surface.notes.length, 1)
  assert.equal(surface.notes[0]?.text, "Looks ready to ship")
  assert.equal(surface.notes[0]?.context, "2/2 checked")
  assert.ok(surface.notes[0]?.sentAt !== undefined)
  assert.equal(sent.length, 1)
  assert.ok(sent[0]!.summary.includes("Checked (2): Done task; Next task"))
  assert.ok(sent[0]!.summary.includes("Note: Looks ready to ship"))

  // Explicit Ctrl+S pushes current checklist state without duplicating the already-transmitted note.
  app.press("ctrl+s")
  assert.equal(sent.length, 2)
  assert.ok(sent[1]!.summary.includes("Checked (2): Done task; Next task"))
  assert.ok(!sent[1]!.summary.includes("Looks ready to ship"))

  // Clipboard copy ('y') still copies full snapshot including all historical scoped notes.
  app.press("y")
  assert.ok(app.copied().join("\n").includes("- [2/2 checked] Looks ready to ship"))
})

test("phux touch footer opens notes and pastes without implying submit", () => {
  const store = new WorkspaceStore("phux-0123456789abcdef0123")
  store.present({
    kind: "markdown", title: "Plan", content: "# Review",
    origin: { mux: "phux", paneId: "@1", phux: { socket: "/tmp/phux", paneKey: "fake", instance: "1:1" } },
  })
  const sent: string[] = []
  const ui = createBypaneUi(store, "/tmp/test.sock", {
    onSendFeedback: (_surface, summary) => { sent.push(summary); return { ok: true, via: "phux paste" } },
  })
  const app = createTestApp({ columns: 36, rows: 22, mouse: true, theme: bypaneTheme, view: ui.view, keys: ui.keys })
  const header = app.screen()[0] ?? ""
  assert.ok(header.includes("1 surface · phux"), `Expected '1 surface · phux' badge in header, got: ${header}`)
  function tapLabel(label: string) {
    const rows = app.screen()
    const y = rows.findIndex((row) => row.includes(label))
    assert.notEqual(y, -1, label)
    app.click(rows[y]!.indexOf(label) + 1, y)
  }
  tapLabel("+ Note")
  app.type("Looks good")
  app.press("enter")
  assert.equal(sent.length, 1)
  assert.match(sent[0]!, /Looks good/)
  tapLabel("Paste to origin")
  assert.equal(sent.length, 2)
  assert.match(app.screen().join("\n"), /Pasted in origin · not submitted/)
})

test("QuickLook renders binary file card and invokes host opener on 'o'", () => {
  const pdfPath = join(tmpdir(), `bypane-test-${process.pid}.pdf`)
  writeFileSync(pdfPath, Buffer.from("%PDF-1.4\n%fake\n\0\0"))
  try {
    const store = new WorkspaceStore("test-file")
    store.present({ kind: "file", path: pdfPath })
    const opened: string[] = []
    const ui = createBypaneUi(store, "/tmp/test.sock", {
      onOpenExternal: (target) => {
        opened.push(target)
        return { ok: true, via: "rex open" }
      },
    })
    const app = createTestApp({ columns: 80, rows: 20, theme: bypaneTheme, view: ui.view, keys: ui.keys })
    const screen = app.screen().join("\n")
    assert.ok(screen.includes("QuickLook · External File"))
    assert.ok(screen.includes("Press [o] to open"))

    app.press("o")
    assert.deepEqual(opened, [pdfPath])
  } finally {
    unlinkSync(pdfPath)
  }
})

test("Table filters live, sorts numerically, copies selection; Chart and Log render cleanly", () => {
  const store = new WorkspaceStore("test-data")
  store.present({
    id: "tbl",
    kind: "table",
    title: "Bench",
    columns: ["name", "latency"],
    rows: [
      { id: "a", name: "alpha", latency: "120 ms" },
      { id: "b", name: "beta", latency: "14 ms" },
      { id: "c", name: "gamma", latency: "45 ms" },
    ],
  })
  store.present({
    id: "chr",
    kind: "chart",
    title: "Latency",
    unit: "ms",
    series: [{ name: "p95", values: [12, 18, 9, 25, 14, 11] }],
    focus: false,
  })
  store.present({
    id: "lg",
    kind: "log",
    title: "Worker Log",
    lines: ["INFO boot ok", "WARN retry 1", "ERROR timeout"],
    focus: false,
  })

  const ui = createBypaneUi(store, "/tmp/test.sock")
  const app = createTestApp({ columns: 80, rows: 24, theme: bypaneTheme, view: ui.view, keys: ui.keys })

  // Filter table for "beta"
  app.press("ctrl+f")
  app.type("beta")
  app.press("enter")
  const filtered = app.screen().join("\n")
  assert.ok(filtered.includes("1/3"))
  assert.ok(filtered.includes("beta"))
  assert.ok(!filtered.includes("alpha"))

  // Copy selected row
  app.press("enter")
  app.press("y")
  assert.ok(app.copied().join("\n").includes("beta"))

  // Clear filter and verify numeric sort via 'r' (col 0 asc -> desc -> col 1 asc: 14 ms before 120 ms)
  app.press("ctrl+f")
  app.press("backspace")
  app.press("backspace")
  app.press("backspace")
  app.press("backspace")
  app.press("enter")
  app.press("r") // col 0 asc
  app.press("r") // col 0 desc
  app.press("r") // col 1 asc (latency: 14 ms, 45 ms, 120 ms)
  const sortedScreen = app.screen().join("\n")
  assert.ok(sortedScreen.indexOf("14 ms") < sortedScreen.indexOf("120 ms"))

  // Switch to Chart tab (tab 2)
  app.press("2")
  const chartScreen = app.screen().join("\n")
  assert.ok(chartScreen.includes("p95"))
  assert.ok(chartScreen.includes("last 11.00 ms"))

  // Switch to Log tab (tab 3), append a line, filter for ERROR
  app.press("3")
  store.appendLog("lg", ["ERROR fatal crash"])
  app.frame.redraw()
  app.settle()
  app.press("/")
  app.type("ERROR")
  app.press("enter")
  const logScreen = app.screen().join("\n")
  assert.ok(logScreen.includes("2/4 lines"))
  assert.ok(logScreen.includes("fatal crash"))
})

test("Ask surface enforces human-only submission against tui/agent while allowing real human submit", async () => {
  const store = new WorkspaceStore("test-ask")
  store.present({
    id: "gate",
    kind: "ask",
    title: "Approve Deploy",
    mode: "select",
    prompt: "Choose rollout channel",
    options: [
      { value: "canary", label: "Canary (5%)" },
      { value: "prod", label: "Production (100%)" },
    ],
  })

  const ui = createBypaneUi(store, "/tmp/test.sock")
  const app = createTestApp({ columns: 80, rows: 22, theme: bypaneTheme, view: ui.view, keys: ui.keys })
  const agent = createAgent(app, { allow: ui.allowAgentStep })

  // Agent can inspect snapshot and highlight an option, but MUST be refused on select or untargeted enter.
  const snap = agent.snapshot()
  assert.ok(snap.components.some((c) => c.ref === "ask-select-gate"))

  const hiRes = agent.act({ steps: [{ ref: "ask-select-gate", action: "highlight", args: ["prod"] }] })
  assert.equal(hiRes.ok, true)

  const blockedSelect = agent.act({ steps: [{ ref: "ask-select-gate", action: "select", args: ["prod"] }] })
  assert.equal(blockedSelect.ok, false)

  const blockedEnter = agent.act({ steps: [{ ref: "", action: "press", args: ["enter"] }] })
  assert.equal(blockedEnter.ok, false)

  const askSurf = store.get("gate")
  assert.ok(askSurf && askSurf.kind === "ask")
  assert.equal(askSurf.answer.status, "pending")

  // Real human presses Enter -> waiter resolves immediately!
  const waiter = store.waitForAsk("gate", 2000)
  app.press("enter")
  const ans = await waiter
  assert.equal(ans.status, "submitted")
  assert.equal(ans.value, "prod")
  assert.ok(app.screen().join("\n").includes("✓ ANSWERED"))
})

test("Unix socket IPC and MCP tool bridge work end-to-end including blocking ask", async () => {
  const session = `bypane-test-ipc-${process.pid}`
  const store = new WorkspaceStore(session)
  const ui = createBypaneUi(store, "/tmp/test.sock")
  const app = createTestApp({ columns: 80, rows: 24, theme: bypaneTheme, view: ui.view, keys: ui.keys })
  const driver = createAgent(app, { allow: ui.allowAgentStep })

  const server = startIpcServer(
    session,
    createIpcHandler(
      store,
      () => driver,
      () => {
        app.frame.redraw()
        app.settle()
      },
    ),
  )

  try {
    // 1. Present a markdown plan over MCP tool handler
    const pres = await handleMcpToolCall(
      session,
      "bypane_present",
      {
        id: "spec",
        kind: "markdown",
        title: "Spec",
        content: "# Spec\n\n- [ ] Step A\n",
      },
      false,
    )
    assert.equal(pres.isError, false)

    // 2. List surfaces over IPC
    const listRes = await sendIpc(session, { id: "1", op: "list" }, { autoDock: false })
    assert.equal(listRes.ok, true)
    assert.equal(store.surfaces.length, 1)

    // 3. Call blocking bypane_ask over MCP while simulating human submit 40ms later
    const askPromise = handleMcpToolCall(
      session,
      "bypane_ask",
      {
        id: "confirm-1",
        title: "Confirm",
        mode: "confirm",
        prompt: "Proceed with release?",
        wait: true,
        timeoutMs: 3000,
      },
      false,
    )

    setTimeout(() => {
      app.press("enter")
    }, 50)

    const askOut = await askPromise
    assert.equal(askOut.isError, false)
    const parsed = JSON.parse(askOut.text) as { answer: { status: string; value: boolean } }
    assert.equal(parsed.answer.status, "submitted")
    assert.equal(parsed.answer.value, true)

    // 4. Snapshot + demo load sanity check
    const snapRes = await handleMcpToolCall(session, "bypane_snapshot", {}, false)
    assert.equal(snapRes.isError, false)
    assert.ok(snapRes.text.includes("ANSWERED"))

    loadDemoSurfaces(store)
    assert.ok(store.surfaces.length >= 7)
    assert.equal(store.get("demo-code")?.kind, "file")
    assert.equal(store.get("demo-spring")?.kind, "app")
    assert.equal(store.get("demo-chart"), undefined)
  } finally {
    server.close()
  }
})

test("Tab underline snaps cleanly under active tab when pane is resized / zoomed", () => {
  const store = new WorkspaceStore("test-resize")
  loadDemoSurfaces(store)
  const ui = createBypaneUi(store, "/tmp/test.sock")
  const app = createTestApp({ columns: 60, rows: 24, theme: bypaneTheme, view: ui.view, keys: ui.keys })

  // Select tab 2 while narrow (60 cols) and settle spring
  app.press("2")
  for (let i = 0; i < 30; i++) app.advance(30)

  // Simulate Rex zoom to 140 cols
  app.resize(140, 40)
  app.settle()
  const zoomed = app.screen()
  const tabRow = zoomed[1] ?? ""
  const ruleRow = zoomed[2] ?? ""
  const tabStart = tabRow.indexOf("2:rollout.ts")
  const barStart = ruleRow.indexOf("━")
  assert.ok(tabStart > 0, `Expected full tab 2 label after zoom, got: ${tabRow}`)
  assert.ok(Math.abs(barStart - (tabStart - 1)) <= 1, `Expected underline near col ${tabStart - 1}, got ${barStart}`)

  // Unzoom back to 60 cols
  app.resize(60, 24)
  app.settle()
  const unzoomed = app.screen()
  const tab2Col = (unzoomed[1] ?? "").indexOf("2:")
  const barCol = (unzoomed[2] ?? "").indexOf("━")
  assert.ok(tab2Col > 0)
  assert.ok(Math.abs(barCol - (tab2Col - 1)) <= 1, `Expected underline near col ${tab2Col - 1}, got ${barCol}`)
})

test("Skill repo file matches embedded SKILL.md, installs/removes safely, and setup wizard persists config", async () => {
  const repoSkill = readFileSync(new URL("../skills/bypane/SKILL.md", import.meta.url), "utf8")
  assert.equal(repoSkill, BYPANE_SKILL_MD)

  const fakeHome = mkdtempSync(join(tmpdir(), "bypane-home-"))
  try {
    // Non-interactive setup wizard invokes permanent CLI install automatically, writes config + skill
    let installCalled = 0
    let setupOut = ""
    await runSetupWizard({
      yes: true,
      overrideHome: fakeHome,
      writeOut: (s) => {
        setupOut += s
      },
      installCli: () => {
        installCalled++
        return { status: "installed", via: "npm install -g @bypane/cli" }
      },
    })
    assert.equal(installCalled, 1)
    assert.ok(setupOut.includes("bypane mcp"))
    const cfg = loadConfig(fakeHome)
    assert.equal(cfg.autoDock, true)
    assert.equal(cfg.splitDirection, "right")
    assert.equal(cfg.splitRatio, 44)

    const targets = discoverSkillTargets(fakeHome, fakeHome)
    const agents = targets.find((t) => t.id === "agents")
    assert.ok(agents && agents.installed && agents.managed)
    assert.equal(existsSync(agents.path), true)

    // Save custom layout config and verify roundtrip
    saveConfig(
      { autoDock: true, activityAutoDock: true, checkUpdates: true, splitDirection: "below", splitRatio: 38 },
      fakeHome,
    )
    const updatedCfg = loadConfig(fakeHome)
    assert.equal(updatedCfg.splitDirection, "below")
    assert.equal(updatedCfg.splitRatio, 38)

    // Managed skill removes cleanly
    const removed = removeSkillFrom(agents.path)
    assert.equal(removed.status, "removed")
    assert.equal(existsSync(agents.path), false)

    // Unmanaged custom SKILL.md is protected unless force=true
    installSkillTo(agents.path)
    writeFileSync(agents.path, "# Custom user skill\n", "utf8")
    assert.equal(removeSkillFrom(agents.path, false).status, "unmanaged")
    assert.equal(removeSkillFrom(agents.path, true).status, "removed")
  } finally {
    rmSync(fakeHome, { recursive: true, force: true })
  }
})

test("tui/prompt selectPrompt works cleanly with bypaneTheme for setup wizard", () => {
  let picked: string | null = null
  const app = createTestApp({
    columns: 72,
    rows: 10,
    ...selectPrompt(
      {
        theme: bypaneTheme,
        message: "Auto-dock placement?",
        items: [
          { value: "right:44", label: "Right (44%)" },
          { value: "below:38", label: "Below (38%)" },
        ],
        defaultValue: "right:44",
      },
      (v) => {
        picked = v
      },
    ),
  })
  assert.ok(app.screen().join("\n").includes("Auto-dock placement?"))
  app.press("down")
  app.press("enter")
  assert.equal(picked, "below:38")
})

test("Generative UI Rollout Tuner renders @json-render/tui + custom controls, syncs live state, and enforces human-only submit", async () => {
  const store = new WorkspaceStore("test-ui-tuner")
  loadDemoSurfaces(store)
  store.focus("demo-tuner")

  const sent: string[] = []
  const ui = createBypaneUi(store, "/tmp/test.sock", {
    onSendFeedback: (_s, summary) => {
      sent.push(summary)
      return { ok: true, via: "mock-rex" }
    },
  })
  const app = createTestApp({ columns: 92, rows: 34, mouse: true, theme: bypaneTheme, view: ui.view, keys: ui.keys })
  const agent = createAgent(app, { allow: ui.allowAgentStep })

  // Initial render: replicas=4, region=us-east, canaryPct=20%, autoRollback=true
  const screen0 = app.screen().join("\n")
  assert.ok(screen0.includes("Topology"))
  assert.ok(screen0.includes("4 pods · us-east"))
  assert.ok(screen0.includes("20% traffic"))
  assert.ok(screen0.includes("auto-rollback ON"))
  assert.ok(screen0.includes("Apply Rollout"))

  // First focusable control is Replicas slider; Shift+Right steps by 5 (4 -> 9)
  app.press("shift+right")
  const surf = store.get("demo-tuner")
  assert.ok(surf && surf.kind === "ui")
  assert.equal(surf.state.replicas, 9)

  // Reactive $template updates immediately
  const screen1 = app.screen().join("\n")
  assert.ok(screen1.includes("9 pods · us-east"), `Expected 9 pods · us-east in:\n${screen1}`)

  // Tab to Canary slider, step right once (20 -> 25)
  app.press("tab")
  app.press("right")
  assert.equal(surf.state.canaryPct, 25)
  assert.ok(app.screen().join("\n").includes("25% traffic"))

  // Tab to Region segmented control, switch right (us-east -> eu-west)
  app.press("tab")
  app.press("right")
  assert.equal(surf.state.region, "eu-west")

  // Tab to Auto-rollback toggle, flip with Space (true -> false)
  app.press("tab")
  app.press("space")
  assert.equal(surf.state.autoRollback, false)
  assert.ok(app.screen().join("\n").includes("auto-rollback OFF"))

  // Agent snapshot exposes slider/toggle/segmented/button, and human-only submit is blocked!
  const snap = agent.snapshot()
  assert.ok(snap.components.some((c) => c.ref === "replicasSlider"))
  assert.ok(snap.components.some((c) => c.ref === "applyBtn"))
  const blocked = agent.act({ steps: [{ ref: "applyBtn", action: "press", args: [] }] })
  assert.equal(blocked.ok, false)
  assert.equal(surf.submission.status, "idle")

  // Ctrl+S pushes structured UI state back to originating agent pane
  app.press("ctrl+s")
  assert.equal(sent.length, 1)
  assert.ok(sent[0]!.includes("replicas=9"))
  assert.ok(sent[0]!.includes('region="eu-west"'))
  assert.ok(sent[0]!.includes("autoRollback=false"))

  // Tab across Safe Default -> High Scale -> Apply Rollout and submit as human
  app.press("tab") // Safe Default
  app.press("tab") // High Scale
  app.press("tab") // Apply Rollout
  const waiter = store.waitForUi("demo-tuner", 2000)
  app.press("enter")
  const sub = await waiter
  assert.equal(sub.status, "submitted")
  if (sub.status === "submitted") {
    assert.equal(sub.action, "apply")
    assert.equal(sub.state.replicas, 9)
  }
  assert.ok(app.screen().join("\n").includes("✓ Submitted (apply)"))
  ui.dispose()
})

test("Generative UI interactive Gantt timeline updates reactive stage inspector and works via MCP bypane_ui", async () => {
  const session = `bypane-test-ui-${process.pid}`
  const store = new WorkspaceStore(session)
  loadDemoSurfaces(store)
  store.focus("demo-timeline")

  const ui = createBypaneUi(store, "/tmp/test.sock")
  const app = createTestApp({ columns: 92, rows: 28, mouse: true, theme: bypaneTheme, view: ui.view, keys: ui.keys })
  const driver = createAgent(app, { allow: ui.allowAgentStep })

  const before = app.screen().join("\n")
  assert.ok(before.includes("Pipeline Waterfall"))
  assert.ok(before.includes("Stage: canary"))
  assert.ok(before.includes("↑/↓ select"))

  // Move right/down to Global Promotion -> reactive stage card updates immediately!
  app.press("right")
  const after = app.screen().join("\n")
  assert.ok(after.includes("Stage: global"), `Expected Stage: global in:\n${after}`)

  // Also test end-to-end blocking `bypane_ui` over Unix socket IPC + MCP
  const server = startIpcServer(
    session,
    createIpcHandler(
      store,
      () => driver,
      () => {
        app.frame.redraw()
        app.settle()
      },
    ),
  )
  try {
    const uiPromise = handleMcpToolCall(
      session,
      "bypane_ui",
      {
        id: "mcp-tuner",
        title: "Temp Tuner",
        wait: true,
        timeoutMs: 3000,
        spec: {
          root: "root",
          state: { temp: 70 },
          elements: {
            root: {
              type: "Stack",
              props: { direction: "vertical", gap: 1 },
              children: ["tempSlider", "saveBtn"],
            },
            tempSlider: {
              type: "Slider",
              props: {
                value: { $bindState: "/temp" },
                label: "Temperature",
                min: 0,
                max: 100,
                step: 5,
                unit: "%",
              },
              children: [],
            },
            saveBtn: {
              type: "Button",
              props: { label: "Save", tone: "primary" },
              on: { press: { action: "submit", params: { action: "confirm" } } },
              children: [],
            },
          },
        },
      },
      false,
    )

    setTimeout(() => {
      app.press("right") // 70 -> 75
      app.press("tab") // focus Save button
      app.press("enter") // human submit
    }, 60)

    const out = await uiPromise
    assert.equal(out.isError, false)
    const parsed = JSON.parse(out.text) as {
      submission: { status: string; action: string; state: { temp: number } }
    }
    assert.equal(parsed.submission.status, "submitted")
    assert.equal(parsed.submission.action, "confirm")
    assert.equal(parsed.submission.state.temp, 75)
  } finally {
    server.close()
    ui.dispose()
  }
})

test("@json-render/tui standard widgets, confirm dialogs, custom actions (send/toast/exit), and live patches/statePatch", async () => {
  const store = new WorkspaceStore("test-json-render-features")
  const sent: string[] = []
  const ui = createBypaneUi(store, "/tmp/test.sock", {
    onSendFeedback: (_s, summary) => {
      sent.push(summary)
      return { ok: true, via: "mock-pane" }
    },
  })

  store.present({
    id: "dash",
    kind: "ui",
    title: "Deploy Console",
    wait: true,
    origin: { mux: "standalone", label: "agent" },
    spec: {
      root: "root",
      state: {
        tab: "overview",
        note: "initial",
        status: "Ready",
      },
      elements: {
        root: {
          type: "Stack",
          props: { direction: "vertical", gap: 1 },
          children: ["statusText", "tabs", "noteInput", "row"],
        },
        statusText: {
          type: "Text",
          props: { content: { $template: "Status: ${/status}" }, tone: "primary" },
          children: [],
        },
        tabs: {
          type: "Tabs",
          props: {
            value: { $bindState: "/tab" },
            items: [
              { value: "overview", label: "Overview" },
              { value: "logs", label: "Logs" },
            ],
            size: 5,
          },
          children: ["overviewPanel", "logsPanel"],
        },
        overviewPanel: {
          type: "Table",
          props: {
            columns: [{ label: "Service" }, { label: "State" }],
            rows: [
              { value: "api", cells: ["api", "healthy"] },
              { value: "worker", cells: ["worker", "healthy"] },
            ],
          },
          children: [],
        },
        logsPanel: {
          type: "Text",
          props: { content: "Streaming logs..." },
          children: [],
        },
        noteInput: {
          type: "Input",
          props: { value: { $bindState: "/note" }, label: "Release note", size: 2 },
          children: [],
        },
        row: {
          type: "Stack",
          props: { direction: "horizontal", gap: 1, size: 1 },
          children: ["toastBtn", "sendBtn", "exitBtn"],
        },
        toastBtn: {
          type: "Button",
          props: { label: "Ping" },
          on: { press: { action: "toast", params: { message: "Pinged!", tone: "info" } } },
          children: [],
        },
        sendBtn: {
          type: "Button",
          props: { label: "Notify" },
          on: { press: { action: "send", params: { message: "Heads up from UI" } } },
          children: [],
        },
        exitBtn: {
          type: "Button",
          props: { label: "Finish", tone: "primary" },
          on: {
            press: {
              action: "exit",
              params: { result: { deployed: true } },
              confirm: {
                title: "Confirm Deploy",
                message: "Proceed with release?",
                confirmLabel: "Deploy",
                cancelLabel: "Back",
              },
            },
          },
          children: [],
        },
      },
    },
  })

  const app = createTestApp({ columns: 92, rows: 30, mouse: true, theme: bypaneTheme, view: ui.view, keys: ui.keys })
  const s0 = app.screen().join("\n")
  assert.ok(s0.includes("Deploy Console"), "bypane header preserved")
  assert.ok(s0.includes("Status: Ready"))
  assert.ok(s0.includes("Overview"))
  assert.ok(s0.includes("api"))

  // Live statePatch updates in place without tearing down the session
  store.present({
    id: "dash",
    kind: "ui",
    statePatch: { "/status": "Baked" },
  })
  app.frame.redraw()
  app.settle()
  assert.ok(app.screen().join("\n").includes("Status: Baked"))

  // Live JSON Patch updates element text in place while preserving state
  store.present({
    id: "dash",
    kind: "ui",
    patches: [{ op: "replace", path: "/elements/logsPanel/props/content", value: "Patched logs!" }],
  })
  app.frame.redraw()
  app.settle()
  const surf = store.get("dash")
  assert.ok(surf && surf.kind === "ui")
  assert.equal(surf.state.status, "Baked")

  function focusRef(ref: string): void {
    for (let i = 0; i < 30; i++) {
      if (app.focused() === ref || app.focused().startsWith(`${ref}/`)) return
      app.press("tab")
    }
    throw new Error(`Could not focus ${ref}; currently focused: ${app.focused()}`)
  }

  // Focus toastBtn -> press -> sets toast
  focusRef("toastBtn")
  app.press("enter")
  assert.equal(store.toast?.text, "Pinged!")

  // Focus sendBtn -> press -> pushes message + state without submitting
  focusRef("sendBtn")
  app.press("enter")
  assert.equal(sent.length, 1)
  assert.ok(sent[0]!.includes("Heads up from UI"))
  assert.equal(surf.submission.status, "pending")

  // Focus exitBtn -> press -> opens confirm dialog; Escape closes confirm dialog without cancelling bypane surface!
  focusRef("exitBtn")
  app.press("enter")
  assert.ok(app.screen().join("\n").includes("Confirm Deploy"))
  app.press("escape")
  assert.equal(surf.submission.status, "pending", "Escape should dismiss confirm dialog, not cancel surface")

  // Open confirm again and accept -> built-in `exit` resolves waitForUi with result
  focusRef("exitBtn")
  app.press("enter")
  assert.ok(app.screen().join("\n").includes("Confirm Deploy"))
  const waiter = store.waitForUi("dash", 2000)
  app.press("enter") // focused on __confirm_accept__
  const sub = await waiter
  assert.equal(sub.status, "submitted")
  if (sub.status === "submitted") {
    assert.equal(sub.action, "exit")
    assert.deepEqual(sub.result, { deployed: true })
  }
  ui.dispose()
})

test("Notes capture state scope, send only the new note on Enter, and keep per-note scope in full summary", () => {
  const store = new WorkspaceStore("test-note-scope")
  loadDemoSurfaces(store)
  store.focus("demo-timeline")

  const sent: string[] = []
  const ui = createBypaneUi(store, "/tmp/test.sock", {
    onSendFeedback: (_s, summary) => {
      sent.push(summary)
      return { ok: true, via: "mock-rex" }
    },
  })
  const app = createTestApp({ columns: 92, rows: 28, mouse: true, theme: bypaneTheme, view: ui.view, keys: ui.keys })

  // Note 1 while stage="canary": dialog shows scope, Enter sends ONLY note 1 under stage="canary"
  app.press("n")
  assert.ok(app.screen().join("\n").includes('Scope: stage="canary"'))
  app.type("canary looks slow")
  app.press("enter")

  assert.equal(sent.length, 1)
  assert.ok(sent[0]!.includes('State: stage="canary"'))
  assert.ok(sent[0]!.includes("Note: canary looks slow"))

  // Move up to stage="build" (canary -> tests -> build = 2 up presses) and add Note 2
  app.press("up")
  app.press("up")
  const surf = store.get("demo-timeline")
  assert.ok(surf && surf.kind === "ui")
  assert.equal(surf.state.stage, "build")

  app.press("n")
  assert.ok(app.screen().join("\n").includes('Scope: stage="build"'))
  app.type("cache docker layers here")
  app.press("enter")

  // Second send MUST ONLY include Note 2 under stage="build" — never duplicate Note 1 under the wrong stage!
  assert.equal(sent.length, 2)
  assert.ok(sent[1]!.includes('State: stage="build"'))
  assert.ok(sent[1]!.includes("Note: cache docker layers here"))
  assert.ok(!sent[1]!.includes("canary looks slow"))

  // In-pane Notes strip displays each note tagged with its own captured stage and sent checkmark
  const stripScreen = app.screen().join("\n")
  assert.ok(stripScreen.includes('✓ [stage="build"] cache docker layers here'))
  assert.ok(stripScreen.includes('✓ [stage="canary"] canary looks slow'))

  // Explicit Ctrl+S does NOT re-dump already-transmitted notes; clipboard 'y' still exports full scoped history
  app.press("ctrl+s")
  assert.equal(sent.length, 3)
  assert.ok(sent[2]!.includes('State: stage="build"'))
  assert.ok(!sent[2]!.includes("canary looks slow"))
  assert.ok(!sent[2]!.includes("cache docker layers here"))

  app.press("y")
  const copied = app.copied().join("\n")
  assert.ok(copied.includes('- [stage="canary"] canary looks slow'))
  assert.ok(copied.includes('- [stage="build"] cache docker layers here'))
})

test("Non-blocking UI submit button immediately pushes state + action without needing 's' or duplicating sent notes", () => {
  const store = new WorkspaceStore("test-ui-autosend")
  loadDemoSurfaces(store)
  store.focus("demo-tuner")

  const sent: string[] = []
  const ui = createBypaneUi(store, "/tmp/test.sock", {
    onSendFeedback: (_s, summary) => {
      sent.push(summary)
      return { ok: true, via: "mock-rex" }
    },
  })
  const app = createTestApp({ columns: 92, rows: 34, mouse: true, theme: bypaneTheme, view: ui.view, keys: ui.keys })

  // Leave a note first (auto-sent immediately and marked sentAt)
  app.press("n")
  app.type("note state 1")
  app.press("enter")
  assert.equal(sent.length, 1)
  assert.ok(sent[0]!.includes("Note: note state 1"))

  // Adjust replicas (4 -> 9) and press Apply Rollout without ever pressing 's'
  app.press("shift+right")
  app.press("tab") // canaryPct
  app.press("tab") // region
  app.press("tab") // autoRollback
  app.press("tab") // Safe Default
  app.press("tab") // High Scale
  app.press("tab") // Apply Rollout
  app.press("enter")

  // Apply Rollout MUST immediately push state + Submitted action, WITHOUT re-sending "note state 1"
  assert.equal(sent.length, 2)
  assert.ok(sent[1]!.includes("replicas=9"))
  assert.ok(sent[1]!.includes("Submitted action: apply"))
  assert.ok(!sent[1]!.includes("note state 1"))

  // Subsequent 's' after modifying replicas (9 -> 10) sends fresh state with no stale submit or old notes
  app.press("tab") // workspace-tabs
  app.press("tab") // back to Replicas slider
  app.press("right")
  app.press("ctrl+s")
  assert.equal(sent.length, 3)
  assert.ok(sent[2]!.includes("replicas=10"))
  assert.ok(!sent[2]!.includes("Submitted action: apply"))
  assert.ok(!sent[2]!.includes("note state 1"))
})

async function waitForCondition(check: () => boolean, timeoutMs = 4000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (check()) return
    await new Promise((r) => setTimeout(r, 20))
  }
  assert.fail(`Timed out after ${timeoutMs}ms waiting for condition`)
}

test("Tier 2 app runs external Spring Studio .ts worker with tui + bypane/primitives, live state streaming, notes, and submit", async () => {
  const store = new WorkspaceStore("test-t2-spring")
  const springPath = new URL("../examples/spring-studio.ts", import.meta.url).pathname
  store.present({
    id: "spring",
    kind: "app",
    title: "Spring Studio",
    path: springPath,
    state: { stiffness: 260, damping: 20, mass: 1 },
    origin: { mux: "rex", paneId: "block:test-origin" },
  })

  const sent: string[] = []
  const ui = createBypaneUi(store, "/tmp/test.sock", {
    onSendFeedback: (_s, summary) => {
      sent.push(summary)
      return { ok: true, via: "mock-rex" }
    },
  })
  const app = createTestApp({ columns: 92, rows: 30, mouse: true, theme: bypaneTheme, view: ui.view, keys: ui.keys })

  try {
    // Wait for worker to boot, compile TS natively, and blit its first frame
    await waitForCondition(() => {
      app.settle()
      const screen = app.screen().join("\n")
      return screen.includes("Motion Stage") && screen.includes("Apply Spring")
    })

    const initial = app.screen().join("\n")
    assert.ok(initial.includes("Stiffness"))
    assert.ok(initial.includes("k260 d20 m1.0"))

    // Keyboard input forwards to focused Stiffness slider (Shift+Right = +50 -> 310)
    app.press("shift+right")
    await waitForCondition(() => {
      app.settle()
      const s = store.get("spring")
      return Boolean(s && s.kind === "app" && s.state.stiffness === 310)
    })
    assert.ok(app.screen().join("\n").includes("k310"))

    // Stream live state update from agent WITHOUT reloading worker (revision stays 1!)
    const beforeSurf = store.get("spring")
    assert.ok(beforeSurf && beforeSurf.kind === "app")
    const revBefore = beforeSurf.revision
    store.present({ id: "spring", kind: "app", state: { stiffness: 420, damping: 14 } })
    app.frame.redraw()
    app.settle()
    const afterSurf = store.get("spring")
    assert.ok(afterSurf && afterSurf.kind === "app")
    assert.equal(afterSurf.revision, revBefore)

    await waitForCondition(() => {
      app.settle()
      return app.screen().join("\n").includes("k420 d14")
    })

    // Add a scoped note ('n') — captures custom summary() from the running worker!
    app.press("n")
    assert.ok(app.screen().join("\n").includes("stiffness=420, damping=14"))
    app.type("love this bounce")
    app.press("enter")
    assert.equal(sent.length, 1)
    assert.ok(sent[0]!.includes("Summary: stiffness=420, damping=14"))
    assert.ok(sent[0]!.includes("Note: love this bounce"))

    // Adding the note opened the Notes strip and resized the app viewport — wait for resized frame, then click Apply Spring!
    await waitForCondition(() => {
      app.settle()
      return app.find("Apply Spring") !== null
    })
    const applyPos = app.find("Apply Spring")
    assert.ok(applyPos, "Expected Apply Spring button on screen")
    app.click(applyPos.x + 2, applyPos.y)
    await waitForCondition(() => {
      app.settle()
      return sent.length === 2
    })
    assert.ok(sent[1]!.includes("Submitted action: apply"))
    assert.ok(sent[1]!.includes("stiffness=420"))
    assert.ok(!sent[1]!.includes("love this bounce"))
  } finally {
    ui.dispose()
  }
})

test("Tier 2 app isolates syntax/runtime errors, hot-reloads cleanly, and supports blocking MCP bypane_app", async () => {
  const session = `bypane-test-app-${process.pid}`
  const store = new WorkspaceStore(session)
  const ui = createBypaneUi(store, "/tmp/test.sock")
  const app = createTestApp({ columns: 84, rows: 24, mouse: true, theme: bypaneTheme, view: ui.view, keys: ui.keys })
  const driver = createAgent(app, { allow: ui.allowAgentStep })

  const server = startIpcServer(
    session,
    createIpcHandler(
      store,
      () => driver,
      () => {
        app.frame.redraw()
        app.settle()
      },
    ),
  )

  try {
    // 1. Broken inline code renders an isolated App Error card without crashing bypane
    await handleMcpToolCall(
      session,
      "bypane_app",
      {
        id: "custom-1",
        title: "Broken View",
        code: `export default function () { throw new Error("boom from worker") }`,
      },
      false,
    )
    await waitForCondition(() => {
      app.settle()
      return app.screen().join("\n").includes("boom from worker")
    })
    assert.ok(app.screen().join("\n").includes("App Error"))

    // 2. Hot-reload same ID with valid interactive inline tui code + wait: true!
    const validCode = `
      import { drawBox, text } from "tui";
      export default function (ctx: any) {
        let count = Number(ctx.state.count ?? 0);
        return {
          hints: ["↑ inc", "Enter confirm"],
          view(frame: any) {
            const inner = drawBox(frame.cells, frame.rect, { title: "Counter App" });
            text(frame, inner.x + 1, inner.y + 1, "Count: " + count, frame.theme.primary, inner);
          },
          keys(key: any) {
            if (key.name === "up") {
              count++;
              ctx.setState({ count });
              return true;
            }
            if (key.name === "enter") {
              ctx.submit("confirm", { count });
              return true;
            }
            return false;
          },
        };
      }
    `

    const waitPromise = handleMcpToolCall(
      session,
      "bypane_app",
      {
        id: "custom-1",
        title: "Counter App",
        code: validCode,
        state: { count: 5 },
        wait: true,
        timeoutMs: 5000,
      },
      false,
    )

    await waitForCondition(() => {
      app.settle()
      return app.screen().join("\n").includes("Count: 5")
    })

    // Agent cannot bypass human gate while wait: true is pending!
    const blocked = driver.act({ steps: [{ ref: "", action: "press", args: ["enter"] }] })
    assert.equal(blocked.ok, false)

    // Real human increments twice (5 -> 7) and presses Enter -> MCP waiter resolves with { count: 7 }!
    app.press("up")
    app.press("up")
    await waitForCondition(() => {
      app.settle()
      return app.screen().join("\n").includes("Count: 7")
    })
    app.press("enter")

    const out = await waitPromise
    assert.equal(out.isError, false)
    const parsed = JSON.parse(out.text) as {
      submission: { status: string; action: string; state: { count: number } }
    }
    assert.equal(parsed.submission.status, "submitted")
    assert.equal(parsed.submission.action, "confirm")
    assert.equal(parsed.submission.state.count, 7)
  } finally {
    ui.dispose()
    server.close()
  }
})

function sgrDrag(x0: number, y0: number, x1: number, y1: number): string {
  return (
    `\x1b[<0;${x0 + 1};${y0 + 1}M` +
    `\x1b[<32;${x1 + 1};${y1 + 1}M` +
    `\x1b[<0;${x1 + 1};${y1 + 1}m`
  )
}

test("Markdown and File surfaces support mouse drag fragment highlight, quoted notes, clipboard copy, and Esc clear", () => {
  const store = new WorkspaceStore("test-selection")
  store.present({
    id: "doc",
    kind: "markdown",
    title: "README.md",
    content: "# bypane\n\nAnything beyond the chat, right beside it.\n\nSecond paragraph for scrolling.\n",
    origin: { mux: "rex", paneId: "block:test-origin" },
  })

  const sent: string[] = []
  const ui = createBypaneUi(store, "/tmp/test.sock", {
    onSendFeedback: (_s, summary) => {
      sent.push(summary)
      return { ok: true, via: "mock-rex" }
    },
  })
  const app = createTestApp({ columns: 80, rows: 22, mouse: true, theme: bypaneTheme, view: ui.view, keys: ui.keys })

  const hit = app.find("beyond the chat")
  assert.ok(hit, "Expected phrase on screen")

  // Drag-select "beyond the chat"
  app.input(sgrDrag(hit.x, hit.y, hit.x + "beyond the chat".length - 1, hit.y))

  const mdSurf = store.get("doc")
  assert.ok(mdSurf && mdSurf.kind === "markdown")
  assert.equal(mdSurf.selection?.text, "beyond the chat")
  // Highlighted cell uses inverse highlight from defaultTheme
  assert.equal(app.cell(hit.x, hit.y).inverse, true)

  // 'y' copies only the selected fragment
  app.press("y")
  assert.equal(app.copied().at(-1), "beyond the chat")

  // 'n' opens note dialog scoped to the quoted fragment, Enter sends Quote + Note and clears highlight!
  app.press("n")
  assert.ok(app.screen().join("\n").includes('Scope: "beyond the chat"'))
  app.type("tighten wording")
  app.press("enter")

  assert.equal(sent.length, 1)
  assert.ok(sent[0]!.includes('Quote: "beyond the chat"'))
  assert.ok(sent[0]!.includes("Note: tighten wording"))
  assert.equal(mdSurf.selection, undefined)

  // Drag again and verify Esc clears selection cleanly
  app.input(sgrDrag(hit.x, hit.y, hit.x + 5, hit.y))
  const mdSurf2 = store.get("doc")
  assert.ok(mdSurf2 && mdSurf2.kind === "markdown")
  assert.equal(mdSurf2.selection?.text, "beyond")
  app.press("escape")
  assert.equal(mdSurf2.selection, undefined)

  // Now verify File surface drag selection captures exact line range + quoted code!
  const codePath = join(tmpdir(), `bypane-sel-${process.pid}.ts`)
  writeFileSync(codePath, "const alpha = 1\nconst beta = alpha + 2\nexport default beta\n")
  try {
    store.present({
      id: "code",
      kind: "file",
      title: "sample.ts",
      path: codePath,
      origin: { mux: "rex", paneId: "block:test-origin" },
    })
    app.frame.redraw()
    app.settle()

    const codeHit = app.find("alpha + 2")
    assert.ok(codeHit, "Expected code snippet on screen")
    app.input(sgrDrag(codeHit.x, codeHit.y, codeHit.x + "alpha + 2".length - 1, codeHit.y))

    const fileSurf = store.get("code")
    assert.ok(fileSurf && fileSurf.kind === "file")
    assert.equal(fileSurf.selection?.text, "alpha + 2")
    assert.equal(fileSurf.selection?.startLine, 2)
    assert.equal(fileSurf.selection?.endLine, 2)

    app.press("n")
    app.type("make this configurable")
    app.press("enter")
    assert.equal(sent.length, 2)
    assert.ok(sent[1]!.includes(`${codePath}:2`))
    assert.ok(sent[1]!.includes('Quote: "alpha + 2"'))
    assert.ok(sent[1]!.includes("Note: make this configurable"))
  } finally {
    unlinkSync(codePath)
  }
})

test("bypane setup automatically registers and cleanly removes MCP across Claude, Codex, Antigravity, OpenCode, and Cursor", async () => {
  const fakeHome = mkdtempSync(join(tmpdir(), "bypane-mcp-home-"))
  try {
    // Seed existing configs for all 5 harnesses to verify non-destructive merging!
    mkdirSync(join(fakeHome, ".claude"), { recursive: true })
    writeFileSync(
      join(fakeHome, ".claude.json"),
      JSON.stringify({ mcpServers: { existing: { type: "stdio", command: "foo", args: [] } }, otherKey: 42 }),
    )
    mkdirSync(join(fakeHome, ".codex"), { recursive: true })
    writeFileSync(join(fakeHome, ".codex", "config.toml"), '[mcp_servers.other]\ncommand = "bar"\n')
    mkdirSync(join(fakeHome, ".gemini", "config"), { recursive: true })
    writeFileSync(join(fakeHome, ".gemini", "config", "mcp_config.json"), JSON.stringify({ mcpServers: { deja: { command: "deja", args: ["mcp"] } } }))
    mkdirSync(join(fakeHome, ".config", "opencode"), { recursive: true })
    writeFileSync(join(fakeHome, ".config", "opencode", "opencode.json"), JSON.stringify({ mcp: { keenable: { type: "remote", url: "https://example.com" } } }))
    mkdirSync(join(fakeHome, ".cursor"), { recursive: true })

    let out = ""
    await runSetupWizard({
      yes: true,
      overrideHome: fakeHome,
      writeOut: (s) => {
        out += s
      },
      installCli: () => ({ status: "installed", via: "mock" }),
    })

    // All 5 harnesses should now report registered while preserving pre-existing servers!
    const targets = discoverMcpTargets(fakeHome)
    assert.equal(targets.length, 5)
    for (const t of targets) {
      assert.equal(t.detected, true, `Expected ${t.id} detected`)
      assert.equal(t.installed, true, `Expected ${t.id} registered`)
    }
    assert.ok(out.includes("MCP installed (claude)"))
    assert.ok(out.includes("MCP installed (codex)"))
    assert.ok(out.includes("MCP installed (agy)"))
    assert.ok(out.includes("MCP installed (opencode)"))
    assert.ok(out.includes("MCP installed (cursor)"))

    // Verify existing keys were preserved intact
    const claudeJson = JSON.parse(readFileSync(join(fakeHome, ".claude.json"), "utf8")) as {
      otherKey: number
      mcpServers: Record<string, { command: string; args: string[] }>
    }
    assert.equal(claudeJson.otherKey, 42)
    assert.ok(claudeJson.mcpServers.existing)
    assert.equal(claudeJson.mcpServers.bypane?.command, "bypane")
    assert.deepEqual(claudeJson.mcpServers.bypane?.args, ["mcp"])

    const codexToml = readFileSync(join(fakeHome, ".codex", "config.toml"), "utf8")
    assert.ok(codexToml.includes("[mcp_servers.other]"))
    assert.ok(codexToml.includes("[mcp_servers.bypane]"))

    const opencodeJson = JSON.parse(readFileSync(join(fakeHome, ".config", "opencode", "opencode.json"), "utf8")) as {
      mcp: Record<string, { type: string; command?: string[] }>
    }
    assert.ok(opencodeJson.mcp.keenable)
    assert.equal(opencodeJson.mcp.bypane?.type, "local")
    assert.deepEqual(opencodeJson.mcp.bypane?.command, ["bypane", "mcp"])

    // Clean removal removes ONLY bypane and leaves other entries intact
    for (const t of targets) {
      const rm = removeMcpTarget(t, fakeHome)
      assert.equal(rm.status, "removed")
    }
    const afterTargets = discoverMcpTargets(fakeHome)
    for (const t of afterTargets) {
      assert.equal(t.installed, false, `Expected ${t.id} removed`)
    }
    assert.ok(readFileSync(join(fakeHome, ".codex", "config.toml"), "utf8").includes("[mcp_servers.other]"))
    assert.ok(JSON.parse(readFileSync(join(fakeHome, ".claude.json"), "utf8")).mcpServers.existing)
  } finally {
    rmSync(fakeHome, { recursive: true, force: true })
  }
})

test("Herdr native detection resolves tab-scoped session, caller origin, auto-dock, and header badge", () => {
  const prevEnv = {
    BYPANE_SESSION: process.env.BYPANE_SESSION,
    PHUX_TERMINAL_ID: process.env.PHUX_TERMINAL_ID,
    PHUX_SOCKET: process.env.PHUX_SOCKET,
    HERDR_ENV: process.env.HERDR_ENV,
    HERDR_WORKSPACE_ID: process.env.HERDR_WORKSPACE_ID,
    HERDR_TAB_ID: process.env.HERDR_TAB_ID,
    HERDR_PANE_ID: process.env.HERDR_PANE_ID,
  }
  try {
    delete process.env.BYPANE_SESSION
    delete process.env.PHUX_TERMINAL_ID
    delete process.env.PHUX_SOCKET
    process.env.HERDR_ENV = "1"
    process.env.HERDR_WORKSPACE_ID = "w2"
    process.env.HERDR_TAB_ID = "w2:t3"
    process.env.HERDR_PANE_ID = "w2:p5"

    const id = detectHerdrIdentity()
    assert.deepEqual(id, { workspaceId: "w2", tabId: "w2:t3", paneId: "w2:p5" })
    assert.equal(canAutoDock(), true)

    const session = resolveSessionKey()
    assert.equal(session, "herdr-w2_t3")

    const origin = detectCallerOrigin("agent")
    assert.equal(origin.mux, "herdr")
    assert.equal(origin.paneId, "w2:p5")
    assert.equal(origin.label, "agent")

    const store = new WorkspaceStore(session)
    store.present({ kind: "markdown", title: "Plan", content: "# Hello Herdr", origin })
    const ui = createBypaneUi(store, "/tmp/herdr-test.sock")
    const app = createTestApp({ view: ui.view, keys: ui.keys, columns: 80, rows: 20, theme: bypaneTheme })
    const header = app.screen()[0] ?? ""
    assert.ok(header.includes("agent · herdr"), `Expected 'agent · herdr' badge in header, got: ${header}`)
  } finally {
    for (const [k, v] of Object.entries(prevEnv)) {
      if (v === undefined) delete process.env[k]
      else process.env[k] = v
    }
  }
})

test("Ghostty native detection probes the caller surface, scopes session per tab, docks, pushes back, and focuses", () => {
  const prevEnv = {
    BYPANE_SESSION: process.env.BYPANE_SESSION,
    BYPANE_GHOSTTY: process.env.BYPANE_GHOSTTY,
    BYPANE_GHOSTTY_TTY: process.env.BYPANE_GHOSTTY_TTY,
    TERM_PROGRAM: process.env.TERM_PROGRAM,
    PHUX_TERMINAL_ID: process.env.PHUX_TERMINAL_ID,
    PHUX_SOCKET: process.env.PHUX_SOCKET,
    TMUX: process.env.TMUX,
    HERDR_ENV: process.env.HERDR_ENV,
    HERDR_PANE_ID: process.env.HERDR_PANE_ID,
    REX_BLOCK: process.env.REX_BLOCK,
    REX_SERVER: process.env.REX_SERVER,
  }
  const dir = mkdtempSync(join(tmpdir(), "bypane-ghostty-"))
  const ttyPath = join(dir, "tty")
  writeFileSync(ttyPath, "")
  const calls: { script: string; args: string[] }[] = []
  // Fake Ghostty: two tabs; the agent's surface (T-AGENT) reflects whatever OSC 2 title was last written to its tty.
  const titleOf = () => {
    const raw = readFileSync(ttyPath, "utf8")
    const m = [...raw.matchAll(/\x1b\]2;([^\x07]*)\x07/g)].pop()
    return m ? m[1] : "✳ Claude Code"
  }
  setGhosttyScriptRunner((script, args) => {
    calls.push({ script, args })
    if (script.includes("repeat with w in windows")) {
      return [
        `win-1\ttab-A\tT-OTHER\tzsh`,
        `win-1\ttab-B\tT-AGENT\t${titleOf()}`,
      ].join("\n")
    }
    if (script.includes("split origin")) return "T-NEW"
    if (script.includes("focused terminal")) return "win-1\ttab-A\tT-OTHER"
    return ""
  })
  try {
    for (const k of ["BYPANE_SESSION", "PHUX_TERMINAL_ID", "PHUX_SOCKET", "TMUX", "HERDR_ENV", "HERDR_PANE_ID", "REX_BLOCK", "REX_SERVER"]) delete process.env[k]
    process.env.BYPANE_GHOSTTY = "1"
    process.env.TERM_PROGRAM = "ghostty"
    process.env.BYPANE_GHOSTTY_TTY = ttyPath

    const id = detectGhosttyIdentity()
    assert.deepEqual(id, { windowId: "win-1", tabId: "tab-B", terminalId: "T-AGENT" })
    assert.equal(titleOf(), "✳ Claude Code", "probe title must be restored")
    assert.equal(canAutoDock(), true)
    assert.equal(resolveSessionKey(), "ghostty-tab-B")

    const origin = detectCallerOrigin("agent")
    assert.equal(origin.mux, "ghostty")
    assert.equal(origin.paneId, "T-AGENT")

    const docked = autoDockPane("ghostty-tab-B")
    assert.equal(docked.ok, true)
    assert.equal(docked.via, "ghostty")
    const split = calls.find((c) => c.script.includes("split origin"))
    assert.ok(split)
    assert.equal(split.args[0], "T-AGENT")
    assert.equal(split.args[1], "right")
    assert.match(split.args[2] ?? "", /^'[^']+' .*'--session' 'ghostty-tab-B'$/)
    assert.equal(split.args[4], "BYPANE_SESSION=ghostty-tab-B")

    const sent = sendToOriginPane(origin, "[bypane · Plan]\r\nNote: hi")
    assert.equal(sent.ok, true)
    const input = calls.find((c) => c.script.includes("input text"))
    assert.deepEqual(input?.args, ["T-AGENT", "[bypane · Plan]\nNote: hi\n\n"])

    assert.equal(focusOriginPane(origin).ok, true)
    assert.deepEqual(calls.find((c) => c.script.includes("to focus terminal"))?.args, ["T-AGENT"])

    const store = new WorkspaceStore("ghostty-tab-B")
    store.present({ kind: "markdown", title: "Plan", content: "# Hello Ghostty", origin })
    const ui = createBypaneUi(store, "/tmp/ghostty-test.sock")
    const app = createTestApp({ view: ui.view, keys: ui.keys, columns: 80, rows: 20, theme: bypaneTheme })
    assert.ok((app.screen()[0] ?? "").includes("agent · ghostty"))
  } finally {
    setGhosttyScriptRunner(null)
    rmSync(dir, { recursive: true, force: true })
    for (const [k, v] of Object.entries(prevEnv)) {
      if (v === undefined) delete process.env[k]
      else process.env[k] = v
    }
  }
})

test("Activity aggregator folds bursts, deduplicates edits, infers phases, branches subagents, and suppresses hook/agent duplicates", () => {
  const cwd = process.cwd()
  const base = createDemoActivityEvents(cwd)
  // Add a redundant agent-pushed edit matching a hook edit within 5s (should be deduplicated)
  // plus an agent-pushed semantic note (should be preserved!).
  const events = [
    ...base,
    {
      id: "dup-agent-edit",
      ts: base[4]!.ts + 500,
      source: "agent" as const,
      harness: "agent",
      kind: "edit" as const,
      title: "Edit src/multiplexer.ts",
      path: base[4]!.path,
      added: 34,
      removed: 8,
      cwd,
    },
  ]

  const agg = aggregateActivity(events)
  assert.equal(agg.stats.hooksActive, true)
  assert.deepEqual(agg.stats.harnesses, ["claude"])
  assert.equal(agg.stats.running, 0)
  assert.equal(agg.stats.filesEdited, 5)
  assert.equal(agg.stats.subagents, 1)
  assert.equal(agg.stats.testsFailed, 1)
  assert.equal(agg.stats.testsPassed, 1)

  // Verify auto-inferred phase progression: Explore -> Build -> Verify -> Fix -> Verify -> Ship
  const phases = agg.rows.filter((r) => r.rowType === "phase").map((r) => r.phase)
  assert.deepEqual(phases, ["Explore", "Build", "Verify", "Fix", "Verify", "Ship"])

  // Verify the 6 consecutive Edit calls folded into one 5-file group with multiplexer.ts coalesced (x2).
  const editGroup = agg.rows.find((r) => r.title === "Updated 5 files")
  assert.ok(editGroup)
  assert.equal(editGroup.collapsible, true)
  assert.equal(editGroup.children.length, 5)
  const muxChild = editGroup.children.find((c) => c.displayPath === "src/multiplexer.ts")
  assert.ok(muxChild)
  assert.equal(muxChild.count, 2)
  assert.equal(muxChild.added, 48)
  assert.equal(muxChild.removed, 12)
  // Non-lockfile chips are ordered ahead of lockfiles.
  assert.equal(editGroup.artifacts[0]?.label, "multiplexer.ts +48 -12")
  assert.equal(editGroup.artifacts[editGroup.artifacts.length - 1]?.label, "package-lock.json +2 -2")

  // Subagent opened lane 1, ran child work on lane 1, and merged cleanly.
  const subStart = agg.rows.find((r) => r.rowType === "branch_start")
  const subWork = agg.rows.find((r) => r.lane === 1 && r.rowType === "group")
  const subEnd = agg.rows.find((r) => r.rowType === "branch_end")
  assert.ok(subStart && subWork && subEnd)
  assert.equal(subStart.lane, 1)
  assert.equal(subEnd.lane, 1)

  // Files view puts edited non-lockfiles first by change magnitude, followed by read-only files.
  assert.equal(agg.files[0]?.displayPath, "src/multiplexer.ts")
  assert.equal(agg.files[0]?.edits, 3)
  assert.equal(agg.files[0]?.added, 54)
})

test("Activity TUI expands folded groups, opens files on Enter, switches Milestones/Files/All, filters, and quotes steps", () => {
  const cwd = process.cwd()
  const store = new WorkspaceStore("test-activity-ui")
  store.present({
    id: "activity",
    kind: "activity",
    title: "Activity",
    events: createDemoActivityEvents(cwd),
    origin: { mux: "rex", paneId: "block:act-origin", label: "claude", cwd },
    focus: true,
  })

  const sent: string[] = []
  const ui = createBypaneUi(store, "/tmp/test-act.sock", {
    onSendFeedback: (_s, summary) => {
      sent.push(summary)
      return { ok: true, via: "mock-rex" }
    },
  })
  const app = createTestApp({ columns: 86, rows: 28, mouse: true, theme: bypaneTheme, view: ui.view, keys: ui.keys })

  const initial = app.screen().join("\n")
  assert.ok(initial.includes("Milestones"))
  assert.ok(initial.includes("hooks · claude"))
  assert.ok(initial.includes("Updated 5 files +94 -21"))
  assert.ok(initial.includes("├─╮"))
  assert.ok(initial.includes("├─╯"))
  assert.ok(initial.includes("[1 of 20 failed]"))
  assert.ok(initial.includes("[20/20 passed]"))

  // Navigate up to "Updated 5 files", expand with Space, move to first child (src/multiplexer.ts), open with Enter.
  for (let i = 0; i < 7; i++) app.press("up")
  app.press("space")
  const expanded = app.screen().join("\n")
  assert.ok(expanded.includes("├─ src/multiplexer.ts"))
  assert.ok(expanded.includes("└─ package-lock.json"))

  app.press("down")
  app.press("enter")
  const activeAfterOpen = store.activeSurface()
  assert.ok(activeAfterOpen && activeAfterOpen.kind === "file")
  assert.equal(activeAfterOpen.title, "multiplexer.ts")

  // Switch back to Activity tab with '1', press 'v' -> Files view, press 'v' -> All view.
  app.press("1")
  app.press("v")
  const filesScreen = app.screen().join("\n")
  assert.ok(filesScreen.includes("M src/multiplexer.ts"))
  assert.ok(filesScreen.includes("+54 -14"))

  app.press("v")
  const allScreen = app.screen().join("\n")
  assert.ok(allScreen.includes("Read src/multiplexer.ts"))

  // Switch back to Milestones, filter with '/', then quote-comment highlighted step with Ctrl+E.
  app.press("v")
  app.press("/")
  app.type("failed")
  app.press("enter")
  const filtered = app.screen().join("\n")
  assert.ok(filtered.includes("1 of 20 failed"))
  assert.ok(!filtered.includes("Updated 5 files"))

  app.press("ctrl+e")
  app.type("Check this failure first")
  app.press("enter")
  assert.equal(sent.length, 1)
  assert.ok(sent[0]!.includes("Verify · Test suite [1 of 20 failed]"))
  assert.ok(sent[0]!.includes("Note: Check this failure first"))

  // Command/test row without stdout detail (like agy PostToolUse): Space expands command inline, Enter opens full detail tab!
  const cmdStore = new WorkspaceStore("test-activity-cmd")
  const longCmd = "cd /home/exedev/dev/bypane && npm run typecheck && npm run build && npm test"
  cmdStore.present({
    id: "activity",
    kind: "activity",
    title: "Activity",
    events: [
      { id: "r1", ts: 1000, source: "hook", harness: "agy", kind: "read", title: "Read a.ts", path: join(cwd, "src/cli.ts"), cwd },
      { id: "r2", ts: 1100, source: "hook", harness: "agy", kind: "read", title: "Read b.ts", path: join(cwd, "src/ui.ts"), cwd },
      { id: "r3", ts: 1200, source: "hook", harness: "agy", kind: "read", title: "Check git status", command: "git status --short", cwd },
      { id: "t1", ts: 2000, source: "hook", harness: "agy", kind: "test", status: "done", title: "Typecheck, rebuild dist, and run all 24 tests", command: longCmd, cwd },
    ],
    focus: true,
  })
  const cmdUi = createBypaneUi(cmdStore, "/tmp/test-cmd.sock")
  const cmdApp = createTestApp({ columns: 76, rows: 30, theme: bypaneTheme, view: cmdUi.view, keys: cmdUi.keys })
  const beforeCmd = cmdApp.screen().join("\n")
  assert.ok(beforeCmd.includes("Explored 2 files, 1 cmd"), "Mixed read burst must distinguish files vs commands")
  assert.ok(beforeCmd.includes("npm test"), "Bottom detail sheet must wrap long commands instead of truncating")

  // Space expands the command inline on the rail.
  cmdApp.press("space")
  const expandedCmd = cmdApp.screen().join("\n")
  assert.ok(expandedCmd.includes("✓ Typecheck, rebuild dist, and run all 24 tests"))
  assert.ok(expandedCmd.includes("$ cd /home/exedev/dev/bypane"))

  // Enter opens a full inspectable Markdown detail tab with the complete command.
  cmdApp.press("enter")
  const detailSurf = cmdStore.activeSurface()
  assert.ok(detailSurf && detailSurf.kind === "markdown" && detailSurf.id === "activity-detail")
  assert.ok(detailSurf.content.includes(longCmd))
  assert.ok(detailSurf.content.includes("# Typecheck, rebuild dist, and run all 24 tests"))
})

test("4-harness hooks install non-destructively across Claude, Codex, agy, OpenCode, remove cleanly, and parse all payloads", async () => {
  const fakeHome = mkdtempSync(join(tmpdir(), "bypane-hooks-test-"))
  try {
    mkdirSync(join(fakeHome, ".claude"), { recursive: true })
    mkdirSync(join(fakeHome, ".codex"), { recursive: true })
    mkdirSync(join(fakeHome, ".gemini", "config"), { recursive: true })
    mkdirSync(join(fakeHome, ".config", "opencode", "plugins"), { recursive: true })

    // Pre-existing third-party hooks that must remain untouched.
    writeFileSync(
      join(fakeHome, ".claude", "settings.json"),
      JSON.stringify({
        hooks: {
          PostToolUse: [{ matcher: "*", hooks: [{ type: "command", command: "/other/tool.sh" }] }],
        },
      }),
      "utf8",
    )
    writeFileSync(
      join(fakeHome, ".codex", "hooks.json"),
      JSON.stringify({
        hooks: {
          PostToolUse: [{ hooks: [{ type: "command", command: "/other/codex.sh" }] }],
        },
      }),
      "utf8",
    )
    writeFileSync(
      join(fakeHome, ".gemini", "config", "hooks.json"),
      JSON.stringify({
        rex: { SessionStart: [{ type: "command", command: "/other/rex.sh" }] },
      }),
      "utf8",
    )

    const out: string[] = []
    await runSetupWizard({
      yes: true,
      skipInstall: true,
      overrideHome: fakeHome,
      writeOut: (s) => out.push(s),
    })

    const targets = discoverHookTargets(fakeHome)
    assert.equal(targets.every((t) => t.detected && t.installed), true)

    // Verify existing hooks preserved AND agy deliberately omits PreToolUse.
    const claudeCfg = JSON.parse(readFileSync(join(fakeHome, ".claude", "settings.json"), "utf8")) as {
      hooks: Record<string, unknown[]>
    }
    assert.equal(claudeCfg.hooks.PostToolUse?.length, 2)
    assert.ok(JSON.stringify(claudeCfg.hooks.PostToolUse).includes("/other/tool.sh"))

    const codexCfg = JSON.parse(readFileSync(join(fakeHome, ".codex", "hooks.json"), "utf8")) as {
      hooks: Record<string, unknown[]>
    }
    assert.equal(codexCfg.hooks.PostToolUse?.length, 2)
    assert.ok(JSON.stringify(codexCfg.hooks.PostToolUse).includes("/other/codex.sh"))

    const agyCfg = JSON.parse(readFileSync(join(fakeHome, ".gemini", "config", "hooks.json"), "utf8")) as Record<
      string,
      Record<string, unknown>
    >
    assert.ok(agyCfg.rex?.SessionStart, "Pre-existing agy hooks must be preserved")
    assert.ok(agyCfg.bypane?.PostToolUse)
    assert.equal(agyCfg.bypane?.PreToolUse, undefined, "agy hook must never override PreToolUse permission decisions")

    const ocPlugin = readFileSync(join(fakeHome, ".config", "opencode", "plugins", "bypane-activity.js"), "utf8")
    assert.ok(ocPlugin.includes("tool.execute.after"))

    // Verify clean removal leaves third-party hooks intact.
    for (const t of targets) {
      assert.equal(removeHookTarget(t).status, "removed")
    }
    assert.equal(discoverHookTargets(fakeHome).every((t) => !t.installed), true)
    const claudeAfter = JSON.parse(readFileSync(join(fakeHome, ".claude", "settings.json"), "utf8")) as {
      hooks: Record<string, unknown[]>
    }
    assert.equal(claudeAfter.hooks.PostToolUse?.length, 1)
    assert.ok(JSON.stringify(claudeAfter.hooks.PostToolUse).includes("/other/tool.sh"))

    // Verify payload parsing across all 4 harnesses.
    const claudeEdit = parseHarnessHookPayload("claude", {
      hook_event_name: "PostToolUse",
      tool_name: "Edit",
      tool_use_id: "tu_1",
      cwd: "/repo",
      tool_input: { file_path: "src/a.ts", old_string: "a\nb", new_string: "a\nc\nd" },
    })
    assert.equal(claudeEdit.events.length, 1)
    assert.equal(claudeEdit.events[0]?.kind, "edit")
    assert.equal(claudeEdit.events[0]?.added, 2)
    assert.equal(claudeEdit.events[0]?.removed, 1)

    // Self-calls to bypane MCP/CLI are filtered out.
    const selfCall = parseHarnessHookPayload("claude", {
      hook_event_name: "PostToolUse",
      tool_name: "mcp__bypane__bypane_state",
      tool_input: {},
    })
    assert.equal(selfCall.events.length, 0)

    // Codex apply_patch parses multiple files + diff counts.
    const codexPatch = parseHarnessHookPayload("codex", {
      hook_event_name: "PostToolUse",
      tool_name: "apply_patch",
      cwd: "/repo",
      tool_input: {
        patch: [
          "*** Begin Patch",
          "*** Update File: src/x.ts",
          "@@",
          "-old",
          "+new1",
          "+new2",
          "*** Add File: src/y.ts",
          "+export const y = 1",
          "*** End Patch",
        ].join("\n"),
      },
    })
    assert.equal(codexPatch.events.length, 2)
    assert.equal(codexPatch.events[0]?.added, 2)
    assert.equal(codexPatch.events[0]?.removed, 1)
    assert.equal(codexPatch.events[1]?.added, 1)

    // Antigravity (agy) camelCase contract.
    const agyEdit = parseHarnessHookPayload("agy", {
      hookEventName: "PostToolUse",
      cwd: "/repo",
      toolCall: {
        id: "call_1",
        name: "edit_file",
        args: { Path: "/repo/src/z.ts", Edits: [{ Target: "x", Replacement: "x\ny" }] },
      },
    })
    assert.equal(agyEdit.events.length, 1)
    assert.equal(agyEdit.events[0]?.kind, "edit")
    assert.equal(agyEdit.events[0]?.added, 1)

    const agySelf = parseHarnessHookPayload("agy", {
      hookEventName: "PostToolUse",
      toolCall: { id: "call_2", name: "call_mcp_tool", args: { ServerName: "bypane", ToolName: "bypane_present" } },
    })
    assert.equal(agySelf.events.length, 0)

    // OpenCode plugin payload including child subagent session.
    const ocTool = parseHarnessHookPayload("opencode", {
      event: "tool.execute.after",
      tool: "bash",
      callID: "oc_1",
      sessionID: "child-1",
      parentID: "root-1",
      args: { command: "npm test" },
      output: "ℹ tests 12\nℹ pass 12\nℹ fail 0",
      exitCode: 0,
      cwd: "/repo",
    })
    assert.equal(ocTool.events.length, 1)
    assert.equal(ocTool.events[0]?.kind, "test")
    assert.equal(ocTool.events[0]?.branchId, "child-1")
    const ocAgg = aggregateActivity(ocTool.events)
    assert.equal(ocAgg.rows.find((r) => r.kind === "test")?.artifacts[0]?.label, "12/12 passed")
  } finally {
    rmSync(fakeHome, { recursive: true, force: true })
  }
})

test("Hook ingestion buffers silently without auto-docking, hydrates cleanly, and auto-negotiates MCP activityMode", async () => {
  const session = `bypane-act-e2e-${process.pid}-${Date.now()}`
  const spoolPath = activitySpoolPathFor(session)
  try {
    // 1. Hook event arrives BEFORE bypane is open: buffers silently, never auto-docks.
    const hookRes = await ingestHookPayload(
      "claude",
      JSON.stringify({
        hook_event_name: "PostToolUse",
        tool_name: "Edit",
        tool_use_id: "tu_buf_1",
        cwd: process.cwd(),
        tool_input: { file_path: "src/cli.ts", old_string: "a", new_string: "a\nb" },
      }),
      session,
    )
    assert.equal(hookRes.count, 1)
    assert.equal(hookRes.deliveredLive, false)
    assert.equal(readActivitySpool(session).length, 1)

    // 2. Agent calls bypane_activity without open:true -> spools silently & self-negotiates hooksActive=true!
    const mcpBuffered = await handleMcpToolCall(
      session,
      "bypane_activity",
      { kind: "note", title: "Refactoring CLI flags" },
      false,
    )
    assert.equal(mcpBuffered.isError, false)
    const bufData = JSON.parse(mcpBuffered.text) as Record<string, unknown>
    assert.equal(bufData.deliveredLive, false)
    assert.equal(bufData.hooksActive, true)
    assert.equal(bufData.activityMode, "hooks")
    assert.ok(typeof bufData.hint === "string" && bufData.hint.includes("hooks"))

    // 3. Companion pane opens later -> hydrates spool and receives live hook + MCP events without duplicates!
    const store = new WorkspaceStore(session)
    store.ingestActivity(readActivitySpool(session), { focus: true })
    assert.equal(store.surfaces.length, 1)

    const server = startIpcServer(session, createIpcHandler(store, () => null, () => {}))
    try {
      const liveHook = await ingestHookPayload(
        "claude",
        JSON.stringify({
          hook_event_name: "PostToolUse",
          tool_name: "Bash",
          tool_use_id: "tu_live_1",
          cwd: process.cwd(),
          tool_input: { command: "npm test" },
          tool_response: { stdout: "# tests 20\n# pass 20\n# fail 0", exit_code: 0 },
        }),
        session,
      )
      assert.equal(liveHook.deliveredLive, true)

      const stateRes = await handleMcpToolCall(session, "bypane_state", {}, false)
      assert.equal(stateRes.isError, false)
      const stateData = JSON.parse(stateRes.text) as Record<string, unknown>
      assert.equal(stateData.hooksActive, true)
      assert.equal(stateData.activityMode, "hooks")

      const act = store.get("activity")
      assert.ok(act && act.kind === "activity")
      assert.equal(act.events.length, 3)
    } finally {
      server.close()
    }
  } finally {
    try {
      unlinkSync(spoolPath)
    } catch {
      // Ignore if already removed.
    }
    clearActivityAutoOpen(session)
  }
})

test("Hook auto-open triggers once on first substantive event, stays closed after dismiss, and obeys auto-open off", async () => {
  const fakeHome = mkdtempSync(join(tmpdir(), "bypane-autoopen-test-"))
  const session = `bypane-autoopen-${process.pid}-${Date.now()}`
  const prevEnv = process.env.BYPANE_ACTIVITY_AUTODOCK
  delete process.env.BYPANE_ACTIVITY_AUTODOCK
  const dockCalls: string[] = []
  const mockDock = (s: string) => {
    dockCalls.push(s)
    return { ok: true, via: "mock-rex" }
  }
  try {
    // 1. Read-only lookup never pops open a pane.
    const r1 = await ingestHookPayload(
      "claude",
      JSON.stringify({
        hook_event_name: "PostToolUse",
        tool_name: "Read",
        cwd: process.cwd(),
        tool_input: { file_path: "src/cli.ts" },
      }),
      session,
      { overrideHome: fakeHome, onAutoDock: mockDock },
    )
    assert.equal(r1.autoOpened, false)
    assert.equal(dockCalls.length, 0)

    // 2. First substantive Edit auto-opens once.
    const r2 = await ingestHookPayload(
      "claude",
      JSON.stringify({
        hook_event_name: "PostToolUse",
        tool_name: "Edit",
        cwd: process.cwd(),
        tool_input: { file_path: "src/cli.ts", old_string: "a", new_string: "a\nb" },
      }),
      session,
      { overrideHome: fakeHome, onAutoDock: mockDock },
    )
    assert.equal(r2.autoOpened, true)
    assert.deepEqual(dockCalls, [session])
    assert.equal(existsSync(activityAutoOpenedPathFor(session)), true)

    // 3. Subsequent substantive event after dismiss (still no socket) never re-opens in the same session.
    const r3 = await ingestHookPayload(
      "claude",
      JSON.stringify({
        hook_event_name: "PostToolUse",
        tool_name: "Bash",
        cwd: process.cwd(),
        tool_input: { command: "npm test" },
      }),
      session,
      { overrideHome: fakeHome, onAutoDock: mockDock },
    )
    assert.equal(r3.autoOpened, false)
    assert.equal(dockCalls.length, 1)

    // 4. Disabling via `bypane hooks auto-open off` persists activityAutoDock: false and prevents future auto-opens.
    clearActivityAutoOpen(session)
    assert.equal(runHooksSubcommand("auto-open", {}, fakeHome, ["off"]), 0)
    assert.equal(loadConfig(fakeHome).activityAutoDock, false)

    const r4 = await ingestHookPayload(
      "claude",
      JSON.stringify({
        hook_event_name: "PostToolUse",
        tool_name: "Edit",
        cwd: process.cwd(),
        tool_input: { file_path: "src/ui.ts", old_string: "x", new_string: "y" },
      }),
      session,
      { overrideHome: fakeHome, onAutoDock: mockDock },
    )
    assert.equal(r4.autoOpened, false)
    assert.equal(dockCalls.length, 1)

    // Re-enabling works cleanly too.
    assert.equal(runHooksSubcommand("auto-open", {}, fakeHome, ["on"]), 0)
    assert.equal(loadConfig(fakeHome).activityAutoDock, true)
  } finally {
    if (prevEnv === undefined) delete process.env.BYPANE_ACTIVITY_AUTODOCK
    else process.env.BYPANE_ACTIVITY_AUTODOCK = prevEnv
    rmSync(fakeHome, { recursive: true, force: true })
    clearActivityAutoOpen(session)
    try {
      unlinkSync(activitySpoolPathFor(session))
    } catch {
      // Ignore.
    }
  }
})

test("socketPathFor caps Unix socket paths at MAX_SOCKET_PATH_BYTES", async () => {
  const root = mkdtempSync(join(tmpdir(), "bypane-sock-test-"))
  try {
    // 1. Short session keeps its readable filename when the full path fits.
    const shortDir = join(root, "s")
    mkdirSync(shortDir, { recursive: true })
    const shortPath = socketPathFor("work", shortDir)
    assert.ok(shortPath.endsWith("/work.sock"))
    assert.ok(Buffer.byteLength(shortPath, "utf8") <= MAX_SOCKET_PATH_BYTES)

    // 2. Long Rex-style UUID session in a ~49-byte macOS-like tmpdir hashes to <12hex>.sock.
    const macLikeBase = join(root, "a".repeat(Math.max(1, 49 - root.length - 1)))
    mkdirSync(macLikeBase, { recursive: true })
    const rexSession = "rex-window_01a2522f-e799-75d4-90e7-5fe2a2c3c77d"
    const rexPath = socketPathFor(rexSession, macLikeBase)
    assert.ok(Buffer.byteLength(rexPath, "utf8") <= MAX_SOCKET_PATH_BYTES)
    assert.match(rexPath, /\/[0-9a-f]{12}\.sock$/)
    assert.equal(rexPath, socketPathFor(rexSession, macLikeBase))

    // Two distinct sessions sharing the same first 72 characters produce distinct hashed paths.
    const longA = `${"x".repeat(72)}-a`
    const longB = `${"x".repeat(72)}-b`
    assert.notEqual(socketPathFor(longA, macLikeBase), socketPathFor(longB, macLikeBase))

    // 3. Extremely long baseDir (> 85 bytes) falls back to /tmp/bypane-<uid>/<12hex>.sock.
    const deepBase = join(root, "d".repeat(30), "e".repeat(30), "f".repeat(30))
    mkdirSync(deepBase, { recursive: true })
    const fallbackPath = socketPathFor(rexSession, deepBase)
    assert.ok(Buffer.byteLength(fallbackPath, "utf8") <= MAX_SOCKET_PATH_BYTES)
    assert.ok(fallbackPath.startsWith("/tmp/bypane-"))
    assert.match(fallbackPath, /\/[0-9a-f]{12}\.sock$/)

    // 4. Real IPC server + client round-trip works with a Rex-length UUID session key.
    const liveSession = `rex-window_01a2522f-e799-75d4-90e7-${String(process.pid).padStart(12, "0")}`
    const server = startIpcServer(liveSession, (req) => ({ id: req.id, ok: true, data: { pong: true } }))
    try {
      assert.ok(Buffer.byteLength(server.path, "utf8") <= MAX_SOCKET_PATH_BYTES)
      const res = await sendIpc(liveSession, { id: "ping-1", op: "ping" }, { autoDock: false, timeoutMs: 2000 })
      assert.equal(res.ok, true)
    } finally {
      server.close()
    }
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test("Concurrent blocking ask/ui waits tie each submission to its own requestId and allow live non-blocking state updates", async () => {
  const session = `bypane-test-reqid-${process.pid}`
  const store = new WorkspaceStore(session)
  const ui = createBypaneUi(store, "/tmp/test.sock")
  const app = createTestApp({ columns: 80, rows: 24, theme: bypaneTheme, view: ui.view, keys: ui.keys })
  const driver = createAgent(app, { allow: ui.allowAgentStep })
  const server = startIpcServer(
    session,
    createIpcHandler(
      store,
      () => driver,
      () => {
        app.frame.redraw()
        app.settle()
      },
    ),
  )

  try {
    // 1. Two concurrent ask_wait calls sharing the same tab ID:
    // the second replaces the tab and immediately supersedes the first caller instead of resolving both.
    const firstAsk = sendIpc(
      session,
      {
        id: "ask-req-1",
        op: "ask_wait",
        payload: {
          id: "pick",
          kind: "ask",
          title: "Fruit",
          mode: "select",
          prompt: "Choose fruit",
          options: ["apple", "pear"],
        },
        timeoutMs: 3000,
      },
      { autoDock: false },
    )
    await waitForCondition(() => store.get("pick")?.kind === "ask" && store.hasAskWaiter("pick"))

    const secondAsk = sendIpc(
      session,
      {
        id: "ask-req-2",
        op: "ask_wait",
        payload: {
          id: "pick",
          kind: "ask",
          title: "Color",
          mode: "select",
          prompt: "Choose color",
          options: ["blue", "red"],
        },
        timeoutMs: 3000,
      },
      { autoDock: false },
    )

    const res1 = await firstAsk
    assert.equal(res1.ok, true)
    const d1 = res1.data as { requestId: string; answer: { status: string; reason?: string; requestId?: string } }
    assert.equal(d1.requestId, "ask-req-1")
    assert.equal(d1.answer.status, "cancelled")
    assert.equal(d1.answer.reason, "superseded")
    assert.equal(d1.answer.requestId, "ask-req-1")

    await waitForCondition(() => {
      const s = store.get("pick")
      return Boolean(s && s.kind === "ask" && s.activeRequestId === "ask-req-2")
    })
    // Press Enter once -> only caller #2 gets "blue".
    app.press("enter")
    const res2 = await secondAsk
    assert.equal(res2.ok, true)
    const d2 = res2.data as {
      requestId: string
      answer: { status: string; value?: string; delivered?: boolean; requestId?: string }
    }
    assert.equal(d2.requestId, "ask-req-2")
    assert.equal(d2.answer.status, "submitted")
    assert.equal(d2.answer.value, "blue")
    assert.equal(d2.answer.delivered, true)
    assert.equal(d2.answer.requestId, "ask-req-2")

    // 2. Non-blocking state update to a running ui_wait keeps the active waiter alive.
    const uiWait = sendIpc(
      session,
      {
        id: "ui-req-1",
        op: "ui_wait",
        payload: {
          id: "tuner",
          kind: "ui",
          title: "Tuner",
          state: { workers: 2 },
          spec: {
            root: "col",
            elements: {
              col: { type: "Stack", props: { direction: "vertical" }, children: ["lbl", "btn"] },
              lbl: { type: "Text", props: { content: { $template: "Workers: ${/workers}" } }, children: [] },
              btn: {
                type: "Button",
                props: { label: "Apply" },
                on: { press: { action: "submit", params: { action: "apply" } } },
                children: [],
              },
            },
          },
          wait: true,
        },
        timeoutMs: 3000,
      },
      { autoDock: false },
    )
    await waitForCondition(() => store.hasUiWaiter("tuner"))

    // Non-blocking refresh while waiting must NOT cancel ui-req-1.
    const patchRes = await sendIpc(
      session,
      {
        id: "ui-patch-1",
        op: "present",
        payload: {
          id: "tuner",
          kind: "ui",
          title: "Tuner",
          state: { workers: 2, note: "updated" },
          spec: {
            root: "col",
            elements: {
              col: { type: "Stack", props: { direction: "vertical" }, children: ["lbl", "btn"] },
              lbl: { type: "Text", props: { content: { $template: "Workers: ${/workers}" } }, children: [] },
              btn: {
                type: "Button",
                props: { label: "Apply" },
                on: { press: { action: "submit", params: { action: "apply" } } },
                children: [],
              },
            },
          },
        },
      },
      { autoDock: false },
    )
    assert.equal(patchRes.ok, true)
    assert.equal(store.hasUiWaiter("tuner"), true)

    store.submitUi("tuner", "apply")
    const uiRes = await uiWait
    const uiData = uiRes.data as { submission: { status: string; action?: string; requestId?: string; delivered?: boolean } }
    assert.equal(uiData.submission.status, "submitted")
    assert.equal(uiData.submission.action, "apply")
    assert.equal(uiData.submission.requestId, "ui-req-1")
    assert.equal(uiData.submission.delivered, true)
  } finally {
    server.close()
  }
})

test("Blocking ui_wait honors deadlines beyond 5s, handles short timeouts, cleans up disconnected callers, and distinguishes saved locally from delivered", async () => {
  const session = `bypane-test-timeouts-${process.pid}`
  const store = new WorkspaceStore(session)
  const sentToChat: string[] = []
  const ui = createBypaneUi(store, "/tmp/test.sock", {
    onSendFeedback: (_s, summary) => {
      sentToChat.push(summary)
      return { ok: true, via: "test" }
    },
  })
  const app = createTestApp({ columns: 90, rows: 24, theme: bypaneTheme, view: ui.view, keys: ui.keys })
  const driver = createAgent(app, { allow: ui.allowAgentStep })
  const server = startIpcServer(
    session,
    createIpcHandler(
      store,
      () => driver,
      () => {
        app.frame.redraw()
        app.settle()
      },
    ),
  )

  try {
    // 1. Short explicit timeout on ui_wait -> caller gets timeout, TUI flags CALLER TIMED OUT,
    // and subsequent human submit saves locally (delivered: false) without falsely pushing to chat.
    const shortWait = await handleMcpToolCall(
      session,
      "bypane_ui",
      {
        id: "form-short",
        title: "Form",
        wait: true,
        timeoutMs: 120,
        state: { count: 1 },
        spec: {
          root: "col",
          elements: {
            col: { type: "Stack", props: { direction: "vertical" }, children: ["saveBtn"] },
            saveBtn: {
              type: "Button",
              props: { label: "Save" },
              on: { press: { action: "submit", params: { action: "save" } } },
              children: [],
            },
          },
        },
      },
      false,
    )
    assert.equal(shortWait.isError, false)
    const shortParsed = JSON.parse(shortWait.text) as { submission: { status: string } }
    assert.equal(shortParsed.submission.status, "timeout")
    assert.equal(store.hasUiWaiter("form-short"), false)
    app.frame.redraw()
    app.settle()
    assert.ok(app.screen().join("\n").includes("CALLER TIMED OUT"))

    // Human submits after caller timed out -> saved locally, NOT delivered, NOT auto-sent to chat.
    app.press("enter")
    const formSurf = store.get("form-short")
    assert.ok(formSurf && formSurf.kind === "ui")
    assert.equal(formSurf.submission.status, "submitted")
    assert.equal(formSurf.submission.delivered, false)
    assert.equal(sentToChat.length, 0)
    assert.ok(app.screen().join("\n").includes("SAVED LOCALLY"))

    // 2. Disconnected raw socket mid-ask_wait -> server aborts waiter and marks CALLER DISCONNECTED.
    const sock = createConnection(server.path)
    await new Promise<void>((resolveConnect) => sock.once("connect", resolveConnect))
    sock.write(
      `${JSON.stringify({
        id: "raw-ask-1",
        op: "ask_wait",
        payload: {
          id: "gone-ask",
          kind: "ask",
          title: "Confirm",
          mode: "select",
          prompt: "Still listening?",
          options: ["yes", "no"],
        },
        timeoutMs: 10_000,
      })}\n`,
    )
    await waitForCondition(() => store.hasAskWaiter("gone-ask"))
    sock.destroy()
    await waitForCondition(() => !store.hasAskWaiter("gone-ask"))
    const goneSurf = store.get("gone-ask")
    assert.ok(goneSurf && goneSurf.kind === "ask")
    assert.equal(goneSurf.callerLost, true)
    assert.equal(goneSurf.callerLostReason, "disconnected")
    app.frame.redraw()
    app.settle()
    assert.ok(app.screen().join("\n").includes("CALLER DISCONNECTED"))

    app.press("enter")
    assert.equal(goneSurf.answer.status, "submitted")
    assert.equal(goneSurf.answer.delivered, false)
    assert.ok(app.screen().join("\n").includes("SAVED LOCALLY"))

    // 3. Escape cancels an active blocking ask cleanly.
    const escAsk = handleMcpToolCall(
      session,
      "bypane_ask",
      {
        id: "esc-ask",
        title: "Esc Test",
        mode: "confirm",
        prompt: "Cancel me?",
        wait: true,
        timeoutMs: 5000,
      },
      false,
    )
    await waitForCondition(() => store.hasAskWaiter("esc-ask"))
    app.press("escape")
    const escOut = await escAsk
    assert.equal(escOut.isError, false)
    const escParsed = JSON.parse(escOut.text) as { answer: { status: string; reason?: string } }
    assert.equal(escParsed.answer.status, "cancelled")
    assert.equal(escParsed.answer.reason, "user")

    // 4. Blocking ui_wait with timeoutMs: 12000 survives past the old 5000ms socket limit (~5.2s answer).
    const longUi = handleMcpToolCall(
      session,
      "bypane_ui",
      {
        id: "long-form",
        title: "Long Form",
        wait: true,
        timeoutMs: 12_000,
        state: { jobs: 4 },
        spec: {
          root: "col",
          elements: {
            col: { type: "Stack", props: { direction: "vertical" }, children: ["confirmBtn"] },
            confirmBtn: {
              type: "Button",
              props: { label: "Confirm" },
              on: { press: { action: "submit", params: { action: "confirm" } } },
              children: [],
            },
          },
        },
      },
      false,
    )
    await waitForCondition(() => store.hasUiWaiter("long-form"))
    await new Promise((r) => setTimeout(r, 5200))
    assert.equal(store.hasUiWaiter("long-form"), true, "waiter must remain alive beyond 5s")
    store.submitUi("long-form", "confirm")
    const longOut = await longUi
    assert.equal(longOut.isError, false, `Expected success after 5.2s, got: ${longOut.text}`)
    const longParsed = JSON.parse(longOut.text) as {
      submission: { status: string; action?: string; delivered?: boolean }
    }
    assert.equal(longParsed.submission.status, "submitted")
    assert.equal(longParsed.submission.action, "confirm")
    assert.equal(longParsed.submission.delivered, true)
  } finally {
    server.close()
  }
})

test("Activity opens same-named files into distinct tabs with disambiguated titles and isolated notes", () => {
  const dir = mkdtempSync(join(tmpdir(), "bypane-files-"))
  try {
    mkdirSync(join(dir, "core"), { recursive: true })
    mkdirSync(join(dir, "tools"), { recursive: true })
    const coreFile = join(dir, "core", "index.ts")
    const toolsFile = join(dir, "tools", "index.ts")
    writeFileSync(coreFile, "export const core = 1\n")
    writeFileSync(toolsFile, "export const tools = 2\n")

    const store = new WorkspaceStore("test-file-notes")
    const act = store.ingestActivity([], { surfaceId: "activity", title: "Activity" })

    assert.equal(
      openActivityEntry(store, act, {
        id: "f1",
        entryType: "file",
        selectable: true,
        lane: 0,
        activeLanes: [],
        file: {
          path: coreFile,
          displayPath: "core/index.ts",
          action: "edited",
          edits: 1,
          reads: 0,
          added: 1,
          removed: 0,
          lastTs: Date.now(),
        },
      }),
      true,
    )
    const coreTab = store.activeSurface()
    assert.ok(coreTab && coreTab.kind === "file")
    assert.equal(coreTab.title, "index.ts")
    store.addNote(coreTab.id, "Check core")

    assert.equal(
      openActivityEntry(store, act, {
        id: "f2",
        entryType: "file",
        selectable: true,
        lane: 0,
        activeLanes: [],
        file: {
          path: toolsFile,
          displayPath: "tools/index.ts",
          action: "edited",
          edits: 1,
          reads: 0,
          added: 1,
          removed: 0,
          lastTs: Date.now(),
        },
      }),
      true,
    )
    const toolsTab = store.activeSurface()
    assert.ok(toolsTab && toolsTab.kind === "file")
    assert.notEqual(toolsTab.id, coreTab.id)
    assert.equal(coreTab.title, "core/index.ts")
    assert.equal(toolsTab.title, "tools/index.ts")
    assert.equal(toolsTab.notes.length, 0, "second file must not inherit first file's note")
    assert.equal(coreTab.notes.length, 1)
    assert.equal(coreTab.notes[0]!.text, "Check core")

    // Reopening core/index.ts finds the existing tab and retains its note.
    assert.equal(
      openActivityEntry(store, act, {
        id: "f1-again",
        entryType: "file",
        selectable: true,
        lane: 0,
        activeLanes: [],
        file: {
          path: coreFile,
          displayPath: "core/index.ts",
          action: "edited",
          edits: 1,
          reads: 0,
          added: 1,
          removed: 0,
          lastTs: Date.now(),
        },
      }),
      true,
    )
    assert.equal(store.activeId, coreTab.id)
    assert.equal(store.get(coreTab.id)?.notes.length, 1)

    // Reusing an explicit tab ID for a different file clears notes instead of leaking them.
    const explicit = store.present({ id: "review", kind: "file", path: coreFile })
    store.addNote(explicit.id, "Review core only")
    const refreshedSame = store.present({ id: "review", kind: "file", path: coreFile })
    assert.equal(refreshedSame.notes.length, 1)
    const replacedDiff = store.present({ id: "review", kind: "file", path: toolsFile })
    assert.equal(replacedDiff.notes.length, 0)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("Markdown refresh preserves unambiguous human checklist edits, ignores duplicate labels, and supports resetChecklist", () => {
  const store = new WorkspaceStore("test-checklist-refresh")
  store.present({
    id: "plan",
    kind: "markdown",
    title: "Plan",
    content: "# Plan\n- [ ] Write migration\n- [ ] Update docs\n",
  })

  // Human checks task 0 ("Write migration").
  assert.equal(store.updateChecklist("plan", ["0"]), true)
  let md = store.get("plan")
  assert.ok(md && md.kind === "markdown")
  assert.equal(md.checklist.filter((c) => c.checked).length, 1)

  // Agent reposts the same ID with tasks reordered, a third task added, and an agent-checked task.
  store.present({
    id: "plan",
    kind: "markdown",
    title: "Plan",
    content: "# Plan\n- [ ] Update docs\n- [ ] Write migration\n- [x] Run smoke tests\n",
  })
  md = store.get("plan")
  assert.ok(md && md.kind === "markdown")
  assert.equal(md.checklist.find((c) => c.text === "Write migration")?.checked, true)
  assert.equal(md.checklist.find((c) => c.text === "Update docs")?.checked, false)
  assert.equal(md.checklist.find((c) => c.text === "Run smoke tests")?.checked, true)
  assert.ok(md.content.includes("- [x] Write migration"))

  // Duplicate labels in incoming refresh must never be guessed.
  store.present({
    id: "plan",
    kind: "markdown",
    title: "Plan",
    content: "# Plan\n- [ ] Write migration\n- [ ] Write migration\n",
  })
  md = store.get("plan")
  assert.ok(md && md.kind === "markdown")
  assert.equal(md.checklist.filter((c) => c.checked).length, 0)

  // Explicit resetChecklist wipes preserved human overrides.
  store.present({
    id: "plan",
    kind: "markdown",
    title: "Plan",
    content: "# Plan\n- [ ] Write migration\n- [ ] Update docs\n",
    resetChecklist: true,
  })
  md = store.get("plan")
  assert.ok(md && md.kind === "markdown")
  assert.equal(md.checklist.filter((c) => c.checked).length, 0)
})

test("CLI log streaming flushes first line before EOF, flushes final partial line, and caps retained log history", async () => {
  const session = `bypane-test-streamlog-${process.pid}`
  const store = new WorkspaceStore(session)
  const server = startIpcServer(
    session,
    createIpcHandler(store, () => null, () => {}),
  )

  try {
    const stream = new PassThrough()
    const streamPromise = streamReadableToLog(stream, {
      session,
      reqId: "log-stream-1",
      id: "live-log",
      title: "Build",
      append: false,
      autoDock: false,
      batchMs: 25,
    })

    // First complete line appears BEFORE stdin closes.
    stream.write("step 1 started\n")
    await waitForCondition(() => {
      const s = store.get("live-log")
      return Boolean(s && s.kind === "log" && s.lines.includes("step 1 started"))
    })

    // Subsequent line + partial trailing line (no newline) flushed cleanly on end.
    stream.write("step 2 running\nstep 3 final")
    stream.end()
    const summary = await streamPromise
    assert.equal(summary.id, "live-log")
    assert.equal(summary.streamedLines, 3)

    const surf = store.get("live-log")
    assert.ok(surf && surf.kind === "log")
    assert.deepEqual(surf.lines, ["step 1 started", "step 2 running", "step 3 final"])

    // History cap bounds memory on large streams.
    const bulk = Array.from({ length: MAX_LOG_LINES + 250 }, (_, i) => `line-${i}`)
    store.appendLog("live-log", bulk)
    assert.equal(surf.lines.length, MAX_LOG_LINES)
    assert.equal(surf.lines[surf.lines.length - 1], `line-${MAX_LOG_LINES + 249}`)
  } finally {
    server.close()
  }
})

test("MCP present returns compact receipt (<1 KB for README) while bypane_state preserves full content, and diagnostics detect stale origin & session overrides", async () => {
  const session = `bypane-test-compact-${process.pid}`
  const store = new WorkspaceStore(session)
  const server = startIpcServer(
    session,
    createIpcHandler(store, () => null, () => {}),
  )

  try {
    const readme = readFileSync(join(process.cwd(), "README.md"), "utf8")
    assert.ok(Buffer.byteLength(readme, "utf8") > 10_000)

    const pres = await handleMcpToolCall(
      session,
      "bypane_present",
      { id: "readme", kind: "markdown", title: "README", content: readme },
      false,
    )
    assert.equal(pres.isError, false)
    assert.ok(
      Buffer.byteLength(pres.text, "utf8") < 1024,
      `Expected compact receipt < 1024 bytes, got ${Buffer.byteLength(pres.text, "utf8")}`,
    )
    const receipt = JSON.parse(pres.text) as { id: string; bytes: number; content?: string }
    assert.equal(receipt.id, "readme")
    assert.equal(receipt.bytes, Buffer.byteLength(readme, "utf8"))
    assert.equal(receipt.content, undefined)

    // Full content remains available via bypane_state.
    const full = await handleMcpToolCall(session, "bypane_state", { surfaceId: "readme" }, false)
    assert.equal(full.isError, false)
    const fullData = JSON.parse(full.text) as { content: string }
    assert.equal(fullData.content, readme)

    // MCP bypane_list includes diagnostics both when running and when not running.
    const listLive = await handleMcpToolCall(session, "bypane_list", {}, false)
    assert.equal(listLive.isError, false)
    const liveData = JSON.parse(listLive.text) as {
      running: boolean
      surfaces: unknown[]
      diagnostics: { session: string; host: string; connected: boolean }
    }
    assert.equal(liveData.running, true)
    assert.equal(liveData.surfaces.length, 1)
    assert.equal(liveData.diagnostics.connected, true)

    const listOffline = await handleMcpToolCall(`bypane-offline-${process.pid}`, "bypane_list", {}, false)
    assert.equal(listOffline.isError, false)
    const offData = JSON.parse(listOffline.text) as {
      running: boolean
      surfaces: unknown[]
      diagnostics: { connected: boolean; socketExists: boolean }
    }
    assert.equal(offData.running, false)
    assert.deepEqual(offData.surfaces, [])
    assert.equal(offData.diagnostics.connected, false)
  } finally {
    server.close()
  }

  // Diagnostics flag stale inherited HERDR_PANE_ID and session override mismatches.
  const prevEnv = {
    BYPANE_SESSION: process.env.BYPANE_SESSION,
    PHUX_TERMINAL_ID: process.env.PHUX_TERMINAL_ID,
    PHUX_SOCKET: process.env.PHUX_SOCKET,
    HERDR_ENV: process.env.HERDR_ENV,
    HERDR_TAB_ID: process.env.HERDR_TAB_ID,
    HERDR_PANE_ID: process.env.HERDR_PANE_ID,
  }
  try {
    delete process.env.PHUX_TERMINAL_ID
    delete process.env.PHUX_SOCKET
    process.env.HERDR_ENV = "1"
    process.env.HERDR_TAB_ID = "w99:t99"
    process.env.HERDR_PANE_ID = "w99:p99999"
    process.env.BYPANE_SESSION = "manual-session"

    const diag = inspectSessionDiagnostics()
    assert.equal(diag.host, "herdr")
    assert.equal(diag.session, "manual-session")
    assert.equal(diag.sessionSource, "env:BYPANE_SESSION")
    assert.equal(diag.nativeSession, "herdr-w99_t99")
    assert.equal(diag.overrideActive, true)
    assert.equal(diag.origin.live, false)
    assert.ok(diag.warnings.some((w) => w.includes("w99:p99999")))
    assert.ok(diag.warnings.some((w) => w.includes("manual-session")))
  } finally {
    for (const [k, v] of Object.entries(prevEnv)) {
      if (v === undefined) delete process.env[k]
      else process.env[k] = v
    }
  }
})

test("Update checker compares semver, caches for 24h, detects install methods, updates safely, and renders TUI footer badge", async () => {
  // 1. Semver comparison (including prerelease suppression for stable users)
  assert.equal(isNewerVersion("0.6.1", "0.6.2"), true)
  assert.equal(isNewerVersion("0.6.1", "0.7.0"), true)
  assert.equal(isNewerVersion("0.6.1", "0.6.1"), false)
  assert.equal(isNewerVersion("0.6.2", "0.6.1"), false)
  assert.equal(isNewerVersion("0.6.1", "0.7.0-beta.1"), false)
  assert.equal(isNewerVersion("0.7.0-beta.1", "0.7.0"), true)

  // 2. Cache TTL & config disable/enable
  const fakeHome = mkdtempSync(join(tmpdir(), "bypane-update-test-"))
  let fetchCalls = 0
  const makeFetch =
    (version: string): typeof fetch =>
    async () => {
      fetchCalls++
      return new Response(JSON.stringify({ version }), {
        status: 200,
        headers: { "content-type": "application/json" },
      })
    }

  try {
    const t0 = 1_700_000_000_000
    const first = await checkForUpdate({
      overrideHome: fakeHome,
      currentVersion: "0.6.1",
      now: t0,
      fetchImpl: makeFetch("0.6.2"),
    })
    assert.ok(first)
    assert.equal(first.updateAvailable, true)
    assert.equal(first.fromCache, false)
    assert.equal(first.latest, "0.6.2")
    assert.equal(fetchCalls, 1)

    // Within 24h TTL -> served from cache without hitting network.
    const second = await checkForUpdate({
      overrideHome: fakeHome,
      currentVersion: "0.6.1",
      now: t0 + 60_000,
      fetchImpl: makeFetch("0.6.9"),
    })
    assert.ok(second)
    assert.equal(second.fromCache, true)
    assert.equal(second.latest, "0.6.2")
    assert.equal(fetchCalls, 1)

    // Synchronous cached lookup works with zero network I/O.
    const cached = getCachedUpdateInfo({
      overrideHome: fakeHome,
      currentVersion: "0.6.1",
      ignoreDisabled: true,
    })
    assert.ok(cached && cached.updateAvailable && cached.latest === "0.6.2")

    // Past 24h TTL -> refreshes from registry.
    const third = await checkForUpdate({
      overrideHome: fakeHome,
      currentVersion: "0.6.1",
      now: t0 + UPDATE_CHECK_TTL_MS + 1000,
      fetchImpl: makeFetch("0.7.0"),
    })
    assert.ok(third)
    assert.equal(third.fromCache, false)
    assert.equal(third.latest, "0.7.0")
    assert.equal(fetchCalls, 2)

    // Disabling checks persists in config.json and skips checks.
    assert.equal(await runUpdateCommand({ disable: true }, { overrideHome: fakeHome }), 0)
    assert.equal(loadConfig(fakeHome).checkUpdates, false)
    const disabledRes = await checkForUpdate({
      overrideHome: fakeHome,
      currentVersion: "0.6.1",
      now: t0 + UPDATE_CHECK_TTL_MS * 3,
      fetchImpl: makeFetch("0.8.0"),
    })
    assert.equal(disabledRes, null)
    assert.equal(fetchCalls, 2)
    assert.equal(await runUpdateCommand({ enable: true }, { overrideHome: fakeHome }), 0)
    assert.equal(loadConfig(fakeHome).checkUpdates, true)

    // 3. Install method detection
    assert.equal(detectInstallMethod(join(process.cwd(), "src", "cli.ts")).kind, "git")
    assert.equal(detectInstallMethod("/home/u/.bun/install/global/node_modules/@bypane/cli/dist/cli.js").kind, "bun")
    assert.equal(detectInstallMethod("/home/u/.local/share/pnpm/global/5/node_modules/@bypane/cli/dist/cli.js").kind, "pnpm")
    assert.equal(detectInstallMethod("/home/u/.npm/_npx/abc123/node_modules/@bypane/cli/dist/cli.js").kind, "npx")
    assert.equal(detectInstallMethod("/usr/local/lib/node_modules/@bypane/cli/dist/cli.js").kind, "npm")

    // 4. Local git checkout refuses to clobber dev symlink unless --global is passed.
    const executed: { cmd: string; args: string[] }[] = []
    const fakeExec = ((cmd: string, args?: readonly string[]) => {
      executed.push({ cmd, args: [...(args ?? [])] })
      return { status: 0, stdout: "", stderr: "", pid: 1, output: [], signal: null }
    }) as unknown as typeof import("node:child_process").spawnSync

    const gitExit = await runUpdateCommand(
      {},
      {
        overrideHome: fakeHome,
        scriptPath: join(process.cwd(), "src", "cli.ts"),
        currentVersion: "0.6.1",
        fetchImpl: makeFetch("0.6.2"),
        execSyncFn: fakeExec,
      },
    )
    assert.equal(gitExit, 0)
    assert.equal(executed.length, 0)

    // 5. Global install runs detected package manager AND syncs managed skills when installed.
    installSkillTo(join(fakeHome, ".agents", "skills", "bypane", "SKILL.md"))
    const globalExit = await runUpdateCommand(
      {},
      {
        overrideHome: fakeHome,
        scriptPath: "/home/u/.bun/install/global/node_modules/@bypane/cli/dist/cli.js",
        currentVersion: "0.6.1",
        fetchImpl: makeFetch("0.6.2"),
        execSyncFn: fakeExec,
      },
    )
    assert.equal(globalExit, 0)
    assert.equal(executed.length, 2)
    assert.deepEqual(executed[0], { cmd: "bun", args: ["add", "-g", "@bypane/cli@latest"] })
    assert.deepEqual(executed[1], { cmd: "bypane", args: ["skill", "setup"] })
  } finally {
    rmSync(fakeHome, { recursive: true, force: true })
  }

  // 6. TUI footer renders update badge at bottom without stealing rows (full on wide pane, compact on narrow pane).
  const store = new WorkspaceStore("test-update-badge")
  store.present({ id: "doc", kind: "markdown", title: "Plan", content: "# Hello" })
  store.setUpdateNotice({ current: "0.6.1", latest: "0.6.2", command: "bypane update" })
  const ui = createBypaneUi(store, "/tmp/test.sock")

  const wide = createTestApp({ columns: 90, rows: 16, theme: bypaneTheme, view: ui.view, keys: ui.keys })
  const wideFooter = wide.screen()[15] ?? ""
  assert.ok(wideFooter.includes("↑ 0.6.2 · bypane update"), `Expected full update badge in wide footer, got: ${wideFooter}`)

  const narrow = createTestApp({ columns: 44, rows: 16, theme: bypaneTheme, view: ui.view, keys: ui.keys })
  const narrowFooter = narrow.screen()[15] ?? ""
  assert.ok(narrowFooter.includes("↑ 0.6.2"), `Expected compact update badge in narrow footer, got: ${narrowFooter}`)
})

test("PR #1 audit regressions: prefix refs, preserveState, state-only updates, send/exit lifecycle, and bypane_present validation", async () => {
  const store = new WorkspaceStore("test-pr1-regressions")
  const sent: string[] = []
  const ui = createBypaneUi(store, "/tmp/test-regressions.sock", {
    onSendFeedback: (_s, summary) => {
      sent.push(summary)
      return { ok: true, via: "mock-pane" }
    },
  })

  store.present({
    id: "reg",
    kind: "ui",
    title: "Regressions",
    origin: { mux: "standalone", label: "agent" },
    spec: {
      root: "root",
      state: { count: 10, mode: "a" },
      elements: {
        root: {
          type: "Stack",
          props: { direction: "vertical", gap: 0 },
          children: ["btn", "btn-preview", "sendBtn", "exitBtn", "slider"],
        },
        slider: {
          type: "Slider",
          props: { value: { $bindState: "/count" }, label: "Count", min: 0, max: 100, step: 1 },
          watch: {
            "/count": { action: "send", params: { message: "should be stripped" } },
          },
          children: [],
        },
        btn: {
          type: "Button",
          props: { label: "Submit" },
          on: { press: { action: "submit", params: { action: "save" } } },
          children: [],
        },
        "btn-preview": {
          type: "Button",
          props: { label: "Preview" },
          on: { press: { action: "setState", params: { statePath: "/mode", value: "b" } } },
          children: [],
        },
        sendBtn: {
          type: "Button",
          props: { label: "Send" },
          on: { press: { action: "send", params: { message: "hi" } } },
          children: [],
        },
        exitBtn: {
          type: "Button",
          props: { label: "Exit" },
          on: { press: { action: "exit", params: { result: { ok: true } } } },
          children: [],
        },
      },
    },
  })

  const app = createTestApp({ columns: 80, rows: 24, mouse: true, theme: bypaneTheme, view: ui.view, keys: ui.keys })
  const agent = createAgent(app, { allow: ui.allowAgentStep })

  // 1. Sibling element "btn-preview" is NOT blocked by prefix "btn", while "btn" and "sendBtn" ARE blocked.
  const clickPreview = agent.act({ steps: [{ ref: "btn-preview", action: "activate", args: [] }] })
  assert.equal(clickPreview.ok, true)
  const surf = store.get("reg")
  assert.ok(surf && surf.kind === "ui")
  assert.equal(surf.state.mode, "b")

  const clickSend = agent.act({ steps: [{ ref: "sendBtn", action: "activate", args: [] }] })
  assert.equal(clickSend.ok, false)
  assert.equal(sent.length, 0)

  // 2. Focus on human-only "btn" followed by untargeted Enter is also blocked on idle UI surface.
  const focusSubmit = agent.act({ steps: [{ ref: "btn", action: "focus", args: [] }] })
  assert.equal(focusSubmit.ok, true)
  const untargetedEnter = agent.act({ steps: [{ ref: "", action: "press", args: ["enter"] }] })
  assert.equal(untargetedEnter.ok, false)

  // 3. preserveState: true keeps unedited count=10 even if new spec has state: { count: 1 }
  store.present({
    id: "reg",
    kind: "ui",
    preserveState: true,
    spec: {
      root: "root",
      state: { count: 1, mode: "a" },
      elements: surf.spec.elements,
    },
  })
  app.frame.redraw()
  app.settle()
  assert.equal(store.get("reg")?.kind === "ui" && (store.get("reg") as any).state.count, 10)

  // 4. Human edits count (10 -> 11, marking /count dirty); explicit input.state override still applies!
  for (let i = 0; i < 10; i++) {
    if (app.focused() === "slider" || app.focused().startsWith("slider/")) break
    app.press("tab")
  }
  app.press("right")
  assert.equal((store.get("reg") as any).state.count, 11)
  // watch send was stripped so sent is still 0
  assert.equal(sent.length, 0)

  store.present({
    id: "reg",
    kind: "ui",
    preserveState: true,
    state: { count: 99 },
    spec: {
      root: "root",
      state: { count: 1 },
      elements: surf.spec.elements,
    },
  })
  app.frame.redraw()
  app.settle()
  assert.equal((store.get("reg") as any).state.count, 99)

  // 5. state-only update reaches TuiSession
  store.present({
    id: "reg",
    kind: "ui",
    state: { count: 42 },
  })
  app.frame.redraw()
  app.settle()
  assert.equal((store.get("reg") as any).state.count, 42)

  // 6. Triggering exit rebuilds a responsive session instead of freezing the tab
  for (let i = 0; i < 20; i++) {
    if (app.focused() === "exitBtn" || app.focused().startsWith("exitBtn/")) break
    app.press("tab")
  }
  assert.ok(app.focused() === "exitBtn" || app.focused().startsWith("exitBtn/"))
  app.press("enter")
  app.settle()
  assert.equal((store.get("reg") as any).submission.status, "submitted")
  // Tab still responds to btn-preview after exit!
  const afterExit = agent.act({ steps: [{ ref: "btn-preview", action: "activate", args: [] }] })
  assert.equal(afterExit.ok, true)

  // 7. bypane_present with kind="ui" rejects legacy root node trees
  const badPresent = await handleMcpToolCall(
    "bypane-reg-test",
    "bypane_present",
    { kind: "ui", title: "Legacy", root: { type: "col", children: [] } },
    false,
  )
  assert.equal(badPresent.isError, true)
  ui.dispose()
})

test("Rex auto-dock prevents duplicate bypane panes on concurrent sends and existing window panes", async () => {
  const tmpDir = mkdtempSync(join(tmpdir(), "bypane-rex-dedup-"))
  const binDir = join(tmpDir, "bin")
  mkdirSync(binDir, { recursive: true })
  const countFile = join(tmpDir, "split-count.txt")
  const blocksFile = join(tmpDir, "blocks.json")
  writeFileSync(countFile, "0", "utf8")
  writeFileSync(
    blocksFile,
    JSON.stringify({
      blocks: [
        {
          block_id: "block:shell-1",
          label: "shell",
          placement: "placed",
          window_id: "window:win-dup-test",
        },
      ],
    }),
    "utf8",
  )

  const fakeRex = join(binDir, "rex")
  writeFileSync(
    fakeRex,
    `#!/usr/bin/env node
const fs = require("node:fs");
const args = process.argv.slice(2);
if (args[0] === "whoami") {
  console.log(JSON.stringify({
    session_id: "session:sess-dup-test",
    window_id: "window:win-dup-test",
    block_id: "block:shell-1",
  }));
  process.exit(0);
}
if (args[0] === "block" && args[1] === "ls") {
  console.log(fs.readFileSync(${JSON.stringify(blocksFile)}, "utf8"));
  process.exit(0);
}
if (args[0] === "split") {
  const n = Number(fs.readFileSync(${JSON.stringify(countFile)}, "utf8").trim()) + 1;
  fs.writeFileSync(${JSON.stringify(countFile)}, String(n), "utf8");
  process.exit(0);
}
process.exit(1);
`,
    { mode: 0o755 },
  )

  const prevPath = process.env.PATH
  const prevRexBlock = process.env.REX_BLOCK
  const prevRexServer = process.env.REX_SERVER
  const prevTmux = process.env.TMUX
  const prevHerdr = process.env.HERDR_ENV
  const prevPhux = process.env.PHUX_PANE_ID
  process.env.PATH = `${binDir}:${prevPath ?? ""}`
  process.env.REX_BLOCK = "block:shell-1"
  process.env.REX_SERVER = "unix:///tmp/fake-rex.sock"
  delete process.env.TMUX
  delete process.env.HERDR_ENV
  delete process.env.PHUX_PANE_ID

  const session = `rex-window_win-dup-test-${Date.now()}`
  const sockPath = socketPathFor(session)
  let server: ReturnType<typeof startIpcServer> | undefined
  try {
    // 1. Concurrent sendIpc calls must only invoke auto-dock once while waiting for socket readiness.
    const delayedServer = setTimeout(() => {
      server = startIpcServer(session, (req) => ({ id: req.id, ok: true, result: { pong: req.id } }))
    }, 150)

    const [r1, r2] = await Promise.all([
      sendIpc(session, { id: "c1", op: "list" }),
      sendIpc(session, { id: "c2", op: "list" }),
    ])
    clearTimeout(delayedServer)
    assert.equal(r1.ok, true)
    assert.equal(r2.ok, true)
    assert.equal(Number(readFileSync(countFile, "utf8").trim()), 1, "concurrent sends must spawn only one pane")

    // 2. When the Rex window already has a placed "bypane" block, mismatched rex-* auto-dock must not spawn a second pane.
    writeFileSync(
      blocksFile,
      JSON.stringify({
        blocks: [
          { block_id: "block:shell-1", label: "shell", placement: "placed", window_id: "window:win-dup-test" },
          { block_id: "block:bypane-1", label: "bypane", placement: "placed", window_id: "window:win-dup-test" },
        ],
      }),
      "utf8",
    )
    const mismatched = autoDockPane("rex-window_other-window")
    assert.equal(mismatched.ok, false)
    assert.equal(Number(readFileSync(countFile, "utf8").trim()), 1, "existing window bypane pane must block duplicate rex-* split")
  } finally {
    server?.close()
    if (existsSync(sockPath)) unlinkSync(sockPath)
    if (existsSync(`${sockPath}.dock.lock`)) unlinkSync(`${sockPath}.dock.lock`)
    if (prevPath === undefined) delete process.env.PATH
    else process.env.PATH = prevPath
    if (prevRexBlock === undefined) delete process.env.REX_BLOCK
    else process.env.REX_BLOCK = prevRexBlock
    if (prevRexServer === undefined) delete process.env.REX_SERVER
    else process.env.REX_SERVER = prevRexServer
    if (prevTmux !== undefined) process.env.TMUX = prevTmux
    if (prevHerdr !== undefined) process.env.HERDR_ENV = prevHerdr
    if (prevPhux !== undefined) process.env.PHUX_PANE_ID = prevPhux
    rmSync(tmpDir, { recursive: true, force: true })
  }
})

test("bypane_ui patchState updates agent-computed fields without resetting human-edited controls or cancelling active waiters", async () => {
  const session = `bypane-test-uipatch-${process.pid}`
  const store = new WorkspaceStore(session)
  const ui = createBypaneUi(store, "/tmp/test.sock")
  const app = createTestApp({ columns: 86, rows: 22, theme: bypaneTheme, view: ui.view, keys: ui.keys })
  const driver = createAgent(app, { allow: ui.allowAgentStep })
  const server = startIpcServer(
    session,
    createIpcHandler(
      store,
      () => driver,
      () => {
        app.frame.redraw()
        app.settle()
      },
    ),
  )

  try {
    // 1. Start a blocking UI with initial slider jobs=2 and metric p99=31.
    const waitCall = handleMcpToolCall(
      session,
      "bypane_ui",
      {
        id: "bench",
        title: "Worker Bench",
        wait: true,
        timeoutMs: 4000,
        state: { jobs: 2, p99: 31 },
        spec: {
          root: "root",
          elements: {
            root: {
              type: "Stack",
              props: { direction: "vertical", gap: 1 },
              children: ["jobsSlider", "p99Text", "keepBtn"],
            },
            jobsSlider: {
              type: "Slider",
              props: { value: { $bindState: "/jobs" }, label: "Jobs", min: 1, max: 8, step: 1 },
              children: [],
            },
            p99Text: {
              type: "Text",
              props: { content: { $template: "Measured p99: ${/p99} ms" } },
              children: [],
            },
            keepBtn: {
              type: "Button",
              props: { label: "Keep" },
              on: { press: { action: "submit", params: { action: "keep" } } },
              children: [],
            },
          },
        },
      },
      false,
    )
    await waitForCondition(() => store.hasUiWaiter("bench"))

    // 2. Human moves Jobs slider from 2 -> 3.
    app.press("right")
    let surf = store.get("bench")
    assert.ok(surf && surf.kind === "ui")
    assert.equal(surf.state.jobs, 3)

    // 3. Agent sends a patchState-only update (no root/title) with new measured p99=18.
    const patchRes = await handleMcpToolCall(
      session,
      "bypane_ui",
      {
        id: "bench",
        patchState: { p99: 18, lastRunJobs: 3 },
      },
      false,
    )
    assert.equal(patchRes.isError, false)

    surf = store.get("bench")
    assert.ok(surf && surf.kind === "ui")
    assert.equal(surf.title, "Worker Bench")
    assert.equal(surf.state.jobs, 3, "human slider edit must be preserved")
    assert.equal(surf.state.p99, 18, "patchState must overwrite agent-computed key")
    assert.equal(surf.state.lastRunJobs, 3)
    assert.equal(store.hasUiWaiter("bench"), true, "non-blocking patchState must keep waiter alive")
    assert.ok(app.screen().join("\n").includes("18 ms"))

    // 4. Full refresh with both `state` (defaults) and `patchState` preserves human jobs=3 while updating p99=14.
    const hybridRes = await handleMcpToolCall(
      session,
      "bypane_ui",
      {
        id: "bench",
        state: { jobs: 2, p99: 99 },
        patchState: { p99: 14 },
      },
      false,
    )
    assert.equal(hybridRes.isError, false)
    surf = store.get("bench")
    assert.ok(surf && surf.kind === "ui")
    assert.equal(surf.state.jobs, 3)
    assert.equal(surf.state.p99, 14)

    // 5. Human submits -> blocking caller receives updated state { jobs: 3, p99: 14, lastRunJobs: 3 }.
    store.submitUi("bench", "keep")
    const out = await waitCall
    assert.equal(out.isError, false)
    const parsed = JSON.parse(out.text) as {
      submission: { status: string; action: string; state: { jobs: number; p99: number; lastRunJobs: number } }
    }
    assert.equal(parsed.submission.status, "submitted")
    assert.equal(parsed.submission.state.jobs, 3)
    assert.equal(parsed.submission.state.p99, 14)
    assert.equal(parsed.submission.state.lastRunJobs, 3)
  } finally {
    server.close()
  }
})

test("Unified diff surface renders git diffs and untracked files, toggles with Activity/File via d/f, and supports drag-quote batch notes", async () => {
  // 1. Parser sanity check on standalone unified diff
  const parsedSample = parseUnifiedDiff(
    "diff --git a/src/a.ts b/src/a.ts\nindex 111..222 100644\n--- a/src/a.ts\n+++ b/src/a.ts\n@@ -1,3 +1,4 @@\n const a = 1\n-const b = 2\n+const b = 20\n+const c = 30\n export { a, b }\n",
  )
  assert.equal(parsedSample.added, 2)
  assert.equal(parsedSample.removed, 1)
  assert.deepEqual(parsedSample.files, ["src/a.ts"])

  // 2. Real git repo with a modified tracked file and an untracked new file
  const repoDir = mkdtempSync(join(tmpdir(), "bypane-diff-repo-"))
  const srcDir = join(repoDir, "src")
  mkdirSync(srcDir, { recursive: true })
  const trackedFile = join(srcDir, "app.ts")
  const untrackedFile = join(srcDir, "fresh.ts")

  try {
    const git = (args: string[]) =>
      execFileSync("git", args, {
        cwd: repoDir,
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
      })
    git(["init"])
    git(["config", "user.email", "test@bypane.dev"])
    git(["config", "user.name", "bypane test"])
    writeFileSync(trackedFile, "export function calc(x: number) {\n  return x + 1\n}\n")
    git(["add", "."])
    git(["commit", "-m", "initial"])

    // Modify tracked file and add untracked file
    writeFileSync(trackedFile, "export function calc(x: number) {\n  const doubled = x * 2\n  return doubled + 1\n}\n")
    writeFileSync(untrackedFile, "export const fresh = true\n")

    const store = new WorkspaceStore("test-diff-batch")
    const sent: string[] = []
    const ui = createBypaneUi(store, "/tmp/test.sock", {
      onSendFeedback: (_s, summary) => {
        sent.push(summary)
        return { ok: true, via: "test" }
      },
    })
    const app = createTestApp({ columns: 92, rows: 24, mouse: true, theme: bypaneTheme, view: ui.view, keys: ui.keys })

    // Open Activity with edited file, press 'd' -> opens unified diff tab!
    store.ingestActivity(
      [
        {
          id: "ev-1",
          ts: Date.now(),
          source: "hook",
          kind: "edit",
          status: "done",
          title: "Edited src/app.ts",
          path: trackedFile,
          added: 2,
          removed: 1,
        },
      ],
      { surfaceId: "activity", title: "Activity", focus: true },
    )
    app.frame.redraw()
    app.settle()

    // Switch to Files view ('v') so src/app.ts is highlighted directly, then press 'd' for diff.
    app.press("v")
    app.press("d")
    const diffSurf = store.activeSurface()
    assert.ok(diffSurf && diffSurf.kind === "diff", `Expected diff surface, got ${diffSurf?.kind}`)
    assert.equal(diffSurf.added, 2)
    assert.equal(diffSurf.removed, 1)
    assert.equal(diffSurf.base, "HEAD")
    const diffScreen = app.screen().join("\n")
    assert.ok(diffScreen.includes("doubled = x * 2"))
    assert.ok(diffScreen.includes("+2 -1"))

    // Press 'f' on diff -> opens full file tab; press 'd' on file -> returns to diff tab!
    app.press("f")
    assert.equal(store.activeSurface()?.kind, "file")
    app.press("d")
    const activeDiff = store.activeSurface()
    assert.ok(activeDiff && activeDiff.kind === "diff")
    assert.equal(activeDiff.id, diffSurf.id)

    // Drag-select an added line in the diff viewport and queue a comment via 'c'.
    const hitAdd = app.find("const doubled = x * 2")
    assert.ok(hitAdd, "Expected added line rendered in diff viewport")
    app.input(sgrDrag(hitAdd.x, hitAdd.y, hitAdd.x + "const doubled".length - 1, hitAdd.y))
    assert.ok(activeDiff.selection?.text.includes("const doubled"))
    assert.equal(activeDiff.selection?.startLine, 2)

    // Queue note #1 with 'c' -> NOT sent immediately!
    app.press("c")
    app.type("rename doubled to scaled")
    app.press("enter")
    assert.equal(sent.length, 0, "queued note must not send immediately")
    assert.equal(activeDiff.notes.length, 1)
    assert.equal(activeDiff.notes[0]!.sentAt, undefined)
    assert.ok(app.screen().join("\n").includes("1 queued"))
    assert.ok((app.screen()[23] ?? "").includes("Queued note (1 pending)"))
    store.toast = null
    app.frame.redraw()
    app.settle()
    assert.ok((app.screen()[23] ?? "").includes("s send 1 note"))

    // Queue note #2 by opening 'n' and toggling to Queue mode with Ctrl+Q!
    const hitRet = app.find("return doubled + 1")
    assert.ok(hitRet)
    app.input(sgrDrag(hitRet.x, hitRet.y, hitRet.x + "return doubled".length - 1, hitRet.y))
    app.press("n")
    app.press("ctrl+q")
    app.type("guard negative x")
    app.press("enter")
    assert.equal(sent.length, 0, "Ctrl+Q toggled queue mode must not send immediately")
    assert.equal(activeDiff.notes.length, 2)
    store.toast = null
    app.frame.redraw()
    app.settle()
    assert.ok((app.screen()[23] ?? "").includes("s send 2 notes"))

    // Press 's' ONCE -> sends both queued notes together in one structured batch!
    app.press("s")
    assert.equal(sent.length, 1)
    assert.ok(sent[0]!.includes("Notes (2):"))
    assert.ok(sent[0]!.includes("rename doubled to scaled"))
    assert.ok(sent[0]!.includes("guard negative x"))
    assert.ok(sent[0]!.includes("L2"))
    assert.ok(sent[0]!.includes("L3"))
    assert.ok(activeDiff.notes.every((n) => n.sentAt !== undefined))

    // Pressing 's' again does NOT duplicate already-sent notes.
    app.press("s")
    assert.equal(sent.length, 2)
    assert.ok(!sent[1]!.includes("rename doubled to scaled"))

    // Untracked newly created file still produces a clean green synthetic diff.
    const newDiff = store.present({ id: "diff-new", kind: "diff", path: untrackedFile })
    assert.equal(newDiff.kind, "diff")
    assert.equal(newDiff.added, 1)
    assert.equal(newDiff.removed, 0)
    assert.ok(newDiff.diff.includes("+export const fresh = true"))

    // Receipt for diff is compact (< 1 KB).
    const receipt = JSON.stringify(store.serializeReceipt(activeDiff))
    assert.ok(Buffer.byteLength(receipt, "utf8") < 1024)
  } finally {
    rmSync(repoDir, { recursive: true, force: true })
  }
})

test("Quoted notes on Markdown omit the checklist, and 's' sends even when a checklist with S-items has focus", () => {
  const store = new WorkspaceStore("test-md-quote-and-s")
  store.present({
    id: "doc-check",
    kind: "markdown",
    title: "Release Spec",
    content: "# Release Spec\n\nKeep latency under 30ms.\n\n- [ ] Ship release\n- [ ] Sync docs\n",
    origin: { mux: "rex", paneId: "block:test-origin" },
  })
  const sent: string[] = []
  const ui = createBypaneUi(store, "/tmp/test.sock", {
    onSendFeedback: (_s, summary) => {
      sent.push(summary)
      return { ok: true, via: "mock-rex" }
    },
  })
  const app = createTestApp({ columns: 84, rows: 22, mouse: true, theme: bypaneTheme, view: ui.view, keys: ui.keys })

  // 1. Drag-select prose and press 'n' -> sends Quote + Note ONLY (must NOT dump checklist).
  const hit = app.find("latency under 30ms")
  assert.ok(hit)
  app.input(sgrDrag(hit.x, hit.y, hit.x + "latency under 30ms".length - 1, hit.y))
  app.press("n")
  app.type("make this p99 specifically")
  app.press("enter")

  assert.equal(sent.length, 1)
  assert.ok(sent[0]!.includes('Quote: "latency under 30ms"'))
  assert.ok(sent[0]!.includes("Note: make this p99 specifically"))
  assert.ok(!sent[0]!.includes("Unchecked"), `Quoted note must not dump checklist, got:\n${sent[0]}`)
  assert.ok(!sent[0]!.includes("Ship release"))

  // 2. Queue a note with 'c', Tab into the checklist (whose items start with 'S'), and press 's':
  //    's' must trigger Send (not CheckboxGroup typeahead) and send only the queued note without untouched checklist.
  app.input(sgrDrag(hit.x, hit.y, hit.x + "latency".length - 1, hit.y))
  app.press("c")
  app.type("check cold starts too")
  app.press("enter")
  assert.equal(sent.length, 1)

  app.press("x") // expand the collapsed checklist strip
  app.press("tab") // focus CheckboxGroup ("Ship release" / "Sync docs")
  app.press("s")
  assert.equal(sent.length, 2, "'s' must send instead of being swallowed by checklist typeahead")
  assert.ok(sent[1]!.includes("check cold starts too"))
  assert.ok(!sent[1]!.includes("Unchecked"), `Sending untouched checklist alongside queued note should omit checklist, got:\n${sent[1]}`)

  // 3. Toggle a checkbox while checklist has focus, then press 's' -> sends updated checklist state!
  app.press("space")
  app.press("s")
  assert.equal(sent.length, 3)
  assert.ok(sent[2]!.includes("Checked (1): Ship release"))
  assert.ok(sent[2]!.includes("Unchecked (1): Sync docs"))
})
