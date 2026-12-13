/**
 * Custom bypane app example: Spring Studio
 *
 * Uses the full `tui` SDK (`drawShader`, `createCanvas`, `drawCanvas`, `drawBox`, `split`, `rgb`)
 * combined with `bypane/primitives` (`Slider`, `Button`) inside an isolated companion worker.
 *
 * Run live beside your agent:
 *   bypane app examples/spring-studio.ts --id spring --title "Spring Studio"
 */
import { createCanvas, drawBox, drawCanvas, drawShader, inset, paint, rgb, split, text, truncate } from "tui"
import { Button, Slider } from "bypane/primitives"

interface SpringAppContext {
  state: Record<string, unknown>
  setState: (patch: Record<string, unknown>) => void
  submit: (action: string, patch?: Record<string, unknown>) => void
  toast: (text: string, tone?: "info" | "success" | "error") => void
  onState: (fn: (next: Record<string, unknown>) => void) => () => void
}

interface SpringSample {
  points: number[]
  overshootPct: number
  settleMs: number
  zeta: number
  feel: string
}

function simulateSpring(stiffness: number, damping: number, mass: number, durationSec = 1.4, steps = 140): SpringSample {
  const dt = durationSec / steps
  let x = 0
  let v = 0
  let maxX = 0
  let settleIdx = steps
  const points: number[] = []

  for (let i = 0; i <= steps; i++) {
    points.push(x)
    if (x > maxX) maxX = x
    if (Math.abs(1 - x) > 0.008 || Math.abs(v) > 0.04) {
      settleIdx = i
    }
    const acc = (-stiffness * (x - 1) - damping * v) / Math.max(0.1, mass)
    v += acc * dt
    x += v * dt
  }

  const zeta = damping / (2 * Math.sqrt(Math.max(1, stiffness * mass)))
  const overshootPct = Math.max(0, Math.round((maxX - 1) * 100))
  const settleMs = Math.round(settleIdx * dt * 1000)
  const feel = zeta < 0.72 ? "Bouncy" : zeta < 0.96 ? "Snappy" : zeta <= 1.08 ? "Critical" : "Smooth"
  return { points, overshootPct, settleMs, zeta, feel }
}

export default function createSpringStudio(ctx: SpringAppContext) {
  let stiffness = Number(ctx.state.stiffness ?? 260)
  let damping = Number(ctx.state.damping ?? 20)
  let mass = Number(ctx.state.mass ?? 1)
  let preset = String(ctx.state.preset ?? "custom")

  // Live animated spring particle (0 <-> 1)
  let target = 1
  let pos = 0
  let vel = 0
  let elapsed = 0
  let stageRect = { x: 0, y: 0, columns: 0, rows: 0 }

  const curveCanvas = createCanvas("braille")
  let sim = simulateSpring(stiffness, damping, mass)

  function syncState(retrigger = false): void {
    sim = simulateSpring(stiffness, damping, mass)
    if (retrigger) {
      pos = 0
      vel = 0
      target = 1
      elapsed = 0
    }
    ctx.setState({
      stiffness,
      damping,
      mass: Math.round(mass * 10) / 10,
      zeta: Math.round(sim.zeta * 100) / 100,
      overshootPct: sim.overshootPct,
      settleMs: sim.settleMs,
      feel: sim.feel,
      preset,
    })
  }

  function fireImpulse(): void {
    target = target > 0.5 ? 0 : 1
    elapsed = 0
  }

  function applyPreset(name: string, k: number, d: number, m: number): void {
    preset = name
    stiffness = k
    damping = d
    mass = m
    syncState(true)
    ctx.toast(`Loaded ${name} spring (k=${k}, d=${d}, m=${m})`, "info")
  }

  ctx.onState((next) => {
    let changed = false
    if (typeof next.stiffness === "number" && next.stiffness !== stiffness) {
      stiffness = Math.max(40, Math.min(600, next.stiffness))
      changed = true
    }
    if (typeof next.damping === "number" && next.damping !== damping) {
      damping = Math.max(4, Math.min(60, next.damping))
      changed = true
    }
    if (typeof next.mass === "number" && next.mass !== mass) {
      mass = Math.max(0.4, Math.min(3, next.mass))
      changed = true
    }
    if (changed) {
      sim = simulateSpring(stiffness, damping, mass)
      pos = 0
      vel = 0
      target = 1
      elapsed = 0
    }
  })

  syncState(false)

  return {
    fps: 30,
    hints: ["Space bounce", "←/→ tune"],
    summary() {
      return `stiffness=${stiffness}, damping=${damping}, mass=${mass.toFixed(1)} (${sim.feel}, ${sim.settleMs}ms)`
    },
    view(frame: import("tui").Frame) {
      // Advance real spring physics using frame.delta
      const dtSec = Math.min(0.05, Math.max(0.001, (frame.delta || 33) / 1000))
      const subSteps = 3
      const subDt = dtSec / subSteps
      for (let i = 0; i < subSteps; i++) {
        const acc = (-stiffness * (pos - target) - damping * vel) / Math.max(0.1, mass)
        vel += acc * subDt
        pos += vel * subDt
      }
      elapsed += dtSec

      const pad = inset(frame.rect, [0, 1])
      if (pad.rows < 12 || pad.columns < 28) {
        text(frame, pad.x, pad.y, `Spring k=${stiffness} d=${damping} m=${mass.toFixed(1)}`, frame.theme.heading, pad)
        return
      }

      const [kpiRow, visualRow, controlsBox, actionRow] = split(pad, "rows", [4, -1, 8, 1], 1)

      // 1. Top KPI strip
      if (kpiRow && kpiRow.rows >= 3) {
        const [k1, k2, k3] = split(kpiRow, "columns", [-1, -1, -1], 1)
        if (k1) {
          const inner = inset(drawBox(frame.cells, k1, { title: "Feel · ζ", style: frame.styles.style(frame.theme.border) }), [0, 1])
          text(frame, inner.x, inner.y, truncate(`${sim.feel} (${sim.zeta.toFixed(2)})`, inner.columns), sim.zeta < 0.72 ? { fg: 3, bold: true } : frame.theme.primary, inner)
          if (inner.rows >= 2) text(frame, inner.x, inner.y + 1, truncate(`k${stiffness} d${damping} m${mass.toFixed(1)}`, inner.columns), frame.theme.muted, inner)
        }
        if (k2) {
          const inner = inset(drawBox(frame.cells, k2, { title: "Overshoot", style: frame.styles.style(frame.theme.border) }), [0, 1])
          text(frame, inner.x, inner.y, `${sim.overshootPct}%`, sim.overshootPct > 25 ? frame.theme.destructive : frame.theme.success, inner)
          if (inner.rows >= 2) text(frame, inner.x, inner.y + 1, truncate(sim.overshootPct === 0 ? "no bounce" : "above target", inner.columns), frame.theme.muted, inner)
        }
        if (k3) {
          const inner = inset(drawBox(frame.cells, k3, { title: "Settle Time", style: frame.styles.style(frame.theme.border) }), [0, 1])
          text(frame, inner.x, inner.y, `${sim.settleMs} ms`, frame.theme.code, inner)
          if (inner.rows >= 2) text(frame, inner.x, inner.y + 1, truncate("to within 0.8%", inner.columns), frame.theme.muted, inner)
        }
      }

      // 2. Custom `tui` visualizations: Animated Shader Stage + Braille Response Curve
      if (visualRow && visualRow.rows >= 5) {
        const [stageBox, curveBox] = split(visualRow, "columns", [-1, -1], 1)

        if (stageBox && stageBox.columns >= 14) {
          const inner = drawBox(frame.cells, stageBox, {
            title: "Motion Stage (click)",
            style: frame.styles.style(frame.theme.border),
          })
          stageRect = inner
          if (inner.rows >= 3 && inner.columns >= 8) {
            // Subtle animated ambient shader field synced with the moving spring puck!
            const normPuck = Math.max(-0.2, Math.min(1.2, pos))
            const puckPx = inner.columns * (0.12 + normPuck * 0.76)
            const puckPy = inner.rows
            drawShader(frame, inner, (x, y, t) => {
              const dx = (x - puckPx) / Math.max(4, inner.columns * 0.28)
              const dy = (y - puckPy) / Math.max(3, inner.rows * 0.8)
              const dist = Math.sqrt(dx * dx + dy * dy)
              const glow = Math.exp(-dist * dist * 1.45)
              const wave = 0.5 + 0.5 * Math.sin(x * 0.14 - t * 2.2)
              const r = 0.06 + glow * 0.36 + wave * 0.03
              const g = 0.08 + glow * 0.44 + (sim.zeta < 0.72 ? glow * 0.08 : 0)
              const b = 0.14 + glow * 0.72 + wave * 0.04
              return rgb(r, g, b)
            })

            // Draw spring rail + live animated puck right on top of the shader!
            const trackY = inner.y + Math.floor(inner.rows / 2)
            const leftPad = inner.x + 2
            const span = Math.max(4, inner.columns - 8)
            const puckX = Math.max(inner.x + 1, Math.min(inner.x + inner.columns - 5, Math.round(leftPad + normPuck * span)))
            text(frame, leftPad, trackY, "┄".repeat(Math.max(1, span + 3)), frame.theme.muted, inner)
            paint(frame, { x: puckX, y: trackY, columns: 4, rows: 1 }, frame.theme.highlight)
            text(frame, puckX, trackY, " ◆◆ ", frame.theme.highlight, inner)

            const labelY = inner.y + inner.rows - 1
            if (labelY > trackY) {
              const status = ` x=${pos.toFixed(2)} → ${target}.0  v=${vel.toFixed(1)} `
              paint(frame, { x: inner.x, y: labelY, columns: inner.columns, rows: 1 }, frame.theme.heading)
              text(frame, inner.x, labelY, truncate(status, inner.columns), frame.theme.heading, inner)
            }
          }
        }

        if (curveBox && curveBox.columns >= 14) {
          const inner = drawBox(frame.cells, curveBox, {
            title: "Curve x(t) · 1.4s",
            style: frame.styles.style(frame.theme.border),
          })
          if (inner.rows >= 3 && inner.columns >= 8) {
            curveCanvas.resize(inner.columns, inner.rows)
            const w = curveCanvas.width
            const h = curveCanvas.height
            const mapY = (val: number) => Math.round(h - 3 - (val / 1.45) * (h - 6))

            // Reference line at target = 1.0
            const refY = mapY(1)
            for (let px = 0; px < w; px += 3) {
              curveCanvas.set(px, refY, 0x465066)
            }
            // Baseline at 0.0
            const baseY = mapY(0)
            for (let px = 0; px < w; px += 4) {
              curveCanvas.set(px, baseY, 0x333c4f)
            }

            // Analytical spring curve
            const pts = sim.points
            let prevX = 0
            let prevY = mapY(pts[0] ?? 0)
            for (let i = 1; i < pts.length; i++) {
              const px = Math.round((i / (pts.length - 1)) * (w - 1))
              const py = mapY(pts[i] ?? 0)
              const col = (pts[i] ?? 0) > 1.01 ? 0xf5a623 : 0x5fd787
              curveCanvas.line(prevX, prevY, px, py, col)
              prevX = px
              prevY = py
            }

            // Live playhead dot synced with the current bounce
            const playFrac = Math.min(1, elapsed / 1.4)
            const playIdx = Math.min(pts.length - 1, Math.round(playFrac * (pts.length - 1)))
            const dotX = Math.round(playFrac * (w - 1))
            const dotY = mapY(pts[playIdx] ?? 1)
            curveCanvas.circle(dotX, dotY, 2, 0x7aa2ff)

            drawCanvas(frame, inner, curveCanvas)
          }
        }
      }

      // 3. Interactive Sliders imported from `bypane/primitives`
      if (controlsBox && controlsBox.rows >= 6) {
        const inner = inset(
          drawBox(frame.cells, controlsBox, {
            title: "Physics Controls (←/→ or drag · Shift=5x)",
            style: frame.styles.style(frame.theme.border),
          }),
          [0, 1],
        )
        const [s1, s2, s3] = split(inner, "rows", [2, 2, 2])
        if (s1) {
          Slider.Root(
            frame,
            {
              id: "spring-stiffness",
              label: "Stiffness",
              min: 40,
              max: 600,
              step: 10,
              value: stiffness,
              onValueChange: (val) => {
                preset = "custom"
                stiffness = val
                syncState(true)
              },
            },
            (root) => Slider.Track(root, s1),
          )
        }
        if (s2) {
          Slider.Root(
            frame,
            {
              id: "spring-damping",
              label: "Damping",
              min: 4,
              max: 60,
              step: 1,
              value: damping,
              onValueChange: (val) => {
                preset = "custom"
                damping = val
                syncState(true)
              },
            },
            (root) => Slider.Track(root, s2),
          )
        }
        if (s3) {
          Slider.Root(
            frame,
            {
              id: "spring-mass",
              label: "Mass",
              min: 0.4,
              max: 3.0,
              step: 0.1,
              unit: "kg",
              value: Math.round(mass * 10) / 10,
              onValueChange: (val) => {
                preset = "custom"
                mass = Math.round(val * 10) / 10
                syncState(true)
              },
            },
            (root) => Slider.Track(root, s3),
          )
        }
      }

      // 4. Presets + Apply Spring submit button
      if (actionRow && actionRow.rows >= 1) {
        const [b1, b2, b3, b4] = split(actionRow, "columns", [-1, -1, -1, -2], 1)
        if (b1) {
          Button.Root(
            frame,
            {
              id: "preset-snappy",
              label: "Snappy",
              onPress: () => applyPreset("snappy", 380, 32, 1.0),
            },
            (root) => Button.Trigger(root, b1),
          )
        }
        if (b2) {
          Button.Root(
            frame,
            {
              id: "preset-bouncy",
              label: "Bouncy",
              onPress: () => applyPreset("bouncy", 260, 12, 1.0),
            },
            (root) => Button.Trigger(root, b2),
          )
        }
        if (b3) {
          Button.Root(
            frame,
            {
              id: "preset-gentle",
              label: "Gentle",
              onPress: () => applyPreset("gentle", 140, 22, 1.2),
            },
            (root) => Button.Trigger(root, b3),
          )
        }
        if (b4) {
          Button.Root(
            frame,
            {
              id: "submit-spring",
              label: "Apply Spring",
              variant: "primary",
              humanOnly: true,
              onPress: ({ source }) => {
                if (source === "agent") return
                ctx.submit("apply", {
                  stiffness,
                  damping,
                  mass: Math.round(mass * 10) / 10,
                  zeta: Math.round(sim.zeta * 100) / 100,
                  overshootPct: sim.overshootPct,
                  settleMs: sim.settleMs,
                  feel: sim.feel,
                })
              },
            },
            (root) => Button.Trigger(root, b4),
          )
        }
      }
    },
    keys(key: import("tui").Key) {
      if (key.mouse && key.mouse.action === "press" && key.mouse.button === "left") {
        const { x, y } = key.mouse
        if (
          x >= stageRect.x &&
          x < stageRect.x + stageRect.columns &&
          y >= stageRect.y &&
          y < stageRect.y + stageRect.rows
        ) {
          fireImpulse()
          return true
        }
      }
      if (key.name === "char" && key.text === " ") {
        fireImpulse()
        return true
      }
      return false
    },
  }
}
