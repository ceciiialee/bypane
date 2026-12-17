import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"
import { createTestApp } from "tui"
import { parseUnifiedDiff } from "../src/diff.ts"
import { WorkspaceStore } from "../src/state.ts"
import type { DiffSurface, PresentDiffInput } from "../src/types.ts"
import { bypaneTheme, createBypaneUi } from "../src/ui.ts"

// Keep tests hermetic when run inside a real Ghostty or Rex: never probe or split the developer's terminal.
process.env.BYPANE_GHOSTTY = "0"
process.env.BYPANE_ACTIVITY_AUTODOCK = "0"

function git(cwd: string, args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] })
}

function makeRepo(): string {
  const dir = mkdtempSync(join(tmpdir(), "bypane-upstream-repo-"))
  git(dir, ["init", "-q"])
  return dir
}

function presentDiff(store: WorkspaceStore, input: Omit<PresentDiffInput, "kind">): DiffSurface {
  const surface = store.present({ ...input, kind: "diff" as const })
  assert.equal(surface.kind, "diff")
  return surface as DiffSurface
}

test("Diff base values are passed to git as revisions, never as options, and never write output files", () => {
  const repo = makeRepo()
  const outDir = mkdtempSync(join(tmpdir(), "bypane-upstream-out-"))
  try {
    const file = join(repo, "file.txt")
    writeFileSync(file, "one\n")
    git(repo, ["add", "file.txt"])
    writeFileSync(file, "two\n")

    const sentinel = join(outDir, "sentinel.txt")
    writeFileSync(sentinel, "sentinel\n")
    const injected = presentDiff(new WorkspaceStore("test-diff-option-injection"), {
      path: file,
      base: `--output=${sentinel}`,
    })
    assert.ok(injected.error, "option-like base must surface as diff.error")
    assert.equal(readFileSync(sentinel, "utf8"), "sentinel\n", "option-like base must not overwrite existing files")

    const created = join(outDir, "created.txt")
    const spaced = presentDiff(new WorkspaceStore("test-diff-whitespace-injection"), {
      path: file,
      base: `HEAD --output=${created}`,
    })
    assert.ok(spaced.error, "whitespace-containing option-like base must surface as diff.error")
    assert.equal(existsSync(created), false, "option-like base must not create new files")
  } finally {
    rmSync(repo, { recursive: true, force: true })
    rmSync(outDir, { recursive: true, force: true })
  }
})

test("Diff base staged and --cached compare the index against the file without touching worktree edits", () => {
  const repo = makeRepo()
  try {
    const file = join(repo, "file.txt")
    writeFileSync(file, "one\n")
    git(repo, ["add", "file.txt"])
    writeFileSync(file, "two\n")
    git(repo, ["add", "file.txt"])
    writeFileSync(file, "three\n")

    for (const base of ["staged", "--cached"]) {
      const surface = presentDiff(new WorkspaceStore(`test-diff-${base}`), { path: file, base })
      assert.equal(surface.error, undefined, `base ${base} must be a valid diff`)
      assert.ok(surface.diff.includes("+two"), `base ${base} must include the staged content`)
      assert.ok(!surface.diff.includes("+three"), `base ${base} must ignore unstaged worktree edits`)
      assert.equal(surface.added, 1)
    }
  } finally {
    rmSync(repo, { recursive: true, force: true })
  }
})

test("Diff without base falls back to the working tree on an unborn HEAD", () => {
  const repo = makeRepo()
  try {
    const file = join(repo, "file.txt")
    writeFileSync(file, "one\n")
    git(repo, ["add", "file.txt"])
    writeFileSync(file, "two\n")

    const surface = presentDiff(new WorkspaceStore("test-diff-unborn-head"), { path: file })
    assert.equal(surface.error, undefined)
    assert.ok(surface.diff.includes("-one"))
    assert.ok(surface.diff.includes("+two"))
    assert.equal(surface.added, 1)
    assert.equal(surface.removed, 1)
  } finally {
    rmSync(repo, { recursive: true, force: true })
  }
})

const RAW_MULTI_FILE_DIFF = [
  "--- a/src/alpha.ts\t2026-01-01 00:00:00",
  "+++ b/src/alpha.ts\t2026-01-01 00:00:01",
  "@@ -1,3 +1,3 @@",
  " const a = 1",
  "-const b = 2",
  "+const b = 3",
  " const c = 4",
  "@@ -10 +10 @@",
  "-old tail",
  "\\ No newline at end of file",
  "+new tail",
  "\\ No newline at end of file",
  "--- a/src/beta.ts",
  "+++ b/src/beta.ts",
  "@@ -2,2 +2,3 @@ function f() {",
  " keep",
  "--- stale marker kept",
  "+++ inserted plus marker",
  "+extra",
  "--- a/src/gone.ts",
  "+++ /dev/null",
  "@@ -1,2 +0,0 @@",
  "-first line",
  "-second line",
  "--- /dev/null",
  "+++ b/src/new.ts",
  "@@ -0,0 +1 @@",
  "+created",
  "",
].join("\n")

test("Raw multi-file unified diff reports every file, every hunk line, and correct totals", () => {
  const parsed = parseUnifiedDiff(RAW_MULTI_FILE_DIFF)

  assert.deepEqual(parsed.files, ["src/alpha.ts", "src/beta.ts", "src/gone.ts", "src/new.ts"])
  assert.equal(parsed.added, 5)
  assert.equal(parsed.removed, 5)

  const countsFor = (filePath: string) => {
    const rows = parsed.lines.filter((l) => l.filePath === filePath)
    return {
      added: rows.filter((l) => l.kind === "add").length,
      removed: rows.filter((l) => l.kind === "del").length,
    }
  }
  assert.deepEqual(countsFor("src/alpha.ts"), { added: 2, removed: 2 })
  assert.deepEqual(countsFor("src/beta.ts"), { added: 2, removed: 1 })
  assert.deepEqual(countsFor("src/gone.ts"), { added: 0, removed: 2 })
  assert.deepEqual(countsFor("src/new.ts"), { added: 1, removed: 0 })

  const betaDel = parsed.lines.find((l) => l.kind === "del" && l.filePath === "src/beta.ts")
  assert.equal(betaDel?.text, "-- stale marker kept")
  assert.equal(betaDel?.oldLine, 3)

  const betaAdds = parsed.lines.filter((l) => l.kind === "add" && l.filePath === "src/beta.ts")
  assert.deepEqual(
    betaAdds.map((l) => [l.text, l.newLine]),
    [
      ["++ inserted plus marker", 3],
      ["extra", 4],
    ],
  )

  const alphaTail = parsed.lines.filter((l) => l.kind === "add" && l.filePath === "src/alpha.ts")
  assert.equal(alphaTail.find((l) => l.text === "new tail")?.newLine, 10)

  const newAdd = parsed.lines.find((l) => l.kind === "add" && l.filePath === "src/new.ts")
  assert.equal(newAdd?.newLine, 1)
  assert.equal(newAdd?.text, "created")

  const gonePaths = parsed.lines.filter((l) => l.filePath === "src/gone.ts").map((l) => l.filePath)
  assert.ok(gonePaths.length > 0 && gonePaths.every((p) => p === "src/gone.ts"))

  const noNewlineMarkers = parsed.lines.filter((l) => l.text === "\\ No newline at end of file")
  assert.equal(noNewlineMarkers.length, 2)
  assert.ok(noNewlineMarkers.every((l) => l.filePath === "src/alpha.ts"))
})

function markdownOf(store: WorkspaceStore, id: string) {
  const surface = store.get(id)
  assert.ok(surface && surface.kind === "markdown")
  return surface
}

const CHECKLIST_CONTENT = "# Plan\n- [ ] Write migration\n- [ ] Update docs\n"

test("Checklist toggle is sent with a queued note after the markdown is republished", () => {
  const store = new WorkspaceStore("test-upstream-checklist-dirty")
  const origin = { mux: "rex" as const, paneId: "block:test-origin" }
  store.present({ id: "plan", kind: "markdown", title: "Plan", content: CHECKLIST_CONTENT, origin })

  const sent: string[] = []
  const ui = createBypaneUi(store, "/tmp/test.sock", {
    onSendFeedback: (_s, summary) => {
      sent.push(summary)
      return { ok: true, via: "mock-rex" }
    },
  })
  const app = createTestApp({ columns: 80, rows: 24, theme: bypaneTheme, view: ui.view, keys: ui.keys })

  assert.equal(store.updateChecklist("plan", ["0"]), true)
  store.addNote("plan", "Ready for review")
  store.present({ id: "plan", kind: "markdown", title: "Plan", content: CHECKLIST_CONTENT, origin })
  store.present({ id: "plan", kind: "markdown", title: "Plan", content: CHECKLIST_CONTENT, origin })

  assert.equal(markdownOf(store, "plan").checklist[0]?.checked, true, "human toggle must survive republish")

  app.press("s")
  assert.equal(sent.length, 1)
  assert.ok(sent[0]!.includes("Checked (1): Write migration"), sent[0])
  assert.ok(sent[0]!.includes("Ready for review"), sent[0])
  assert.ok(markdownOf(store, "plan").notes[0]?.sentAt !== undefined)
})

test("Checklist already sent does not reappear alongside a new note after refresh", () => {
  const store = new WorkspaceStore("test-upstream-checklist-sent")
  const origin = { mux: "rex" as const, paneId: "block:test-origin" }
  store.present({ id: "plan", kind: "markdown", title: "Plan", content: CHECKLIST_CONTENT, origin })

  const sent: string[] = []
  const ui = createBypaneUi(store, "/tmp/test.sock", {
    onSendFeedback: (_s, summary) => {
      sent.push(summary)
      return { ok: true, via: "mock-rex" }
    },
  })
  const app = createTestApp({ columns: 80, rows: 24, theme: bypaneTheme, view: ui.view, keys: ui.keys })

  store.updateChecklist("plan", ["0"])
  store.addNote("plan", "First note")
  store.present({ id: "plan", kind: "markdown", title: "Plan", content: CHECKLIST_CONTENT, origin })
  app.press("s")
  assert.equal(sent.length, 1)
  assert.ok(sent[0]!.includes("Checked (1): Write migration"), sent[0])

  store.present({ id: "plan", kind: "markdown", title: "Plan", content: CHECKLIST_CONTENT, origin })
  store.addNote("plan", "Second note")
  store.present({ id: "plan", kind: "markdown", title: "Plan", content: CHECKLIST_CONTENT, origin })
  app.press("s")
  assert.equal(sent.length, 2)
  assert.ok(sent[1]!.includes("Second note"), sent[1])
  assert.ok(!sent[1]!.includes("Checked ("), sent[1])
  assert.ok(!sent[1]!.includes("First note"), sent[1])
})

test("resetChecklist clears a preserved human checklist edit before the next send", () => {
  const store = new WorkspaceStore("test-upstream-checklist-reset")
  const origin = { mux: "rex" as const, paneId: "block:test-origin" }
  store.present({ id: "plan", kind: "markdown", title: "Plan", content: CHECKLIST_CONTENT, origin })

  const sent: string[] = []
  const ui = createBypaneUi(store, "/tmp/test.sock", {
    onSendFeedback: (_s, summary) => {
      sent.push(summary)
      return { ok: true, via: "mock-rex" }
    },
  })
  const app = createTestApp({ columns: 80, rows: 24, theme: bypaneTheme, view: ui.view, keys: ui.keys })

  store.updateChecklist("plan", ["0"])
  store.present({ id: "plan", kind: "markdown", title: "Plan", content: CHECKLIST_CONTENT, origin, resetChecklist: true })
  assert.equal(markdownOf(store, "plan").checklist.filter((c) => c.checked).length, 0)
  assert.ok(!markdownOf(store, "plan").content.includes("- [x] Write migration"))

  store.addNote("plan", "After reset")
  app.press("s")
  assert.equal(sent.length, 1)
  assert.ok(sent[0]!.includes("After reset"), sent[0])
  assert.ok(!sent[0]!.includes("Checked ("), sent[0])
})
