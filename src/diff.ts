import { execFileSync } from "node:child_process"
import { existsSync, readFileSync, realpathSync, statSync } from "node:fs"
import { basename, dirname, relative, resolve } from "node:path"
import type { DiffLine, DiffSurface } from "./types.ts"

export interface ParsedUnifiedDiff {
  lines: DiffLine[]
  added: number
  removed: number
  files: string[]
}

const HUNK_RE = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@(.*)$/

function cleanDiffPath(raw: string): string {
  const trimmed = raw.trim().replace(/^"(.*)"$/, "$1")
  if (trimmed.startsWith("a/") || trimmed.startsWith("b/")) return trimmed.slice(2)
  return trimmed
}

/**
 * Parses standard unified diff output (`git diff` or `diff -u`) into renderable,
 * line-numbered rows suitable for syntax-tinted TUI rendering and drag-to-quote selection.
 */
export function parseUnifiedDiff(raw: string): ParsedUnifiedDiff {
  const lines: DiffLine[] = []
  const files: string[] = []
  const seenFiles = new Set<string>()
  let added = 0
  let removed = 0
  let currentFile: string | undefined
  let sawGitHeaderForFile = false
  let oldPath: string | undefined
  let hunk: { oldRemaining: number; newRemaining: number; oldLine: number; newLine: number } | undefined

  const registerFile = (filePath: string) => {
    currentFile = filePath
    if (filePath && !seenFiles.has(filePath)) {
      seenFiles.add(filePath)
      files.push(filePath)
    }
  }

  const rawLines = raw.replace(/\r\n/g, "\n").split("\n")
  // Drop a single trailing empty line produced by trailing newline.
  if (rawLines.length > 0 && rawLines[rawLines.length - 1] === "") {
    rawLines.pop()
  }

  for (const line of rawLines) {
    if (line.startsWith("diff --git ")) {
      hunk = undefined
      sawGitHeaderForFile = true
      const match = /^diff --git a\/(.+?) b\/(.+)$/.exec(line)
      const filePath = match ? cleanDiffPath(match[2]!) : line.slice("diff --git ".length).trim()
      registerFile(filePath)
      lines.push({ kind: "file", sign: "", text: filePath, filePath })
      continue
    }

    if (
      !hunk &&
      (line.startsWith("index ") ||
        line.startsWith("old mode ") ||
        line.startsWith("new mode ") ||
        line.startsWith("new file mode ") ||
        line.startsWith("deleted file mode ") ||
        line.startsWith("similarity index ") ||
        line.startsWith("rename from ") ||
        line.startsWith("rename to "))
    ) {
      if (line.startsWith("new file mode ")) {
        lines.push({ kind: "meta", sign: "", text: "(new file)", filePath: currentFile })
      } else if (line.startsWith("deleted file mode ")) {
        lines.push({ kind: "meta", sign: "", text: "(deleted file)", filePath: currentFile })
      } else if (line.startsWith("rename to ")) {
        lines.push({ kind: "meta", sign: "", text: line, filePath: currentFile })
      }
      continue
    }

    if (!hunk && line.startsWith("--- ")) {
      const p = cleanDiffPath(line.slice(4).split("\t")[0] ?? "")
      oldPath = p && p !== "/dev/null" ? p : undefined
      if (!sawGitHeaderForFile && p && p !== "/dev/null" && !currentFile) {
        currentFile = p
      }
      continue
    }

    if (!hunk && line.startsWith("+++ ")) {
      const p = cleanDiffPath(line.slice(4).split("\t")[0] ?? "")
      const resolved = p && p !== "/dev/null" ? p : (oldPath ?? currentFile)
      if (resolved && !sawGitHeaderForFile) {
        registerFile(resolved)
        lines.push({ kind: "file", sign: "", text: resolved, filePath: resolved })
      } else if (resolved) {
        registerFile(resolved)
      }
      sawGitHeaderForFile = false
      continue
    }

    if (line.startsWith("Binary files ")) {
      hunk = undefined
      lines.push({ kind: "meta", sign: "", text: line, filePath: currentFile })
      continue
    }

    const header = HUNK_RE.exec(line)
    if (header) {
      const oldRemaining = header[2] === undefined ? 1 : Number(header[2])
      const newRemaining = header[4] === undefined ? 1 : Number(header[4])
      hunk =
        oldRemaining === 0 && newRemaining === 0
          ? undefined
          : { oldRemaining, newRemaining, oldLine: Number(header[1]), newLine: Number(header[3]) }
      lines.push({ kind: "hunk", sign: "", text: line, filePath: currentFile })
      continue
    }

    if (hunk) {
      if (line.startsWith("\\")) {
        lines.push({ kind: "meta", sign: "", text: line, filePath: currentFile })
        continue
      }
      if (line.startsWith("+")) {
        added++
        lines.push({
          kind: "add",
          sign: "+",
          text: line.slice(1).replace(/\t/g, "  "),
          newLine: hunk.newLine++,
          filePath: currentFile,
        })
        hunk.newRemaining--
      } else if (line.startsWith("-")) {
        removed++
        lines.push({
          kind: "del",
          sign: "-",
          text: line.slice(1).replace(/\t/g, "  "),
          oldLine: hunk.oldLine++,
          filePath: currentFile,
        })
        hunk.oldRemaining--
      } else {
        lines.push({
          kind: "ctx",
          sign: " ",
          text: (line.startsWith(" ") ? line.slice(1) : line).replace(/\t/g, "  "),
          oldLine: hunk.oldLine++,
          newLine: hunk.newLine++,
          filePath: currentFile,
        })
        hunk.oldRemaining--
        hunk.newRemaining--
      }
      if (hunk.oldRemaining <= 0 && hunk.newRemaining <= 0) hunk = undefined
    } else if (line.trim()) {
      lines.push({ kind: "meta", sign: "", text: line, filePath: currentFile })
    }
  }

  return { lines, added, removed, files }
}

function runGit(args: string[], cwd: string): { ok: boolean; stdout: string; stderr: string } {
  try {
    const stdout = execFileSync("git", args, {
      cwd,
      encoding: "utf8",
      timeout: 4000,
      maxBuffer: 4 * 1024 * 1024,
      stdio: ["ignore", "pipe", "pipe"],
    })
    return { ok: true, stdout, stderr: "" }
  } catch (err) {
    const e = err as { stdout?: Buffer | string; stderr?: Buffer | string; message?: string }
    return {
      ok: false,
      stdout: typeof e.stdout === "string" ? e.stdout : e.stdout ? e.stdout.toString("utf8") : "",
      stderr:
        typeof e.stderr === "string"
          ? e.stderr
          : e.stderr
            ? e.stderr.toString("utf8")
            : (e.message ?? "git failed"),
    }
  }
}

function syntheticNewFileDiff(absPath: string, displayRel: string): string {
  try {
    const st = statSync(absPath)
    if (!st.isFile() || st.size > 512 * 1024) return ""
    const raw = readFileSync(absPath, "utf8")
    if (raw.includes("\0")) {
      return `diff --git a/${displayRel} b/${displayRel}\nnew file mode 100644\nBinary files /dev/null and b/${displayRel} differ\n`
    }
    const contentLines = raw.replace(/\r\n/g, "\n").split("\n")
    if (contentLines.length > 0 && contentLines[contentLines.length - 1] === "") {
      contentLines.pop()
    }
    const header = [
      `diff --git a/${displayRel} b/${displayRel}`,
      `new file mode 100644`,
      `--- /dev/null`,
      `+++ b/${displayRel}`,
      `@@ -0,0 +1,${contentLines.length} @@ (untracked file)`,
    ]
    for (const l of contentLines) header.push(`+${l}`)
    return `${header.join("\n")}\n`
  } catch {
    return ""
  }
}

export interface GitDiffResult {
  diff: string
  base: string
  path?: string
  error?: string
}

/**
 * Computes a unified diff via `git diff` against `base` (default `HEAD`, or `"staged"` for `--cached`).
 * Falls back cleanly for untracked new files and repos without an initial commit.
 */
export function computeGitDiff(options: { path?: string; base?: string; cwd?: string }): GitDiffResult {
  const baseCwd = options.cwd || process.cwd()
  const absTarget = options.path ? resolve(baseCwd, options.path) : undefined
  const requestedBase = options.base?.trim()
  const isStaged = requestedBase === "staged" || requestedBase === "--cached"
  if (requestedBase?.startsWith("-") && !isStaged) {
    return { diff: "", base: requestedBase, path: absTarget, error: `Invalid diff base "${requestedBase}"` }
  }
  let gitCwd = baseCwd
  if (absTarget && existsSync(absTarget)) {
    try {
      gitCwd = statSync(absTarget).isDirectory() ? absTarget : dirname(absTarget)
    } catch {
      gitCwd = dirname(absTarget)
    }
  } else if (absTarget) {
    const parent = dirname(absTarget)
    if (existsSync(parent)) gitCwd = parent
  }

  const rootRes = runGit(["rev-parse", "--show-toplevel"], gitCwd)
  if (!rootRes.ok) {
    return {
      diff: "",
      base: options.base || "HEAD",
      path: absTarget,
      error: "Not inside a git repository",
    }
  }
  const repoRoot = (() => {
    const raw = rootRes.stdout.trim()
    try {
      return realpathSync(raw)
    } catch {
      return raw
    }
  })()
  const realTarget = (() => {
    if (!absTarget) return undefined
    try {
      return realpathSync(absTarget)
    } catch {
      return absTarget
    }
  })()
  const relPath = realTarget ? relative(repoRoot, realTarget) : undefined
  const pathArgs = relPath && !relPath.startsWith("..") ? ["--", relPath] : []

  const baseLabel = isStaged ? "staged" : requestedBase || "HEAD"

  let res: { ok: boolean; stdout: string; stderr: string }
  if (isStaged) {
    res = runGit(["diff", "--cached", "--no-color", "-U3", ...pathArgs], repoRoot)
  } else if (requestedBase) {
    res = runGit(["diff", "--no-color", "-U3", requestedBase, ...pathArgs], repoRoot)
  } else {
    res = runGit(["diff", "--no-color", "-U3", "HEAD", ...pathArgs], repoRoot)
    if (!res.ok) {
      // Fresh repo with no HEAD commit yet -> diff working tree or staged index.
      res = runGit(["diff", "--no-color", "-U3", ...pathArgs], repoRoot)
    }
  }

  if (!res.ok) {
    return {
      diff: "",
      base: baseLabel,
      path: absTarget,
      error: res.stderr.trim() || "git diff failed",
    }
  }

  let diffText = res.stdout
  if (!diffText.trim() && absTarget && relPath && !relPath.startsWith("..") && !isStaged && existsSync(absTarget)) {
    const untracked = runGit(["ls-files", "--others", "--exclude-standard", "--", relPath], repoRoot)
    if (untracked.ok && untracked.stdout.trim()) {
      diffText = syntheticNewFileDiff(absTarget, relPath)
    }
  }

  return {
    diff: diffText,
    base: baseLabel,
    path: absTarget,
  }
}

export function extractDiffSelectionMeta(
  surface: DiffSurface,
  startRow: number,
  endRow: number,
): { startLine?: number; endLine?: number; filePath?: string } {
  let filePath: string | undefined
  let startLine: number | undefined
  let endLine: number | undefined
  for (let r = Math.max(0, startRow); r <= Math.min(surface.lines.length - 1, endRow); r++) {
    const dl = surface.lines[r]
    if (!dl) continue
    if (!filePath && dl.filePath) filePath = dl.filePath
    const num = dl.newLine ?? dl.oldLine
    if (num !== undefined) {
      if (startLine === undefined) startLine = num
      endLine = num
    }
  }
  return {
    ...(filePath ? { filePath } : surface.path ? { filePath: basename(surface.path) } : {}),
    ...(startLine !== undefined ? { startLine } : {}),
    ...(endLine !== undefined ? { endLine } : {}),
  }
}
