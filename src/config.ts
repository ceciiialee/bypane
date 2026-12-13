import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { homedir } from "node:os"
import { dirname, join } from "node:path"

export type SplitDirection = "right" | "left" | "below" | "above"

export interface BypaneConfig {
  autoDock: boolean
  activityAutoDock: boolean
  checkUpdates: boolean
  splitDirection: SplitDirection
  splitRatio: number
}

export const DEFAULT_CONFIG: BypaneConfig = {
  autoDock: true,
  activityAutoDock: true,
  checkUpdates: true,
  splitDirection: "right",
  splitRatio: 44,
}

export function configPath(overrideHome?: string): string {
  const xdg = !overrideHome ? process.env.XDG_CONFIG_HOME : undefined
  const base = xdg || join(overrideHome || process.env.HOME || homedir(), ".config")
  return join(base, "bypane", "config.json")
}

export function loadConfig(overrideHome?: string): BypaneConfig {
  const path = configPath(overrideHome)
  if (!existsSync(path)) return { ...DEFAULT_CONFIG }
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8")) as Partial<BypaneConfig>
    const dir = parsed.splitDirection
    const validDir: SplitDirection =
      dir === "right" || dir === "left" || dir === "below" || dir === "above"
        ? dir
        : DEFAULT_CONFIG.splitDirection
    const ratio =
      typeof parsed.splitRatio === "number" && parsed.splitRatio >= 20 && parsed.splitRatio <= 80
        ? Math.round(parsed.splitRatio)
        : DEFAULT_CONFIG.splitRatio
    return {
      autoDock: typeof parsed.autoDock === "boolean" ? parsed.autoDock : DEFAULT_CONFIG.autoDock,
      activityAutoDock:
        typeof parsed.activityAutoDock === "boolean"
          ? parsed.activityAutoDock
          : DEFAULT_CONFIG.activityAutoDock,
      checkUpdates:
        typeof parsed.checkUpdates === "boolean"
          ? parsed.checkUpdates
          : DEFAULT_CONFIG.checkUpdates,
      splitDirection: validDir,
      splitRatio: ratio,
    }
  } catch {
    return { ...DEFAULT_CONFIG }
  }
}

export function saveConfig(config: BypaneConfig, overrideHome?: string): string {
  const path = configPath(overrideHome)
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, `${JSON.stringify(config, null, 2)}\n`, "utf8")
  return path
}
