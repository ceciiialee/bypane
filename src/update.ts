import { spawnSync } from "node:child_process"
import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { configPath, loadConfig, saveConfig } from "./config.ts"
import { discoverSkillTargets } from "./skill.ts"

export const PACKAGE_NAME = "@bypane/cli"
export const REGISTRY_LATEST_URL = "https://registry.npmjs.org/@bypane%2fcli/latest"
export const UPDATE_CHECK_TTL_MS = 24 * 60 * 60 * 1000

export interface UpdateCache {
  checkedAt: number
  latest: string
}

export interface UpdateInfo {
  current: string
  latest: string
  updateAvailable: boolean
  checkedAt: number
  fromCache: boolean
  command: string
}

export interface InstallMethod {
  kind: "npm" | "pnpm" | "bun" | "yarn" | "npx" | "git"
  resolvedPath: string
  repoRoot?: string
  cmd?: string
  args?: string[]
  displayCommand: string
}

let cachedPkgVersion: string | undefined

export function readCurrentVersion(): string {
  if (cachedPkgVersion) return cachedPkgVersion
  try {
    const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as {
      version?: string
    }
    if (typeof pkg.version === "string" && pkg.version.trim()) {
      cachedPkgVersion = pkg.version.trim()
      return cachedPkgVersion
    }
  } catch {
    // Fall back below.
  }
  return "0.7.0"
}

interface ParsedSemver {
  major: number
  minor: number
  patch: number
  prerelease: string | null
}

function parseSemver(raw: string): ParsedSemver | null {
  const cleaned = raw.trim().replace(/^v/i, "")
  const match = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+.*)?$/.exec(cleaned)
  if (!match) return null
  return {
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: Number(match[3]),
    prerelease: match[4] ?? null,
  }
}

export function compareSemver(a: string, b: string): number {
  const pa = parseSemver(a)
  const pb = parseSemver(b)
  if (!pa || !pb) return 0
  if (pa.major !== pb.major) return pa.major > pb.major ? 1 : -1
  if (pa.minor !== pb.minor) return pa.minor > pb.minor ? 1 : -1
  if (pa.patch !== pb.patch) return pa.patch > pb.patch ? 1 : -1
  if (pa.prerelease === pb.prerelease) return 0
  if (pa.prerelease === null) return 1
  if (pb.prerelease === null) return -1
  return pa.prerelease > pb.prerelease ? 1 : -1
}

export function isNewerVersion(current: string, latest: string): boolean {
  const cur = parseSemver(current)
  const next = parseSemver(latest)
  if (!cur || !next) return false
  // Do not nag stable users about prerelease builds.
  if (next.prerelease !== null && cur.prerelease === null) return false
  return compareSemver(latest, current) > 0
}

export function updateCachePath(overrideHome?: string): string {
  return join(dirname(configPath(overrideHome)), "update-check.json")
}

export function readUpdateCache(overrideHome?: string): UpdateCache | null {
  const path = updateCachePath(overrideHome)
  if (!existsSync(path)) return null
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8")) as Partial<UpdateCache>
    if (typeof parsed.checkedAt === "number" && typeof parsed.latest === "string" && parseSemver(parsed.latest)) {
      return { checkedAt: parsed.checkedAt, latest: parsed.latest }
    }
  } catch {
    // Ignore corrupt cache.
  }
  return null
}

export function writeUpdateCache(cache: UpdateCache, overrideHome?: string): void {
  try {
    const path = updateCachePath(overrideHome)
    mkdirSync(dirname(path), { recursive: true })
    writeFileSync(path, `${JSON.stringify(cache, null, 2)}\n`, "utf8")
  } catch {
    // Cache writes are best-effort.
  }
}

export function isUpdateCheckDisabled(
  overrideHome?: string,
  options?: { allowInTests?: boolean },
): boolean {
  if (
    process.env.BYPANE_NO_UPDATE_CHECK === "1" ||
    process.env.BYPANE_NO_UPDATE_CHECK === "true" ||
    process.env.NO_UPDATE_NOTIFIER === "1" ||
    process.env.NO_UPDATE_NOTIFIER === "true" ||
    process.env.CI === "1" ||
    process.env.CI === "true" ||
    (!options?.allowInTests && Boolean(process.env.NODE_TEST_CONTEXT))
  ) {
    return true
  }
  return !loadConfig(overrideHome).checkUpdates
}

export function detectInstallMethod(scriptPath?: string): InstallMethod {
  const candidate = scriptPath || process.argv[1] || fileURLToPath(import.meta.url)
  let resolvedPath: string
  try {
    resolvedPath = realpathSync(candidate)
  } catch {
    resolvedPath = resolve(candidate)
  }
  const norm = resolvedPath.replace(/\\/g, "/")

  // Detect local git checkout (e.g. `npm link` or running `node dist/cli.js` from repo) so we never clobber a dev setup.
  let dir = dirname(resolvedPath)
  for (let i = 0; i < 4; i++) {
    if (existsSync(join(dir, ".git"))) {
      return {
        kind: "git",
        resolvedPath,
        repoRoot: dir,
        displayCommand: "git pull && npm run build",
      }
    }
    const parent = dirname(dir)
    if (parent === dir) break
    dir = parent
  }

  if (norm.includes("/_npx/")) {
    return {
      kind: "npx",
      resolvedPath,
      cmd: "npm",
      args: ["install", "-g", `${PACKAGE_NAME}@latest`],
      displayCommand: `npx ${PACKAGE_NAME}@latest`,
    }
  }
  if (norm.includes("/.bun/")) {
    return {
      kind: "bun",
      resolvedPath,
      cmd: "bun",
      args: ["add", "-g", `${PACKAGE_NAME}@latest`],
      displayCommand: `bun add -g ${PACKAGE_NAME}@latest`,
    }
  }
  if (norm.includes("/pnpm/") || norm.includes("/.pnpm")) {
    return {
      kind: "pnpm",
      resolvedPath,
      cmd: "pnpm",
      args: ["add", "-g", `${PACKAGE_NAME}@latest`],
      displayCommand: `pnpm add -g ${PACKAGE_NAME}@latest`,
    }
  }
  if (norm.includes("/.yarn/") || norm.includes("/yarn/global/")) {
    return {
      kind: "yarn",
      resolvedPath,
      cmd: "yarn",
      args: ["global", "add", `${PACKAGE_NAME}@latest`],
      displayCommand: `yarn global add ${PACKAGE_NAME}@latest`,
    }
  }
  return {
    kind: "npm",
    resolvedPath,
    cmd: "npm",
    args: ["install", "-g", `${PACKAGE_NAME}@latest`],
    displayCommand: `npm install -g ${PACKAGE_NAME}@latest`,
  }
}

/**
 * Synchronous, zero-I/O-network lookup of any cached newer version.
 * Safe to call at TUI startup, in `bypane status`, and in MCP `bypane_list`.
 */
export function getCachedUpdateInfo(options?: {
  overrideHome?: string
  currentVersion?: string
  ignoreDisabled?: boolean
}): UpdateInfo | null {
  if (!options?.ignoreDisabled && isUpdateCheckDisabled(options?.overrideHome)) {
    return null
  }
  const cache = readUpdateCache(options?.overrideHome)
  if (!cache) return null
  const current = options?.currentVersion ?? readCurrentVersion()
  return {
    current,
    latest: cache.latest,
    updateAvailable: isNewerVersion(current, cache.latest),
    checkedAt: cache.checkedAt,
    fromCache: true,
    command: "bypane update",
  }
}

export async function fetchLatestVersion(options?: {
  timeoutMs?: number
  fetchImpl?: typeof fetch
}): Promise<string | null> {
  const fetchFn = options?.fetchImpl ?? globalThis.fetch
  if (typeof fetchFn !== "function") return null
  const ac = new AbortController()
  const timer = setTimeout(() => ac.abort(), options?.timeoutMs ?? 2000)
  timer.unref?.()
  try {
    const res = await fetchFn(REGISTRY_LATEST_URL, {
      headers: { Accept: "application/vnd.npm.install-v1+json, application/json" },
      signal: ac.signal,
    })
    if (!res.ok) return null
    const data = (await res.json()) as { version?: unknown }
    if (typeof data.version === "string" && parseSemver(data.version)) {
      return data.version.trim()
    }
    return null
  } catch {
    return null
  } finally {
    clearTimeout(timer)
  }
}

export async function checkForUpdate(options?: {
  force?: boolean
  overrideHome?: string
  currentVersion?: string
  timeoutMs?: number
  now?: number
  fetchImpl?: typeof fetch
}): Promise<UpdateInfo | null> {
  const now = options?.now ?? Date.now()
  const current = options?.currentVersion ?? readCurrentVersion()
  if (!options?.force && isUpdateCheckDisabled(options?.overrideHome, { allowInTests: Boolean(options?.fetchImpl) })) {
    return null
  }

  const cached = readUpdateCache(options?.overrideHome)
  if (!options?.force && cached && now - cached.checkedAt < UPDATE_CHECK_TTL_MS) {
    return {
      current,
      latest: cached.latest,
      updateAvailable: isNewerVersion(current, cached.latest),
      checkedAt: cached.checkedAt,
      fromCache: true,
      command: "bypane update",
    }
  }

  const latest = await fetchLatestVersion({
    timeoutMs: options?.timeoutMs ?? 2000,
    fetchImpl: options?.fetchImpl,
  })
  if (!latest) {
    if (cached) {
      return {
        current,
        latest: cached.latest,
        updateAvailable: isNewerVersion(current, cached.latest),
        checkedAt: cached.checkedAt,
        fromCache: true,
        command: "bypane update",
      }
    }
    return null
  }

  writeUpdateCache({ checkedAt: now, latest }, options?.overrideHome)
  return {
    current,
    latest,
    updateAvailable: isNewerVersion(current, latest),
    checkedAt: now,
    fromCache: false,
    command: "bypane update",
  }
}

export interface RunUpdateOptions {
  overrideHome?: string
  scriptPath?: string
  currentVersion?: string
  fetchImpl?: typeof fetch
  execSyncFn?: typeof spawnSync
}

export async function runUpdateCommand(
  flags: Record<string, string | boolean | string[]>,
  options: RunUpdateOptions = {},
): Promise<number> {
  if (flags.disable || flags.off) {
    const cfg = loadConfig(options.overrideHome)
    cfg.checkUpdates = false
    const saved = saveConfig(cfg, options.overrideHome)
    process.stdout.write(`bypane update checks: off (${saved})\n`)
    return 0
  }
  if (flags.enable || flags.on) {
    const cfg = loadConfig(options.overrideHome)
    cfg.checkUpdates = true
    const saved = saveConfig(cfg, options.overrideHome)
    process.stdout.write(`bypane update checks: on (${saved})\n`)
    return 0
  }

  const current = options.currentVersion ?? readCurrentVersion()
  const method = detectInstallMethod(options.scriptPath)
  const info = await checkForUpdate({
    force: true,
    overrideHome: options.overrideHome,
    currentVersion: current,
    timeoutMs: 5000,
    fetchImpl: options.fetchImpl,
  })

  if (flags.check) {
    if (!info) {
      if (flags.json) {
        process.stdout.write(`${JSON.stringify({ current, error: "Could not reach npm registry" }, null, 2)}\n`)
      } else {
        process.stderr.write(`bypane ${current} — could not reach npm registry to check for updates.\n`)
      }
      return 1
    }
    if (flags.json) {
      process.stdout.write(
        `${JSON.stringify({ ...info, installMethod: method.kind, updateCommand: method.displayCommand }, null, 2)}\n`,
      )
      return 0
    }
    if (info.updateAvailable) {
      process.stdout.write(
        `Update available: ${PACKAGE_NAME} ${info.current} → ${info.latest}\n` +
          `Run \`bypane update\` (or \`${method.displayCommand}\`).\n`,
      )
    } else {
      process.stdout.write(`${PACKAGE_NAME} ${info.current} is up to date (latest: ${info.latest}).\n`)
    }
    return 0
  }

  if (info && !info.updateAvailable && !flags.force) {
    process.stdout.write(`${PACKAGE_NAME} ${info.current} is already up to date (latest: ${info.latest}).\n`)
    return 0
  }

  const forceGlobal = Boolean(flags.global)
  if (method.kind === "git" && !forceGlobal) {
    process.stdout.write(
      `bypane is running from a local git checkout (${method.repoRoot}).\n` +
        `Update with:\n  cd ${method.repoRoot} && git pull && npm run build\n` +
        `Or pass \`bypane update --global\` to install ${PACKAGE_NAME}@latest globally with npm.\n`,
    )
    return 0
  }
  if (method.kind === "npx" && !forceGlobal) {
    process.stdout.write(
      `bypane is running from an ephemeral npx cache.\n` +
        `Run \`npx ${PACKAGE_NAME}@latest\` directly, or \`bypane update --global\` to install globally.\n`,
    )
    return 0
  }

  const cmd = forceGlobal ? "npm" : (method.cmd ?? "npm")
  const args = forceGlobal ? ["install", "-g", `${PACKAGE_NAME}@latest`] : (method.args ?? ["install", "-g", `${PACKAGE_NAME}@latest`])
  const targetLabel = info?.latest ?? "latest"
  process.stdout.write(`Updating ${PACKAGE_NAME} (${current} → ${targetLabel}) via \`${cmd} ${args.join(" ")}\`...\n`)

  const runner = options.execSyncFn ?? spawnSync
  const res = runner(cmd, args, { stdio: "inherit" })
  if (res.error || res.status !== 0) {
    process.stderr.write(
      `Update failed (${res.error ? res.error.message : `exit ${res.status}`}). Try running \`${cmd} ${args.join(" ")}\` directly.\n`,
    )
    return 1
  }

  if (info?.latest) {
    writeUpdateCache({ checkedAt: Date.now(), latest: info.latest }, options.overrideHome)
  }

  // Refresh any already-installed managed skill copies using the newly installed `bypane` binary.
  const hasManagedSkill = discoverSkillTargets(options.overrideHome).some((t) => t.installed && t.managed)
  if (hasManagedSkill) {
    const skillRes = runner("bypane", ["skill", "setup"], { stdio: "inherit" })
    if (skillRes.status === 0) {
      process.stdout.write("Synced installed bypane agent skills.\n")
    }
  }

  process.stdout.write(
    `\nUpdated ${PACKAGE_NAME}${info?.latest ? ` to ${info.latest}` : ""}. Restart any open bypane pane (press 'q', then reopen) to load the new version.\n`,
  )
  return 0
}
