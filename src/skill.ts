import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { homedir } from "node:os"
import { dirname, join } from "node:path"

export const SKILL_MARKER =
  '<!-- Installed by "bypane skill setup". Remove with "bypane skill remove". -->'

export const BYPANE_SKILL_MD = `---
name: bypane
description: >
  Companion terminal pane beside the user's chat (auto-splits in phux/Rex/Herdr/tmux/Ghostty).
  Load and use proactively BEFORE: presenting a multi-step plan or checklist,
  asking the user to review a file/README/diff/code snippet, showing a
  comparison table (3+ rows) or numeric chart, sharing a screenshot or binary
  file (PDF/video), asking the user to pick between options or approve an
  action, or tuning 2+ parameters interactively. Supports drag-to-quote inline
  comments, generative TUIs (\`bypane ui\`), and custom \`tui-sdk\` apps (\`bypane app\`).
license: MIT
---

# bypane

\`bypane\` is a companion terminal pane shared between you and the user. Inside
phux, Rex, Herdr, tmux, or Ghostty (macOS), calling any \`bypane_*\` MCP tool or \`bypane\` CLI command auto-splits
the pane beside chat without stealing focus.

## When to use bypane (instead of dumping into chat)

Use \`bypane\` by default whenever the user is in phux/Rex/Herdr/tmux/Ghostty and you are about to do
any of the following:

| Situation | Tool / Command | Why instead of chat |
| :--- | :--- | :--- |
| Plan or checklist (3+ steps) | \`bypane_present\` (\`markdown\`) / \`bypane md\` | User checks off \`- [ ]\` tasks and comments without scrolling away |
| Asking user to review a doc, README, config, or code range | \`bypane_present\` (\`file\`/\`markdown\`) / \`bypane show path:start-end\` | User can drag-select any phrase or lines and press \`n\` (send) or \`c\` (queue batch) |
| Reviewing git changes or a unified diff | \`bypane_present\` (\`diff\`) / \`bypane diff [path]\` | Colorized hunks with line numbers, drag-to-quote comments, and batched \`s\` send |
| Comparing 3+ options, benchmarks, or rows | \`bypane_present\` (\`table\`) / \`bypane table\` | Live \`/\` filter, \`r\` numeric sort, row selection |
| Time-series, latency, or benchmark metrics | \`bypane_present\` (\`chart\`) / \`bypane chart\` | Braille line chart with min/max/last stats |
| Screenshot, PDF, video, or archive | \`bypane_present\` (\`image\`/\`file\`) / \`bypane show <path>\` | Inline PNG preview + \`o\` opens remotely on host (\`rex open\`) |
| Asking user to pick an option, multi-select, or confirm | \`bypane_ask\` / \`bypane ask\` | Structured human-only gate instead of numbered chat text |
| Tuning 2+ parameters, forms, dashboards, or timelines | \`bypane_ui\` / \`bypane ui\` | \`@json-render/tui\` specs with 16 built-in widgets + \`Slider\`/\`Toggle\`/\`Segmented\`/\`Timeline\`, live patches, and confirm dialogs |
| Custom visualization, shader, canvas, physics, or bespoke tool | \`bypane_app\` / \`bypane app\` | Isolated TypeScript \`tui-sdk\` worker with full drawing and mouse/keyboard |
| Tracking multi-step session progress, file edits, & subagents | \`bypane_activity\` / \`bypane activity\` | Folded phase/milestone rail with diff chips, branching subagent lanes, \`Enter\` to open files |

### Behavioral rules

- **Open \`bypane\` yourself — never tell the user to launch it manually.** Calling \`bypane_*\` or \`bypane ...\` auto-docks the pane automatically.
<!-- failed: agent described how to run a demo instead of opening it in bypane itself (2026-12-06); outcome: agent projects surfaces directly; n=1 -->
- **Do not duplicate the full body in chat.** Push the plan, file, table, or UI to \`bypane\`, then write a 1–3 sentence pointer in chat.
<!-- failed: pasting full plans/options in chat made bypane redundant and cluttered scrolling text (2026-12-06); outcome: concise chat pointer paired with live companion pane; n=1 -->
- **Use \`bypane_ask\` / \`bypane ask\` for multi-option choices** instead of listing numbered choices in plain chat prose.
<!-- failed: agent wrote numbered options in chat despite bypane being active (2026-12-06); outcome: branching choices route to human-only ask gate; n=1 -->
- **Reuse \`--id <stable-id>\` (or \`id\` in MCP)** when updating an existing surface so you refresh the tab in place instead of spawning duplicates.
- **Skip \`bypane\`** for short 1–3 sentence answers, trivial yes/no questions, or routine command noise.

## Using MCP vs. CLI

Prefer the \`bypane_*\` MCP tools whenever the \`bypane\` MCP server is attached
(\`bypane_present\`, \`bypane_ui\`, \`bypane_app\`, \`bypane_ask\`, \`bypane_activity\`,
\`bypane_append_log\`, \`bypane_list\`, \`bypane_state\`, \`bypane_close\`,
\`bypane_snapshot\`, \`bypane_act\`).
Otherwise run the \`bypane\` CLI directly (prefix with \`npx -y @bypane/cli\` if not
on \`PATH\`); both talk to the exact same workspace socket.

### Quick CLI recipes

\`\`\`bash
# Review docs, highlighted code ranges, git diffs, screenshots, or binary files
bypane show README.md --id readme
bypane show src/server.ts:40-85 --id server
bypane diff src/server.ts --id server-diff
bypane show screenshot.png --caption "After layout fix"
bypane show report.pdf

# Plan with interactive checkboxes
bypane md --id plan --title "Rollout Plan" <<'EOF'
# Rollout
- [x] Run unit tests
- [ ] Verify staging metrics
- [ ] Tag release
EOF

# Filterable, sortable table (JSON array, CSV, or TSV)
cat benchmarks.json | bypane table --id bench --title "Benchmarks"

# Braille chart & streaming log
bypane chart --id latency --title "Latency" --unit ms --series p50:14,12,11 --series p99:41,38,29
tail -n 100 app.log | bypane log --id app-log --title "App Log"

# Human-gated decision (blocks until user submits; prints JSON answer)
bypane ask --id deploy --title "Deploy" --mode select \\
  --prompt "Pick rollout channel" --option canary --option prod

# Read checked tasks, human notes, selected rows, and UI/app state
bypane state
bypane state plan
\`\`\`

## Declarative generative UI (\`bypane_ui\` / \`bypane ui\`)

<!-- failed: SKILL.md omitted node/expression schemas so agents had to guess prop names on first use (2026-12-06); outcome: self-contained schema enables first-try valid UIs; n=1 -->

Powered by \`@json-render/tui\`. Pass \`{ id?, title?, spec, patches?, statePatch?, patchState?, state?, wait?, preserveState? }\` (or pipe a bare \`@json-render/tui\` spec \`{ root, state?, elements }\` to \`bypane ui\`, or pass \`--id <id> --patch-state '{...}'\`). Setting \`wait: true\` blocks until the human triggers a \`submit\` or \`exit\` action (or presses \`Esc\`).

- **Spec shape:** \`{ root: "<id>", state?: { ... }, elements: { "<id>": { type, props, children, on?, visible?, repeat?, watch? } } }\`
- **16 built-in \`@json-render/tui\` widgets:**
  - Layout & overlays: \`Stack { direction?: "vertical"|"horizontal", gap?, padding?, border?, title?, size? }\`, \`Tabs { items, value? }\`, \`ScrollArea { lines?, content?, mode?: "plain"|"markdown"|"diff" }\`, \`Dialog { title?, open?, width?, height? }\`
  - Display: \`Text { content, tone?, bold?, wrap? }\`, \`Markdown { content }\`, \`Table { columns: [{ label, width?, align? }], rows: [{ value, cells }], value? }\`, \`Meter { value (0..1), label?, tone? }\`, \`Sparkline { values, label?, min?, max? }\`, \`Chart { series: [{ values, tone? }], min?, max? }\`, \`Canvas { mode?: "blocks"|"braille", shapes }\`
  - Inputs & actions: \`Listbox { items, value? }\`, \`Input { value?, label?, placeholder? }\`, \`Textarea { value?, label? }\`, \`CheckboxGroup { items, value? }\`, \`Button { label, tone?, disabled? }\` (\`on.press\`)
- **4 custom \`bypane\` controls (registered in the same registry, two-way \`$bindState\` on \`value\`):**
  - \`Slider { value, label, min, max, step?, unit? }\`
  - \`Toggle { value, label, onLabel?, offLabel?, description? }\`
  - \`Segmented { value, label?, options }\` (\`string[]\` or \`{ value, label }[]\`)
  - \`Timeline { value?, label?, mode?: "steps"|"gantt", unit?, min?, max?, items: [{ id, label, status?: "done"|"active"|"pending"|"warn"|"error", start?, end?, meta?, detail? }] }\`
- **Reactive bindings & expressions (JSON Pointer paths like \`"/replicas"\`):** \`{ "$state": "/path" }\`, \`{ "$bindState": "/path" }\`, \`{ "$template": "\${/replicas} pods" }\`, \`{ "$cond": ..., "$then": ..., "$else": ... }\`, \`visible\`, \`repeat\`, \`watch\`.
- **Actions:**
  - Built-in: \`setState { statePath, value }\`, \`pushState\`, \`removeState\`, \`exit { result?, exitCode? }\`, plus \`confirm: { title, message, confirmLabel?, cancelLabel?, variant? }\` on any action binding.
  - \`bypane\` custom actions: \`submit { action?, result? }\` (resolves \`--wait\` & pushes feedback to chat), \`send { message?, action? }\` (pushes update to chat without closing), \`toast { message, tone? }\`.
- **In-place live updates:** Re-call \`bypane_ui\` with the same \`id\` and pass \`patches\` (RFC 6902 \`JsonPatch[]\`), \`statePatch\` (\`{ "/path": val }\` or \`{ key: val }\`), or a new \`spec\` (\`preserveState: true\` by default).

\`\`\`bash
bypane ui --id tuner --title "Rollout Tuner" --wait <<'EOF'
{
  "root": "root",
  "state": { "replicas": 4, "canaryPct": 20, "region": "us-east", "autoRollback": true },
  "elements": {
    "root": { "type": "Stack", "props": { "direction": "vertical", "gap": 1 }, "children": ["summary", "replicas", "region", "rollback", "apply"] },
    "summary": { "type": "Text", "props": { "content": { "$template": "\${/replicas} pods in \${/region} (\${/canaryPct}% canary)" }, "tone": "primary", "bold": true }, "children": [] },
    "replicas": { "type": "Slider", "props": { "value": { "$bindState": "/replicas" }, "label": "Replicas", "min": 1, "max": 16, "step": 1, "unit": "pods" }, "children": [] },
    "region": { "type": "Segmented", "props": { "value": { "$bindState": "/region" }, "label": "Region", "options": ["us-east", "eu-west", "global"] }, "children": [] },
    "rollback": { "type": "Toggle", "props": { "value": { "$bindState": "/autoRollback" }, "label": "Auto-rollback on error spike" }, "children": [] },
    "apply": { "type": "Button", "props": { "label": "Apply Rollout", "tone": "primary" }, "on": { "press": { "action": "submit", "params": { "action": "apply" } } }, "children": [] }
  }
}
EOF
\`\`\`

## Custom \`tui-sdk\` apps (\`bypane_app\` / \`bypane app\`)

<!-- failed: SKILL.md only showed a file path without the export/ctx/import contract for custom apps (2026-12-06); outcome: agents can author working tui-sdk apps directly via inline code or file path; n=1 -->

Pass a \`.ts\`/\`.js\` \`path\` or inline \`code\` (plus optional \`state\` and \`wait: true\`).
Modules run in an isolated Node 24 worker with \`"tui"\`, \`"tui/*"\`, and
\`"bypane/primitives"\` resolved automatically from any path or inline source.

- **Export contract:** \`export default function (ctx) { return { view(frame), keys?(key, frame), fps?, hints?, captureKeys?, summary?, dispose? } }\` (or named \`export function view(frame, ctx)\`).
- **\`ctx\` API:** \`id\`, \`title\`, \`state\`, \`setState(patch)\`, \`submit(action, patch?)\`, \`send(message, patch?)\`, \`toast(text, tone?)\`, \`redraw()\`, \`onState(fn)\`.
- **Key imports:**
  - \`"tui"\`: \`drawBox\`, \`drawShader\`, \`rgb\`, \`createCanvas\`, \`drawCanvas\`, \`createChart\`, \`drawSparkline\`, \`drawMeter\`, \`createSpring\`, \`createTransition\`, \`createMarkdown\`, \`Listbox\`, \`Table\`, \`Input\`, \`ScrollArea\`, \`split\`, \`inset\`, \`center\`, \`paint\`, \`text\`, \`truncate\`, \`wrap\`, \`matchesShortcut\`.
  - \`"bypane/primitives"\`: \`Slider\`, \`Toggle\`, \`Segmented\`, \`Timeline\`, \`Button\`.
- **Live state streaming (zero restart):** Re-call \`bypane_app({ id, state })\` or \`bypane app --id <id> --state '{...}'\` without \`path\`/\`code\`; updates arrive in \`ctx.onState(next)\`.

\`\`\`ts
import { drawShader, rgb, split } from "tui"
import { Button, Slider } from "bypane/primitives"

export default function (ctx) {
  let gain = Number(ctx.state.gain ?? 50)
  return {
    fps: 30,
    hints: ["←/→ tune", "Enter apply"],
    summary: () => \`gain=\${gain}%\`,
    view(frame) {
      const [stage, controls, actions] = split(frame.rect, "rows", [-1, 3, 1], 1)
      drawShader(frame, stage, (x, y, t) => rgb(0.1, gain / 120, 0.4 + 0.2 * Math.sin(x * 0.1 - t)))
      Slider.Root(
        frame,
        { id: "gain", label: "Gain", min: 0, max: 100, step: 5, unit: "%", value: gain, onValueChange: (v) => { gain = v; ctx.setState({ gain }) } },
        (r) => Slider.Track(r, controls),
      )
      Button.Root(
        frame,
        { id: "apply", label: "Apply", variant: "primary", humanOnly: true, onPress: ({ source }) => { if (source !== "agent") ctx.submit("apply", { gain }) } },
        (r) => Button.Trigger(r, actions),
      )
    },
  }
}
\`\`\`

## Activity rail (\`bypane_activity\` / \`bypane activity\`)

\`bypane\` aggregates session work into a folded phase rail (\`Milestones | Files | All\`)
with \`+N -M\` diff chips, branching subagent lanes, \`Space\` to expand groups, \`Enter\` to
open any file in \`bypane\`, and \`n\` to quote any step back to chat.

- **Auto-negotiates hooks vs. agent-pushed:** When \`hooksActive: true\` is returned by
  \`bypane_activity\` or \`bypane_state\`, harness hooks (Claude Code, Codex, \`agy\`,
  OpenCode) are already capturing reads/edits/commands/subagents at 0 tokens — do not
  re-log individual tool calls; only push optional \`phase\` headers or \`note\` callouts.
<!-- failed: dumping raw Read/Edit tool calls from the agent when hooks are active pollutes the activity rail and wastes tokens (2026-12-08); outcome: hooks capture tool ground truth while agent only adds optional semantic phase/note overlays, or pushes coarse milestones on hookless harnesses; n=1 -->
- **On hookless harnesses** (\`hooksActive: false\`, e.g. Pi, DeepSeek, custom harnesses):
  push coarse milestones (\`phase\`, \`milestone\`, \`edit\`, \`test\`, \`git\`, \`subagent\`,
  \`note\`) via \`bypane_activity\` or \`bypane activity\`.
- **Auto-open toggle (persisted across harnesses):** Hooks auto-open the Activity pane once per session on the first file edit, test run, or subagent (staying closed if dismissed with \`q\`). If the user asks not to auto-open Activity by itself (or to re-enable it), call \`bypane_activity({ autoOpen: false })\` (or run \`bypane hooks auto-open off\`) — this persists \`activityAutoDock\` in \`~/.config/bypane/config.json\`.
<!-- failed: writing a chat/memory prompt rule alone cannot stop external harness hooks from auto-opening bypane (2026-12-08); outcome: agent persists activityAutoDock in config.json via MCP or CLI so hooks respect the preference across all harnesses; n=1 -->
- **Explicit open:** Pass \`open: true\` (or \`--open\`) to focus/open the Activity tab on demand.

\`\`\`bash
# Open the live Activity rail (or preview with sample data)
bypane activity
bypane activity --demo

# Push a phase, milestone, or note from any CLI-only harness
bypane activity "Build" --kind phase
bypane activity "Migrated Herdr split ratio" --kind note --detail "Uses (100 - splitRatio)/100"
bypane hooks status
bypane hooks auto-open off   # disable automatic opening on first edit/test/subagent
\`\`\`

## Reading human feedback

When the user drag-highlights a Markdown/code fragment and adds a note (\`n\` → \`Enter\`),
clicks a \`submit\` button, or presses \`s\`, a compact \`[bypane · <Title> (<kind>)]\` block
with \`Quote:\` / \`File: path:start-end\` / \`State:\` / \`Submitted action:\` / \`Note:\` lands
directly in your chat input without duplicating already-transmitted notes. Treat it as
direct user feedback on that exact fragment or state.
`

export interface SkillTarget {
  id: string
  label: string
  path: string
  detected: boolean
  installed: boolean
  managed: boolean
}

function homeDir(overrideHome?: string): string {
  return overrideHome || process.env.HOME || homedir()
}

export function discoverSkillTargets(overrideHome?: string, cwd = process.cwd()): SkillTarget[] {
  const home = homeDir(overrideHome)
  const candidates: { id: string; label: string; root: string; file: string; alwaysShow?: boolean }[] = [
    {
      id: "agents",
      label: "~/.agents/skills/bypane (universal: Codex, Antigravity, OpenCode, Claude)",
      root: join(home, ".agents"),
      file: join(home, ".agents", "skills", "bypane", "SKILL.md"),
      alwaysShow: true,
    },
    {
      id: "claude",
      label: "~/.claude/skills/bypane (Claude Code)",
      root: join(home, ".claude"),
      file: join(home, ".claude", "skills", "bypane", "SKILL.md"),
    },
    {
      id: "codex",
      label: "~/.codex/skills/bypane (Codex)",
      root: join(home, ".codex"),
      file: join(home, ".codex", "skills", "bypane", "SKILL.md"),
    },
    {
      id: "droid",
      label: "~/.factory/skills/bypane (Droid)",
      root: join(home, ".factory"),
      file: join(home, ".factory", "skills", "bypane", "SKILL.md"),
    },
    {
      id: "pi",
      label: "~/.pi/agent/skills/bypane (Pi)",
      root: join(home, ".pi"),
      file: join(home, ".pi", "agent", "skills", "bypane", "SKILL.md"),
    },
    {
      id: "project",
      label: "./.agents/skills/bypane (current project only)",
      root: cwd,
      file: join(cwd, ".agents", "skills", "bypane", "SKILL.md"),
      alwaysShow: true,
    },
  ]

  return candidates.map((c) => {
    const installed = existsSync(c.file)
    let managed = false
    if (installed) {
      try {
        managed = readFileSync(c.file, "utf8").includes(SKILL_MARKER)
      } catch {
        managed = false
      }
    }
    return {
      id: c.id,
      label: c.label,
      path: c.file,
      detected: c.alwaysShow ? c.id === "agents" : existsSync(c.root),
      installed,
      managed,
    }
  })
}

export function formatInstalledSkill(): string {
  // Insert marker right after frontmatter closing "---" so frontmatter stays valid YAML.
  const endFm = BYPANE_SKILL_MD.indexOf("\n---\n", 4)
  if (endFm < 0) return `${SKILL_MARKER}\n\n${BYPANE_SKILL_MD}`
  const splitAt = endFm + 5
  return `${BYPANE_SKILL_MD.slice(0, splitAt)}\n${SKILL_MARKER}\n${BYPANE_SKILL_MD.slice(splitAt)}`
}

export function installSkillTo(filePath: string): { path: string; status: "installed" | "updated" } {
  const existed = existsSync(filePath)
  mkdirSync(dirname(filePath), { recursive: true })
  writeFileSync(filePath, formatInstalledSkill(), "utf8")
  return { path: filePath, status: existed ? "updated" : "installed" }
}

export function removeSkillFrom(
  filePath: string,
  force = false,
): { path: string; status: "removed" | "missing" | "unmanaged" } {
  if (!existsSync(filePath)) return { path: filePath, status: "missing" }
  const content = readFileSync(filePath, "utf8")
  if (!force && !content.includes(SKILL_MARKER)) {
    return { path: filePath, status: "unmanaged" }
  }
  rmSync(dirname(filePath), { recursive: true, force: true })
  return { path: filePath, status: "removed" }
}
