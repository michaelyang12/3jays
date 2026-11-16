export type Vec3 = [number, number, number]
export type UV = [number, number]

export interface Camera {
  position: Vec3
  yaw: number
  pitch: number
  fov: number
}

// How a photo departs from the render's pinhole camera: radial distortion (k1, negative for the
// barrel of an ultra-wide) and roll (degrees, the photo turned about its center).
export interface Lens {
  k1: number
  roll: number
}

export const NO_LENS: Lens = { k1: 0, roll: 0 }

const RAD = Math.PI / 180

export function basis(camera: Camera) {
  const yaw = camera.yaw * RAD
  const pitch = camera.pitch * RAD
  const forward: Vec3 = [-Math.sin(yaw) * Math.cos(pitch), Math.sin(pitch), -Math.cos(yaw) * Math.cos(pitch)]
  const right: Vec3 = [Math.cos(yaw), 0, -Math.sin(yaw)]
  const up: Vec3 = [
    right[1] * forward[2] - right[2] * forward[1],
    right[2] * forward[0] - right[0] * forward[2],
    right[0] * forward[1] - right[1] * forward[0],
  ]
  return { forward, right, up }
}

export function cameraFromView(position: Vec3, target: Vec3, fov: number): Camera {
  const d = target.map((t, i) => t - position[i])
  const length = Math.hypot(...d)
  return {
    position,
    yaw: Math.atan2(-d[0], -d[2]) / RAD,
    pitch: Math.asin(d[1] / length) / RAD,
    fov,
  }
}

export function viewFromCamera(camera: Camera, distance: number) {
  const { forward } = basis(camera)
  return {
    position: camera.position,
    target: camera.position.map((p, i) => p + forward[i] * distance) as Vec3,
    fov: camera.fov,
  }
}

const dot = (a: Vec3, b: Vec3) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2]

// Pinhole projection into frame coordinates (u right, v down, 0 to 1), plus depth along the view axis.
export function project(camera: Camera, aspect: number, world: Vec3) {
  const { forward, right, up } = basis(camera)
  const d: Vec3 = [world[0] - camera.position[0], world[1] - camera.position[1], world[2] - camera.position[2]]
  const depth = dot(d, forward)
  const t = Math.tan((camera.fov * RAD) / 2)
  const x = dot(d, right) / depth / t
  const y = dot(d, up) / depth / t
  return { uv: [0.5 + x / (2 * aspect), 0.5 - y / 2] as UV, depth }
}

// Frame coordinates to normalized image coordinates, where the frame's top edge is y = 1.
const toXY = ([u, v]: UV, aspect: number) => [(u - 0.5) * 2 * aspect, (0.5 - v) * 2]
const toUV = (x: number, y: number, aspect: number): UV => [0.5 + x / (2 * aspect), 0.5 - y / 2]

export function distort(uv: UV, aspect: number, lens: Lens): UV {
  const [x, y] = toXY(uv, aspect)
  const s = 1 + lens.k1 * (x * x + y * y)
  const c = Math.cos(lens.roll * RAD)
  const n = Math.sin(lens.roll * RAD)
  return toUV(x * s * c - y * s * n, x * s * n + y * s * c, aspect)
}

export function undistort(uv: UV, aspect: number, lens: Lens): UV {
  const [xr, yr] = toXY(uv, aspect)
  const c = Math.cos(lens.roll * RAD)
  const n = Math.sin(lens.roll * RAD)
  const x = xr * c + yr * n
  const y = -xr * n + yr * c
  const rd = Math.hypot(x, y)
  if (rd === 0 || lens.k1 === 0) return toUV(x, y, aspect)
  let r = rd
  for (let i = 0; i < 20; i++) {
    const f = r * (1 + lens.k1 * r * r) - rd
    const df = 1 + 3 * lens.k1 * r * r
    r -= f / df
  }
  return toUV((x * r) / rd, (y * r) / rd, aspect)
}

// Extra parameters the fit may hold fixed. 'position' locks all three coordinates.
export type FitParam = 'position' | 'yaw' | 'pitch' | 'fov' | 'roll' | 'k1'

export interface FitPoint {
  world: Vec3
  photo: UV
}

export interface FitResult {
  camera: Camera
  lens: Lens
  rms: number
  residuals: number[]
  free: FitParam[]
}

function nelderMead(f: (x: number[]) => number, start: number[], steps: number[], iterations: number) {
  const n = start.length
  let simplex = [start, ...steps.map((step, i) => start.map((v, j) => (i === j ? v + step : v)))]
  let values = simplex.map(f)
  for (let it = 0; it < iterations; it++) {
    const order = values.map((_, i) => i).sort((a, b) => values[a] - values[b])
    simplex = order.map((i) => simplex[i])
    values = order.map((i) => values[i])
    if (values[n] - values[0] < 1e-12) break
    const centroid = start.map((_, j) => simplex.slice(0, n).reduce((sum, p) => sum + p[j], 0) / n)
    const along = (t: number) => centroid.map((c, j) => c + t * (simplex[n][j] - c))
    const reflected = along(-1)
    const fr = f(reflected)
    if (fr < values[0]) {
      const expanded = along(-2)
      const fe = f(expanded)
      ;[simplex[n], values[n]] = fe < fr ? [expanded, fe] : [reflected, fr]
    } else if (fr < values[n - 1]) {
      ;[simplex[n], values[n]] = [reflected, fr]
    } else {
      const contracted = along(fr < values[n] ? -0.5 : 0.5)
      const fc = f(contracted)
      if (fc < Math.min(fr, values[n])) {
        ;[simplex[n], values[n]] = [contracted, fc]
      } else {
        simplex = simplex.map((p, i) => (i === 0 ? p : p.map((v, j) => simplex[0][j] + 0.5 * (v - simplex[0][j]))))
        values = simplex.map((p, i) => (i === 0 ? values[0] : f(p)))
      }
    }
  }
  const best = values.indexOf(Math.min(...values))
  return { x: simplex[best], value: values[best] }
}

// Fits camera and lens so the world points land on their photo positions. Residuals are in
// fractions of the frame height, measured in the photo; a soft (Cauchy) loss keeps one bad
// annotation from dragging the whole fit.
export function fitCamera(points: FitPoint[], aspect: number, start: Camera, startLens: Lens, fixed: FitParam[] = []): FitResult {
  const free: FitParam[] = (['position', 'yaw', 'pitch', 'fov', 'roll', 'k1'] as FitParam[]).filter((p) => !fixed.includes(p))
  if (points.length < 4) throw new Error(`a camera fit needs at least 4 points marked "fit"; found ${points.length}`)
  if (points.length < 6 && free.includes('k1')) free.splice(free.indexOf('k1'), 1)

  const spread = Math.max(...points.map((p) => Math.hypot(...p.world.map((w, i) => w - start.position[i]))))
  const scale: Record<FitParam, number[]> = { position: [1, 1, 1].map(() => spread * 0.05), yaw: [3], pitch: [3], fov: [3], roll: [1], k1: [0.03] }
  const pack = (camera: Camera, lens: Lens) =>
    free.flatMap((p) => (p === 'position' ? camera.position : [{ yaw: camera.yaw, pitch: camera.pitch, fov: camera.fov, roll: lens.roll, k1: lens.k1 }[p]]))
  const unpack = (x: number[]) => {
    const camera: Camera = { ...start, position: [...start.position] as Vec3 }
    const lens: Lens = { ...startLens }
    let i = 0
    for (const p of free) {
      if (p === 'position') camera.position = [x[i++], x[i++], x[i++]]
      else if (p === 'roll' || p === 'k1') lens[p] = x[i++]
      else camera[p] = x[i++]
    }
    return { camera, lens }
  }
  const residuals = (camera: Camera, lens: Lens) =>
    points.map((p) => {
      const { uv, depth } = project(camera, aspect, p.world)
      if (depth <= 0) return 10
      const [u, v] = distort(uv, aspect, lens)
      return Math.hypot((u - p.photo[0]) * aspect, v - p.photo[1])
    })
  const loss = (x: number[]) => {
    const { camera, lens } = unpack(x)
    if (camera.fov < 1 || camera.fov > 150 || lens.k1 < -0.5 || lens.k1 > 0.5) return 1e9
    return residuals(camera, lens).reduce((sum, r) => sum + Math.log(1 + (r / 0.01) ** 2), 0)
  }

  let x = pack(start, startLens)
  let steps = free.flatMap((p) => scale[p])
  for (let round = 0; round < 6; round++) {
    x = nelderMead(loss, x, steps, 4000).x
    steps = steps.map((s) => s * 0.5)
  }
  const { camera, lens } = unpack(x)
  const r = residuals(camera, lens)
  return { camera, lens, rms: Math.sqrt(r.reduce((s, v) => s + v * v, 0) / r.length), residuals: r, free }
}
