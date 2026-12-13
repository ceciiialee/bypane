import { writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { deflateSync } from "node:zlib"
import { createDemoActivityEvents } from "./activity.ts"
import type { WorkspaceStore } from "./state.ts"

/** Generates a crisp synthetic PNG gradient + geometric card so the demo works anywhere offline. */
function crc32(buf: Uint8Array): number {
  let c = 0xffffffff
  for (let i = 0; i < buf.length; i++) {
    c ^= buf[i]!
    for (let k = 0; k < 8; k++) {
      c = (c >>> 1) ^ (0xedb88320 & -(c & 1))
    }
  }
  return (c ^ 0xffffffff) >>> 0
}

function pngChunk(type: string, data: Uint8Array): Uint8Array {
  const out = new Uint8Array(12 + data.length)
  const dv = new DataView(out.buffer)
  dv.setUint32(0, data.length)
  for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i)
  out.set(data, 8)
  dv.setUint32(8 + data.length, crc32(out.subarray(4, 8 + data.length)))
  return out
}

export function createDemoPng(width = 160, height = 96): Uint8Array {
  const stride = width * 4
  const raw = new Uint8Array(height * (stride + 1))
  for (let y = 0; y < height; y++) {
    const rowStart = y * (stride + 1)
    raw[rowStart] = 0
    for (let x = 0; x < width; x++) {
      const i = rowStart + 1 + x * 4
      const nx = x / width
      const ny = y / height
      // Clean dark-slate backdrop with soft indigo/mint radial glow and crisp frame accents
      const dx1 = nx - 0.32
      const dy1 = ny - 0.42
      const g1 = Math.exp(-(dx1 * dx1 + dy1 * dy1) * 9)
      const dx2 = nx - 0.72
      const dy2 = ny - 0.62
      const g2 = Math.exp(-(dx2 * dx2 + dy2 * dy2) * 10)
      let r = 18 + g1 * 90 + g2 * 35
      let g = 22 + g1 * 125 + g2 * 175
      let b = 34 + g1 * 215 + g2 * 120
      // Subtle geometric rings
      const dist = Math.hypot((nx - 0.5) * (width / height), ny - 0.5)
      if (Math.abs(dist - 0.28) < 0.015 || Math.abs(dist - 0.14) < 0.012) {
        r = 225
        g = 236
        b = 255
      }
      raw[i] = Math.min(255, Math.round(r))
      raw[i + 1] = Math.min(255, Math.round(g))
      raw[i + 2] = Math.min(255, Math.round(b))
      raw[i + 3] = 255
    }
  }

  const ihdr = new Uint8Array(13)
  const dv = new DataView(ihdr.buffer)
  dv.setUint32(0, width)
  dv.setUint32(4, height)
  ihdr[8] = 8
  ihdr[9] = 6 // RGBA
  const idat = deflateSync(raw)

  const sig = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10])
  const c1 = pngChunk("IHDR", ihdr)
  const c2 = pngChunk("IDAT", idat)
  const c3 = pngChunk("IEND", new Uint8Array(0))
  const out = new Uint8Array(sig.length + c1.length + c2.length + c3.length)
  let off = 0
  for (const part of [sig, c1, c2, c3]) {
    out.set(part, off)
    off += part.length
  }
  return out
}

const DEMO_CODE_SNIPPET = `export interface CanaryPolicy {
  replicas: number
  canaryPct: number
  region: "us-east" | "eu-west" | "global"
  autoRollback: boolean
}

export interface RolloutGuard {
  maxErrorRatePct: number
  maxP99LatencyMs: number
  minBakeSeconds: number
}

export function shouldHaltCanary(
  policy: CanaryPolicy,
  guard: RolloutGuard,
  metrics: { errorRatePct: number; p99Ms: number },
): { halt: boolean; reason?: string } {
  if (!policy.autoRollback) return { halt: false }
  if (metrics.errorRatePct > guard.maxErrorRatePct) {
    return {
      halt: true,
      reason: \`5xx \${metrics.errorRatePct}% > \${guard.maxErrorRatePct}%\`,
    }
  }
  if (metrics.p99Ms > guard.maxP99LatencyMs) {
    return {
      halt: true,
      reason: \`p99 \${metrics.p99Ms}ms > \${guard.maxP99LatencyMs}ms\`,
    }
  }
  return { halt: false }
}
`

export function loadDemoSurfaces(store: WorkspaceStore): void {
  const demoCodePath = join(tmpdir(), `bypane-demo-rollout-${process.getuid?.() ?? 0}.ts`)
  try {
    writeFileSync(demoCodePath, DEMO_CODE_SNIPPET, "utf8")
  } catch {
    // Ignore if tmp write fails; inline content still renders cleanly.
  }

  const springAppPath = fileURLToPath(new URL("../examples/spring-studio.ts", import.meta.url))

  store.present({
    id: "demo-plan",
    kind: "markdown",
    title: "Plan",
    focus: true,
    origin: { mux: "standalone", label: "demo-agent" },
    content: [
      "# bypane v0.6 Release Checklist",
      "",
      "Drag-select any phrase to quote-comment with **`n`**, toggle tasks with **Space** (or click), or press **`s`** to push feedback straight back to your agent pane.",
      "",
      "- [x] Generative UIs (`bypane ui`) & custom `tui-sdk` apps (`bypane app`)",
      "- [x] Drag-to-quote Markdown & code review with state-scoped notes",
      "- [ ] Review `shouldHaltCanary` on tab `2` (`rollout.ts`)",
      "- [ ] Tune canary rollout on tab `3` & spring physics on tab `4`",
      "- [ ] Confirm rollout target on tab `7` (`Deploy`)",
      "",
      "## Tabs in this demo",
      "",
      "1. **Release Plan** — Markdown + interactive checklist",
      "2. **rollout.ts** — Code review with line highlights & drag-to-quote",
      "3. **Rollout Tuner** — Declarative generative UI (`bypane ui`)",
      "4. **Spring Studio** — Custom 30 fps `tui-sdk` app (`bypane app`)",
      "5. **Timeline** — Interactive Gantt waterfall (`bypane ui`)",
      "6. **Benchmarks** — Live `/` filter & `r` sort table",
      "7. **Deploy** — Human-only decision gate (`bypane ask`)",
    ].join("\n"),
  })

  store.present({
    id: "demo-code",
    kind: "file",
    title: "rollout.ts",
    path: demoCodePath,
    content: DEMO_CODE_SNIPPET,
    highlightStart: 14,
    highlightEnd: 33,
    origin: { mux: "standalone", label: "demo-agent" },
    focus: false,
  })

  store.present({
    id: "demo-tuner",
    kind: "ui",
    title: "Tuner",
    origin: { mux: "standalone", label: "demo-agent" },
    focus: false,
    spec: {
      root: "root",
      state: {
        replicas: 4,
        canaryPct: 20,
        region: "us-east",
        autoRollback: true,
      },
      elements: {
        root: {
          type: "Stack",
          props: { direction: "vertical", gap: 0 },
          children: ["summaryRow", "controlsBox", "latencyBox", "actionsRow"],
        },
        summaryRow: {
          type: "Stack",
          props: { direction: "horizontal", gap: 1, size: 4 },
          children: ["topologyCard", "guardCard", "exposureCard"],
        },
        topologyCard: {
          type: "Stack",
          props: { direction: "vertical", border: "rounded", title: "Topology" },
          children: ["topologyLine", "topologyScope"],
        },
        topologyLine: {
          type: "Text",
          props: {
            content: { $template: "${/replicas} pods · ${/region}" },
            tone: "primary",
            bold: true,
          },
          children: [],
        },
        topologyScope: {
          type: "Text",
          props: {
            content: {
              $cond: { $state: "/region", eq: "global" },
              $then: "+2x global edge",
              $else: "single region",
            },
            tone: "muted",
          },
          children: [],
        },
        guardCard: {
          type: "Stack",
          props: { direction: "vertical", border: "rounded", title: "Canary Traffic" },
          children: ["trafficLine", "guardLine"],
        },
        trafficLine: {
          type: "Text",
          props: {
            content: { $template: "${/canaryPct}% traffic" },
            tone: "success",
            bold: true,
          },
          children: [],
        },
        guardLine: {
          type: "Text",
          props: {
            content: {
              $cond: { $state: "/autoRollback" },
              $then: "auto-rollback ON",
              $else: "auto-rollback OFF",
            },
            tone: {
              $cond: { $state: "/autoRollback" },
              $then: "success",
              $else: "destructive",
            },
          },
          children: [],
        },
        exposureCard: {
          type: "Stack",
          props: { direction: "vertical", border: "rounded", title: "Blast Radius" },
          children: ["exposureValue", "exposureTier"],
        },
        exposureValue: {
          type: "Text",
          props: {
            content: { $template: "${/canaryPct}% of prod" },
            tone: {
              $cond: { $state: "/canaryPct", gt: 30 },
              $then: "destructive",
              $else: "success",
            },
            bold: true,
          },
          children: [],
        },
        exposureTier: {
          type: "Text",
          props: {
            content: {
              $cond: { $state: "/canaryPct", gt: 30 },
              $then: "elevated exposure",
              $else: "safe canary window",
            },
            tone: "muted",
          },
          children: [],
        },
        controlsBox: {
          type: "Stack",
          props: {
            direction: "vertical",
            border: "rounded",
            title: "Controls (Tab to focus · ←/→ or drag sliders)",
            size: 9,
          },
          children: ["replicasSlider", "canarySlider", "regionSeg", "rollbackToggle"],
        },
        replicasSlider: {
          type: "Slider",
          props: {
            value: { $bindState: "/replicas" },
            label: "Replicas",
            min: 1,
            max: 16,
            step: 1,
            unit: "pods",
          },
          children: [],
        },
        canarySlider: {
          type: "Slider",
          props: {
            value: { $bindState: "/canaryPct" },
            label: "Canary traffic",
            min: 5,
            max: 100,
            step: 5,
            unit: "%",
          },
          children: [],
        },
        regionSeg: {
          type: "Segmented",
          props: {
            value: { $bindState: "/region" },
            label: "Region",
            options: [
              { value: "us-east", label: "us-east" },
              { value: "eu-west", label: "eu-west" },
              { value: "global", label: "global" },
            ],
          },
          children: [],
        },
        rollbackToggle: {
          type: "Toggle",
          props: {
            value: { $bindState: "/autoRollback" },
            label: "Auto-rollback on error spike",
            description: "halts rollout if 5xx > 0.5%",
          },
          children: [],
        },
        latencyBox: {
          type: "Stack",
          props: { direction: "vertical", border: "rounded", title: "p99 / p50 Latency Trend (ms)" },
          children: ["latencyChart"],
        },
        latencyChart: {
          type: "Chart",
          props: {
            min: 0,
            max: 80,
            series: [
              { values: [30, 32, 34, 33, 36, 38, 37, 40, 41, 39, 43, 44], tone: "primary" },
              { values: [12, 13, 13, 14, 14, 15, 15, 16, 16, 15, 17, 17], tone: "success" },
            ],
          },
          children: [],
        },
        actionsRow: {
          type: "Stack",
          props: { direction: "horizontal", gap: 1, size: 1 },
          children: ["presetSafeBtn", "presetScaleBtn", "applyBtn"],
        },
        presetSafeBtn: {
          type: "Button",
          props: { label: "Safe Default" },
          on: {
            press: [
              { action: "setState", params: { statePath: "/replicas", value: 4 } },
              { action: "setState", params: { statePath: "/canaryPct", value: 10 } },
              { action: "setState", params: { statePath: "/region", value: "us-east" } },
              { action: "setState", params: { statePath: "/autoRollback", value: true } },
            ],
          },
          children: [],
        },
        presetScaleBtn: {
          type: "Button",
          props: { label: "High Scale" },
          on: {
            press: [
              { action: "setState", params: { statePath: "/replicas", value: 12 } },
              { action: "setState", params: { statePath: "/canaryPct", value: 50 } },
              { action: "setState", params: { statePath: "/region", value: "global" } },
              { action: "setState", params: { statePath: "/autoRollback", value: true } },
            ],
          },
          children: [],
        },
        applyBtn: {
          type: "Button",
          props: { label: "Apply Rollout", tone: "primary" },
          on: {
            press: { action: "submit", params: { action: "apply" } },
          },
          children: [],
        },
      },
    },
  })

  store.present({
    id: "demo-spring",
    kind: "app",
    title: "Spring",
    path: springAppPath,
    origin: { mux: "standalone", label: "demo-agent" },
    focus: false,
  })

  store.present({
    id: "demo-timeline",
    kind: "ui",
    title: "Timeline",
    origin: { mux: "standalone", label: "demo-agent" },
    focus: false,
    spec: {
      root: "root",
      state: {
        stage: "canary",
      },
      elements: {
        root: {
          type: "Stack",
          props: { direction: "vertical", gap: 1 },
          children: ["waterfallBox", "selectedBox", "progressMeter"],
        },
        waterfallBox: {
          type: "Stack",
          props: {
            direction: "vertical",
            border: "rounded",
            title: "Pipeline Waterfall (↑/↓ or click stage to inspect)",
            size: 9,
          },
          children: ["pipelineTimeline"],
        },
        pipelineTimeline: {
          type: "Timeline",
          props: {
            value: { $bindState: "/stage" },
            mode: "gantt",
            unit: "s",
            min: 0,
            max: 120,
            items: [
              {
                id: "typecheck",
                label: "Typecheck & Lint",
                status: "done",
                start: 0,
                end: 14,
                meta: "14s",
                detail: "tsc --noEmit passed across source files with 0 warnings.",
              },
              {
                id: "build",
                label: "Build Package",
                status: "done",
                start: 14,
                end: 36,
                meta: "22s",
                detail: "Compiled TypeScript output cleanly.",
              },
              {
                id: "tests",
                label: "Headless TUI Suite",
                status: "done",
                start: 36,
                end: 58,
                meta: "22s",
                detail: "All createTestApp, IPC socket, MCP, and gate tests green.",
              },
              {
                id: "canary",
                label: "Canary Rollout (20%)",
                status: "active",
                start: 58,
                end: 94,
                meta: "live",
                detail: "Monitoring p99 latency (0.25 ms) and error rate (0.00%) across canary nodes.",
              },
              {
                id: "global",
                label: "Global Promotion",
                status: "pending",
                start: 94,
                end: 120,
                meta: "queued",
                detail: "Awaiting human approval or automated canary bake completion.",
              },
            ],
          },
          children: [],
        },
        selectedBox: {
          type: "Stack",
          props: { direction: "vertical", border: "rounded", title: "Selected Stage", size: 4 },
          children: ["selectedStageText", "selectedHintText"],
        },
        selectedStageText: {
          type: "Text",
          props: {
            content: { $template: "Stage: ${/stage}" },
            tone: "primary",
            bold: true,
          },
          children: [],
        },
        selectedHintText: {
          type: "Text",
          props: {
            content: "Use ↑/↓ or click any row in the waterfall to change the active stage.",
            tone: "muted",
          },
          children: [],
        },
        progressMeter: {
          type: "Meter",
          props: {
            label: "Overall release progress (72%)",
            value: 0.72,
            tone: "primary",
            size: 2,
          },
          children: [],
        },
      },
    },
  })

  store.present({
    id: "demo-table",
    kind: "table",
    title: "Bench",
    origin: { mux: "standalone", label: "demo-agent" },
    focus: false,
    columns: [
      { key: "runtime", label: "Runtime", width: 18 },
      { key: "startup", label: "Startup", align: "right", width: 10 },
      { key: "memory", label: "Peak RAM", align: "right", width: 10 },
      { key: "binary", label: "Size", align: "right", width: 10 },
      { key: "notes", label: "Notes" },
    ],
    rows: [
      { id: "scriptc", runtime: "bypane (scriptc)", startup: "1.8 ms", memory: "3.9 MB", binary: "1.9 MB", notes: "Native binary, zero runtime" },
      { id: "node24", runtime: "bypane (Node 24)", startup: "89 ms", memory: "96 MB", binary: "123 MB", notes: "Instant dev iteration" },
      { id: "ink", runtime: "Ink / React TUI", startup: "240 ms", memory: "148 MB", binary: "160 MB", notes: "Virtual DOM overhead" },
      { id: "electron", runtime: "Electron Sidecar", startup: "1450 ms", memory: "380 MB", binary: "210 MB", notes: "Heavy desktop shell" },
    ],
  })

  store.present({
    id: "demo-ask",
    kind: "ask",
    title: "Deploy",
    mode: "select",
    prompt: "Which distribution channel should we publish first?",
    context: "Agents can pre-highlight an option, but **`allow` blocks agents from submitting**. Only your keypress or click resolves this gate.",
    options: [
      { value: "npm", label: "npm + npx bypane (fastest JS onboarding)" },
      { value: "brew", label: "Homebrew tap + prebuilt scriptc binaries (~2 ms)" },
      { value: "both", label: "Both npm and GitHub Release native binaries" },
    ],
    defaultValue: "both",
    origin: { mux: "standalone", label: "demo-agent" },
    focus: false,
  })

  store.present({
    id: "demo-activity",
    kind: "activity",
    title: "Activity",
    events: createDemoActivityEvents(),
    origin: { mux: "standalone", label: "demo-agent" },
    focus: false,
  })

  store.focus("demo-plan")
}
