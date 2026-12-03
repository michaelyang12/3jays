import { existsSync, mkdirSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { parseArgs } from 'node:util'
import type { Page } from 'playwright-core'
import { fail } from './brief'
import { basis, cameraFromView, distort, fitCamera, NO_LENS, project, undistort, viewFromCamera, type Camera, type FitParam, type Lens, type UV, type Vec3 } from './lens'
import { drawPanels, imagePixels, labelMask, probe, resolvePoints, setCamera, type CameraState, type Mark, type Panel, type PointSpec, type Stroke } from './measure-page'
import { launch } from './shot'

const DEV_URL = 'http://localhost:5173'
const SHOT_EDGE = 1000
const GRID_EDGE = 1400
const MASK_EDGE = 480
const SETTLE_MS = Number(process.env.SHOT_TIMEOUT_MS ?? 30_000)

// Tolerances, as fractions of the frame height unless noted. `cm` applies only when a scene sets it
// (a room measured in meters): a point passes if it is within either the frame or the cm limit.
export const TOLERANCE = {
  camera: 0.012,
  point: 0.015,
  cm: 0,
  curve: 0.015,
  coverage: 0.8,
  overlap: 0.8,
  light: 0.5,
  color: 8,
}
export type Tolerance = typeof TOLERANCE

// Share of checks that must pass for the `measure` gate in `bun run score`.
export const MEASURE_PASS = 0.85

type Edge = 'top' | 'bottom' | 'left' | 'right'

interface PointNote extends PointSpec {
  photo: UV
  fit?: boolean
  group?: string
}

interface PhotoNotes {
  photo: string
  camera?: { position: Vec3; target: Vec3; fov: number }
  lens?: Partial<Lens>
  hold?: FitParam[]
  fov?: number
  points?: PointNote[]
  curves?: { id: string; region: string; edge: Edge; photo: UV[] }[]
  regions?: { id?: string; region: string; use?: 'outline' | 'sample'; photo: UV[] | UV[][] }[]
}

interface SceneNotes {
  regions?: Record<string, { objects?: string[]; background?: boolean }>
  lens?: Partial<Lens>
  hold?: FitParam[]
  fov?: number
  tolerance?: Partial<Tolerance>
  format?: 'shot'
  moves?: Record<string, string>
}

export interface Check {
  kind: 'camera' | 'point' | 'curve' | 'overlap' | 'light' | 'color'
  id: string
  value: number
  limit: number
  pass: boolean
  detail: string
}

export interface ViewReport {
  view: string
  photo: string
  fitted?: { position: Vec3; target: Vec3; fov: number; lens: Lens; rms: number }
  checks: Check[]
  marks: PhotoMark[]
  frame: { camera: Camera; lens: Lens; aspect: number; hold: FitParam[] }
  overlay: string
  problems: string[]
}

// A marked point with its model position. `group` is what moves it when solving: its `group` in
// the notes, else its object; a world point marked `fit` with no group is fixed reference.
export interface PhotoMark {
  id: string
  group?: string
  world: Vec3
  photo: UV
  fit: boolean
}

interface Sighting {
  group: string
  id: string
  world: Vec3
  origin: Vec3
  dir: Vec3
}

// The translation of a group (an object, or world points sharing a `group`) that best puts its
// points on their photo rays across every view. `loose` is a direction the sightings barely
// constrain (rays all along it), where the move is a guess.
export interface Move {
  group: string
  move: Vec3
  points: number
  views: number
  before: number
  after: number
  loose?: Vec3
}

export interface MeasureSummary {
  date: string
  views: ViewReport[]
  passed: number
  total: number
  rate: number
  pass: boolean
  moves: Move[]
}

const notesDir = (name: string) => join('scenes', name, 'measure')

export function hasNotes(name: string) {
  return existsSync(notesDir(name)) && readdirSync(notesDir(name)).some((file) => file.endsWith('.json') && file !== 'scene.json')
}

async function readNotes(name: string) {
  const dir = notesDir(name)
  const scenePath = join(dir, 'scene.json')
  const scene: SceneNotes = existsSync(scenePath) ? await Bun.file(scenePath).json() : {}
  const views: Record<string, PhotoNotes> = {}
  for (const file of readdirSync(dir).sort()) {
    if (!file.endsWith('.json') || file === 'scene.json') continue
    views[file.slice(0, -5)] = await Bun.file(join(dir, file)).json()
  }
  return { scene, views }
}

// JSON with short number arrays kept on one line, so annotation files stay readable.
function formatJson(value: unknown) {
  return JSON.stringify(value, null, 2).replace(/\[\s+((?:-?[\d.e+-]+,\s+)*-?[\d.e+-]+)\s+\]/g, (_, inner: string) => `[${inner.split(/,\s+/).join(', ')}]`) + '\n'
}

const round = (value: number, digits = 3) => Number(value.toFixed(digits))
const pct = (value: number) => `${(value * 100).toFixed(1)}%`
const distance = (meters: number) => (meters < 1 ? `${(meters * 100).toFixed(0)} cm` : meters < 100 ? `${meters.toFixed(2)} m` : meters < 2000 ? `${meters.toFixed(0)} m` : `${(meters / 1000).toFixed(1)} km`)

async function dataUrl(path: string) {
  const bytes = Buffer.from(await Bun.file(path).arrayBuffer())
  const type = path.toLowerCase().endsWith('.png') ? 'png' : 'jpeg'
  return `data:image/${type};base64,${bytes.toString('base64')}`
}

const decode = (base64: string) => new Uint8Array(Buffer.from(base64, 'base64'))

async function openScene(page: Page, name: string) {
  const reachable = await fetch(DEV_URL).then(() => true, () => false)
  if (!reachable) throw new Error(`no dev server at ${DEV_URL}: start \`bun run dev\` in the background first`)
  const problems: string[] = []
  page.on('console', (message) => {
    if (message.type() === 'error' || message.type() === 'warning') problems.push(`${message.type()}: ${message.text()}`)
  })
  page.on('pageerror', (error) => problems.push(`pageerror: ${error.message}`))
  await page.goto(`${DEV_URL}/?${new URLSearchParams({ scene: name })}`)
  await page.waitForFunction(() => /^(ready|error)$/.test(document.documentElement.dataset.scene ?? ''), null, { timeout: SETTLE_MS })
  const status = await page.evaluate(() => document.documentElement.dataset.scene)
  if (status !== 'ready') throw new Error(`scene ${name} failed to load: ${await page.locator('#overlay').textContent()}`)
  return problems
}

const nextFrame = (page: Page) => page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))))

async function frameTo(page: Page, aspect: number, edge: number) {
  const size = aspect >= 1 ? { width: edge, height: Math.round(edge / aspect) } : { width: Math.round(edge * aspect), height: edge }
  await page.setViewportSize(size)
  await nextFrame(page)
  return size
}

// Measuring uses the camera fitted to the photo when there is one, else the scene's view.
async function aim(page: Page, view: string, notes: PhotoNotes | undefined) {
  const state = notes?.camera
    ? await page.evaluate(setCamera, { view: null, ...notes.camera })
    : await page.evaluate(setCamera, { view: view === 'hero' ? null : view })
  await nextFrame(page)
  return state
}

function toCamera(state: CameraState): Camera {
  const target = state.position.map((p, i) => p + state.forward[i]) as Vec3
  return cameraFromView(state.position, target, state.fov)
}

function densify(line: UV[], closed: boolean, step = 0.01): UV[] {
  const points = closed ? [...line, line[0]] : line
  const out: UV[] = []
  for (let i = 0; i < points.length - 1; i++) {
    const [a, b] = [points[i], points[i + 1]]
    const n = Math.max(1, Math.ceil(Math.hypot(b[0] - a[0], b[1] - a[1]) / step))
    for (let k = 0; k < n; k++) out.push([a[0] + ((b[0] - a[0]) * k) / n, a[1] + ((b[1] - a[1]) * k) / n])
  }
  if (!closed) out.push(points[points.length - 1])
  return out
}

function rasterize(rings: UV[][], width: number, height: number) {
  const mask = new Uint8Array(width * height)
  for (let y = 0; y < height; y++) {
    const v = (y + 0.5) / height
    for (let x = 0; x < width; x++) {
      const u = (x + 0.5) / width
      let inside = false
      for (const ring of rings) {
        for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
          const [ui, vi] = ring[i]
          const [uj, vj] = ring[j]
          if (vi > v !== vj > v && u < ((uj - ui) * (v - vi)) / (vj - vi) + ui) inside = !inside
        }
      }
      mask[y * width + x] = inside ? 1 : 0
    }
  }
  return mask
}

const linear = (c: number) => (c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4)
const luminance = (r: number, g: number, b: number) => 0.2126 * r + 0.7152 * g + 0.0722 * b

function lab([r, g, b]: number[]) {
  const x = (0.4124 * r + 0.3576 * g + 0.1805 * b) / 0.95047
  const y = 0.2126 * r + 0.7152 * g + 0.0722 * b
  const z = (0.0193 * r + 0.1192 * g + 0.9505 * b) / 1.08883
  const f = (t: number) => (t > 0.008856 ? Math.cbrt(t) : 7.787 * t + 16 / 116)
  return [116 * f(y) - 16, 500 * (f(x) - f(y)), 200 * (f(y) - f(z))]
}

function meanColor(rgba: Uint8Array, mask: (i: number) => boolean) {
  const sum = [0, 0, 0]
  let count = 0
  for (let i = 0; i < rgba.length / 4; i++) {
    if (!mask(i)) continue
    for (let c = 0; c < 3; c++) sum[c] += linear(rgba[i * 4 + c] / 255)
    count++
  }
  const rgb = sum.map((s) => s / Math.max(1, count))
  return { rgb, y: luminance(rgb[0], rgb[1], rgb[2]), count }
}

function logAverage(rgba: Uint8Array) {
  let sum = 0
  const n = rgba.length / 4
  for (let i = 0; i < n; i++) sum += Math.log(1e-4 + luminance(linear(rgba[i * 4] / 255), linear(rgba[i * 4 + 1] / 255), linear(rgba[i * 4 + 2] / 255)))
  return Math.exp(sum / n)
}

// Where a region's edge sits along each column (top/bottom) or row (left/right) of the label image.
function edgeOf(labels: Uint8Array, index: number, width: number, height: number, edge: Edge) {
  const across = edge === 'top' || edge === 'bottom' ? width : height
  const along = edge === 'top' || edge === 'bottom' ? height : width
  const at = (a: number, b: number) => (edge === 'top' || edge === 'bottom' ? labels[b * width + a] : labels[a * width + b])
  const out: (number | null)[] = []
  for (let a = 0; a < across; a++) {
    let found: number | null = null
    if (edge === 'top' || edge === 'left') {
      for (let b = 0; b < along; b++) if (at(a, b) === index) { found = b; break }
    } else {
      for (let b = along - 1; b >= 0; b--) if (at(a, b) === index) { found = b + 1; break }
    }
    out.push(found === null ? null : found / along)
  }
  return out
}

// Where a polyline crosses each column (top/bottom) or row (left/right) center.
function lineAt(line: UV[], count: number, edge: Edge) {
  const vertical = edge === 'top' || edge === 'bottom'
  const out: (number | null)[] = []
  for (let k = 0; k < count; k++) {
    const s = (k + 0.5) / count
    let best: number | null = null
    for (let i = 0; i < line.length - 1; i++) {
      const [a, b] = [line[i], line[i + 1]]
      const [sa, sb] = vertical ? [a[0], b[0]] : [a[1], b[1]]
      if ((s - sa) * (s - sb) > 0 || sa === sb) continue
      const t = (s - sa) / (sb - sa)
      const value = vertical ? a[1] + t * (b[1] - a[1]) : a[0] + t * (b[0] - a[0])
      if (best === null || (edge === 'top' || edge === 'left' ? value < best : value > best)) best = value
    }
    out.push(best)
  }
  return out
}

function boundary(labels: Uint8Array, index: number, width: number, height: number, every = 2): UV[] {
  const out: UV[] = []
  for (let y = 0; y < height; y += every) {
    for (let x = 0; x < width; x += every) {
      if (labels[y * width + x] !== index) continue
      const edge = x === 0 || y === 0 || x === width - 1 || y === height - 1 ||
        labels[y * width + x - 1] !== index || labels[y * width + x + 1] !== index || labels[(y - 1) * width + x] !== index || labels[(y + 1) * width + x] !== index
      if (edge) out.push([(x + 0.5) / width, (y + 0.5) / height])
    }
  }
  return out
}

function formatView(camera: Camera, distance: number, format: SceneNotes['format']) {
  const view = viewFromCamera(camera, distance)
  const p = view.position.map((v) => round(v, 3))
  const t = view.target.map((v) => round(v, 3))
  const fov = round(view.fov, 1)
  return format === 'shot' ? `shot([${p.join(', ')}], [${t.join(', ')}], ${fov})` : `{ position: [${p.join(', ')}], target: [${t.join(', ')}], fov: ${fov} }`
}

async function measureView(page: Page, name: string, view: string, notes: PhotoNotes, scene: SceneNotes, tol: Tolerance, fit: boolean, outDir: string): Promise<ViewReport> {
  const photoPath = join('scenes', name, notes.photo)
  if (!existsSync(photoPath)) throw new Error(`${view}: photo ${photoPath} not found`)
  const photoSrc = await dataUrl(photoPath)
  const { natural } = await page.evaluate(imagePixels, { src: photoSrc, width: 1, height: 1 })
  const aspect = natural[0] / natural[1]
  await frameTo(page, aspect, SHOT_EDGE)
  let state = await aim(page, view, notes)
  let camera = toCamera(state)
  let lens: Lens = { ...NO_LENS, ...scene.lens, ...notes.lens }
  const lensFov = notes.fov ?? scene.fov
  const hold = [...(notes.hold ?? scene.hold ?? []), ...(lensFov ? (['fov'] as FitParam[]) : [])]
  const report: ViewReport = { view, photo: notes.photo, checks: [], marks: [], frame: { camera, lens, aspect: 0, hold }, overlay: join(outDir, `${view}.png`), problems: [] }

  const points = notes.points ?? []
  const resolved = await page.evaluate(resolvePoints, points.map(({ photo: _, fit: __, ...spec }) => spec))
  const world = new Map<string, Vec3>()
  for (const r of resolved) {
    if (r.error) report.problems.push(`point ${r.id}: ${r.error}`)
    else world.set(r.id, r.world as Vec3)
  }
  const fitPoints = points.filter((p) => p.fit && world.has(p.id))

  if (fit && fitPoints.length) {
    const start = lensFov ? { ...camera, fov: lensFov } : camera
    const result = fitCamera(fitPoints.map((p) => ({ world: world.get(p.id)!, photo: p.photo })), state.aspect, start, lens, hold)
    const depths = fitPoints.map((p) => project(result.camera, state.aspect, world.get(p.id)!).depth).sort((a, b) => a - b)
    const distance = round(depths[Math.floor(depths.length / 2)], 2)
    const v = viewFromCamera(result.camera, distance)
    state = await page.evaluate(setCamera, { view: null, position: v.position, target: v.target, fov: v.fov })
    await nextFrame(page)
    camera = toCamera(state)
    lens = { k1: round(result.lens.k1, 4), roll: round(result.lens.roll, 2) }
    report.fitted = { position: v.position, target: v.target, fov: v.fov, lens, rms: result.rms }
    console.log(`fit ${view}: rms ${pct(result.rms)} of frame height over ${fitPoints.length} points (free: ${result.free.join(', ')})`)
    console.log(`  camera and lens saved to measure/${view}.json; to make the scene's view match the photo, set it to`)
    console.log(`  ${formatView(result.camera, distance, scene.format)}`)
    console.log(`  lens: k1 ${lens.k1}, roll ${lens.roll}`)
    const ranked = fitPoints.map((p, i) => [p.id, result.residuals[i]] as const).sort((a, b) => b[1] - a[1])
    console.log(`  residuals: ${ranked.map(([id, r]) => `${id} ${pct(r)}`).join(', ')}`)
    const file = join(notesDir(name), `${view}.json`)
    const saved: PhotoNotes = await Bun.file(file).json()
    saved.camera = { position: v.position.map((x) => round(x)) as Vec3, target: v.target.map((x) => round(x)) as Vec3, fov: round(v.fov, 2) }
    saved.lens = lens
    await Bun.write(file, formatJson(saved))
  }

  const toFrame = (uv: UV) => undistort(uv, state.aspect, lens)
  const toPhoto = (uv: UV) => distort(uv, state.aspect, lens)
  const tanHalf = Math.tan((state.fov * Math.PI) / 360)

  const leftMarks: Mark[] = []
  const rightMarks: Mark[] = []
  const leftStrokes: Stroke[] = []
  const rightStrokes: Stroke[] = []
  const leftLinks: Panel['links'] = []
  const rightLinks: Panel['links'] = []

  report.frame = { camera, lens, aspect: state.aspect, hold }
  const cameraResiduals: number[] = []
  for (const point of points) {
    const w = world.get(point.id)
    if (!w) continue
    report.marks.push({ id: point.id, group: point.group ?? point.object, world: w, photo: point.photo, fit: point.fit ?? false })
    const { uv, depth } = project(camera, state.aspect, w)
    if (depth <= 0) {
      report.problems.push(`point ${point.id} is behind the camera`)
      continue
    }
    const photoFrame = toFrame(point.photo)
    const du = (uv[0] - photoFrame[0]) * state.aspect
    const dv = uv[1] - photoFrame[1]
    const error = Math.hypot(du, dv)
    const cm = error * 2 * tanHalf * depth * 100
    const color = point.fit ? '#5ad1ff' : '#ff5a5a'
    leftMarks.push({ uv: point.photo, color: '#5aff7a', label: point.id }, { uv: toPhoto(uv), color })
    leftLinks.push({ a: point.photo, b: toPhoto(uv), color })
    rightMarks.push({ uv: photoFrame, color: '#5aff7a' }, { uv, color, label: point.id })
    rightLinks.push({ a: photoFrame, b: uv, color })
    if (point.fit) {
      cameraResiduals.push(error)
      continue
    }
    const pass = error <= tol.point || (tol.cm > 0 && cm <= tol.cm)
    const direction = `${Math.abs(du) > 0.002 ? `${pct(Math.abs(du))} ${du > 0 ? 'right' : 'left'}` : ''}${Math.abs(du) > 0.002 && Math.abs(dv) > 0.002 ? ', ' : ''}${Math.abs(dv) > 0.002 ? `${pct(Math.abs(dv))} ${dv > 0 ? 'low' : 'high'}` : ''}`
    report.checks.push({ kind: 'point', id: point.id, value: error, limit: tol.point, pass, detail: `${pct(error)} (${distance(cm / 100)} at ${distance(depth)})${direction ? `, model is ${direction}` : ''}` })
  }
  if (cameraResiduals.length) {
    const rms = Math.sqrt(cameraResiduals.reduce((s, r) => s + r * r, 0) / cameraResiduals.length)
    report.checks.unshift({ kind: 'camera', id: 'fit points', value: rms, limit: tol.camera, pass: rms <= tol.camera, detail: `rms ${pct(rms)} over ${cameraResiduals.length} points, worst ${pct(Math.max(...cameraResiduals))}` })
  }

  const regionNames = Object.keys(scene.regions ?? {})
  const needsMask = (notes.curves?.length ?? 0) + (notes.regions?.length ?? 0) > 0
  const width = Math.round(aspect >= 1 ? MASK_EDGE : MASK_EDGE * aspect)
  const height = Math.round(aspect >= 1 ? MASK_EDGE / aspect : MASK_EDGE)
  const shotPath = join(outDir, `${view}-render.png`)
  mkdirSync(outDir, { recursive: true })
  await page.screenshot({ path: shotPath })
  const renderSrc = await dataUrl(shotPath)

  if (needsMask) {
    for (const used of [...(notes.curves ?? []), ...(notes.regions ?? [])]) {
      if (!regionNames.includes(used.region)) throw new Error(`${view}: region "${used.region}" is not defined in measure/scene.json`)
    }
    const indexOf = new Map(regionNames.map((r, i) => [r, i + 1]))
    const selectors = regionNames.map((r) => ({ index: indexOf.get(r)!, ...scene.regions![r] }))
    const labels = decode(await page.evaluate(labelMask, { regions: selectors, width, height }))
    const photo = decode((await page.evaluate(imagePixels, { src: photoSrc, width, height })).rgba)
    const render = decode((await page.evaluate(imagePixels, { src: renderSrc, width, height })).rgba)
    const photoAverage = logAverage(photo)
    const renderAverage = logAverage(render)

    for (const curve of notes.curves ?? []) {
      const index = indexOf.get(curve.region)!
      const line = densify(curve.photo, false).map(toFrame)
      const vertical = curve.edge === 'top' || curve.edge === 'bottom'
      const count = vertical ? width : height
      const want = lineAt(line, count, curve.edge)
      const got = edgeOf(labels, index, width, height, curve.edge)
      const diffs: number[] = []
      let defined = 0
      const rendered: UV[] = []
      for (let k = 0; k < count; k++) {
        const g = got[k]
        if (g !== null) rendered.push(vertical ? [(k + 0.5) / count, g] : [g, (k + 0.5) / count])
        const w = want[k]
        if (w === null) continue
        defined++
        if (g === null) continue
        diffs.push(Math.abs(g - w) * (vertical ? 1 : state.aspect))
      }
      const mean = diffs.reduce((s, d) => s + d, 0) / Math.max(1, diffs.length)
      const coverage = diffs.length / Math.max(1, defined)
      const pass = mean <= tol.curve && coverage >= tol.coverage
      report.checks.push({ kind: 'curve', id: curve.id, value: mean, limit: tol.curve, pass, detail: `mean ${pct(mean)}, worst ${pct(Math.max(0, ...diffs))}, render has the ${curve.region} edge in ${pct(coverage)} of the line` })
      leftStrokes.push({ uvs: curve.photo, color: '#5aff7a' }, { uvs: rendered.filter((_, k) => k % 2 === 0).map(toPhoto), color: '#ff5a5a', width: 1.5 })
      rightStrokes.push({ uvs: line, color: '#5aff7a' }, { uvs: rendered, color: '#ff5a5a', width: 1.5 })
    }

    for (const region of notes.regions ?? []) {
      const index = indexOf.get(region.region)!
      const rings = (Array.isArray(region.photo[0][0]) ? region.photo : [region.photo]) as UV[][]
      const id = region.id ?? region.region
      const use = region.use ?? 'outline'
      const inPhoto = rasterize(rings, width, height)
      const framed = rings.map((ring) => densify(ring, true).map(toFrame))
      const inFrame = rasterize(framed, width, height)
      const p = meanColor(photo, (i) => inPhoto[i] === 1)
      const r = meanColor(render, use === 'outline' ? (i) => labels[i] === index : (i) => labels[i] === index && inFrame[i] === 1)
      for (const ring of rings) leftStrokes.push({ uvs: [...ring, ring[0]], color: '#5aff7a' })
      for (const ring of framed) rightStrokes.push({ uvs: [...ring, ring[0]], color: '#5aff7a' })
      if (use === 'outline') {
        let both = 0
        let either = 0
        for (let i = 0; i < labels.length; i++) {
          const a = inFrame[i] === 1
          const b = labels[i] === index
          if (a && b) both++
          if (a || b) either++
        }
        const overlap = both / Math.max(1, either)
        const edge = boundary(labels, index, width, height)
        rightMarks.push(...edge.map((uv) => ({ uv, color: '#ff5a5a', size: 1 })))
        leftMarks.push(...edge.filter((_, k) => k % 2 === 0).map((uv) => ({ uv: toPhoto(uv), color: '#ff5a5a', size: 1 })))
        report.checks.push({ kind: 'overlap', id, value: overlap, limit: tol.overlap, pass: overlap >= tol.overlap, detail: `${round(overlap, 2)} (photo ${pct(p.count / labels.length)} of frame, render ${pct(r.count / labels.length)})` })
      }
      if (r.count < 20) {
        report.problems.push(`region ${id}: the render shows no ${region.region} there, so light and color were not compared`)
        continue
      }
      const stops = Math.log2(r.y / renderAverage) - Math.log2(p.y / photoAverage)
      report.checks.push({ kind: 'light', id, value: Math.abs(stops), limit: tol.light, pass: Math.abs(stops) <= tol.light, detail: `${stops >= 0 ? '+' : ''}${stops.toFixed(2)} stops against the frame average (render ${stops >= 0 ? 'brighter' : 'darker'})` })
      const matched = r.rgb.map((c) => (c * p.y) / Math.max(1e-6, r.y))
      const [pl, pa, pb] = lab(p.rgb)
      const [, ra, rb] = lab(matched)
      const delta = Math.hypot(ra - pa, rb - pb)
      const hue = (a: number, b: number) => `${Math.hypot(a, b) < 4 ? 'neutral' : `${a > 0 ? 'red' : 'green'}-${b > 0 ? 'yellow' : 'blue'}`}`
      report.checks.push({ kind: 'color', id, value: delta, limit: tol.color, pass: delta <= tol.color, detail: `${delta.toFixed(1)} apart at equal lightness (photo L${pl.toFixed(0)} ${hue(pa, pb)}, render ${hue(ra, rb)})` })
    }
  }

  const panels: Panel[] = [
    { src: photoSrc, title: `${notes.photo}: green as marked, model in red (blue: camera points)`, dim: 0.35, marks: leftMarks, strokes: leftStrokes, links: leftLinks },
    { src: renderSrc, title: `render ${view}: photo marks undistorted in green`, dim: 0.35, marks: rightMarks, strokes: rightStrokes, links: rightLinks },
  ]
  const png = await page.evaluate(drawPanels, { panels, height: 1000 })
  await Bun.write(report.overlay, Buffer.from(png.split(',')[1], 'base64'))
  return report
}

export async function measureScene(name: string, options: { views?: string[]; fit?: boolean; outDir?: string } = {}): Promise<MeasureSummary> {
  const { scene, views } = await readNotes(name)
  const tol: Tolerance = { ...TOLERANCE, ...scene.tolerance }
  const ids = options.views?.length ? options.views : Object.keys(views)
  for (const id of ids) if (!views[id]) throw new Error(`no measure/${id}.json in scenes/${name}`)
  const outDir = options.outDir ?? join('scenes', name, 'shots', 'measure')
  const browser = await launch()
  try {
    const page = await browser.newPage({ viewport: { width: 750, height: SHOT_EDGE } })
    const problems = await openScene(page, name)
    const reports: ViewReport[] = []
    for (const id of ids) reports.push(await measureView(page, name, id, views[id], scene, tol, options.fit ?? false, outDir))
    if (problems.length) reports[0]?.problems.push(...problems)
    const checks = reports.flatMap((r) => r.checks)
    const passed = checks.filter((c) => c.pass).length
    const summary: MeasureSummary = { date: new Date().toISOString(), views: reports, passed, total: checks.length, rate: checks.length ? passed / checks.length : 0, pass: checks.length > 0 && passed / checks.length >= MEASURE_PASS, moves: solveMoves(reports, scene.moves) }
    mkdirSync(outDir, { recursive: true })
    await Bun.write(join(outDir, 'summary.json'), JSON.stringify(summary, null, 2) + '\n')
    return summary
  } finally {
    await browser.close()
  }
}

const sub = (a: number[], b: number[]) => a.map((v, i) => v - b[i])
const dot3 = (a: number[], b: number[]) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2]

// Offset from a point to the nearest point on a ray (the ray's origin and unit direction).
function offRay(p: number[], s: Sighting) {
  const v = sub(p, s.origin)
  const along = dot3(v, s.dir)
  return v.map((c, i) => c - along * s.dir[i])
}

// Eigen decomposition of a symmetric 3x3 matrix by Jacobi rotations.
function eigen3(m: number[][]) {
  const a = m.map((row) => [...row])
  const v = [[1, 0, 0], [0, 1, 0], [0, 0, 1]]
  for (let sweep = 0; sweep < 30; sweep++) {
    for (const [p, q] of [[0, 1], [0, 2], [1, 2]]) {
      if (Math.abs(a[p][q]) < 1e-12) continue
      const theta = (a[q][q] - a[p][p]) / (2 * a[p][q])
      const t = Math.sign(theta || 1) / (Math.abs(theta) + Math.sqrt(theta * theta + 1))
      const c = 1 / Math.sqrt(t * t + 1)
      const s = t * c
      for (let k = 0; k < 3; k++) {
        const akp = a[k][p]
        const akq = a[k][q]
        a[k][p] = c * akp - s * akq
        a[k][q] = s * akp + c * akq
      }
      for (let k = 0; k < 3; k++) {
        const apk = a[p][k]
        const aqk = a[q][k]
        a[p][k] = c * apk - s * aqk
        a[q][k] = s * apk + c * aqk
      }
      for (let k = 0; k < 3; k++) {
        const vkp = v[k][p]
        const vkq = v[k][q]
        v[k][p] = c * vkp - s * vkq
        v[k][q] = s * vkp + c * vkq
      }
    }
  }
  return [0, 1, 2].map((i) => ({ value: a[i][i], vector: [v[0][i], v[1][i], v[2][i]] as Vec3 }))
}

function rayOf(frame: ViewReport['frame'], photo: UV) {
  const [u, v] = undistort(photo, frame.aspect, frame.lens)
  const t = Math.tan((frame.camera.fov * Math.PI) / 360)
  const { forward, right, up } = basis(frame.camera)
  const x = (u - 0.5) * 2 * frame.aspect * t
  const y = (0.5 - v) * 2 * t
  const d = forward.map((f, i) => f + right[i] * x + up[i] * y)
  const n = Math.hypot(...d)
  return { origin: frame.camera.position, dir: d.map((c) => c / n) as Vec3 }
}

// Least-squares translation per group: minimize the squared distance of each moved point from
// its ray. Directions the rays barely constrain are left unmoved (minimum-norm solution).
// `weight` down-weights sightings far from their ray, so one wrong mark can't drag a group.
function solveGroups(sightings: { sighting: Sighting; view: string }[], axes: Record<string, string>, robust = 0): Move[] {
  const groups = new Map<string, { sighting: Sighting; view: string }[]>()
  for (const entry of sightings) groups.set(entry.sighting.group, [...(groups.get(entry.sighting.group) ?? []), entry])
  const moves: Move[] = []
  for (const [group, list] of groups) {
    const free = [...'xyz'].map((axis) => (axes[group] ?? axes['*'] ?? 'xyz').includes(axis))
    const solve = (weights: number[]) => {
      const a = [[0, 0, 0], [0, 0, 0], [0, 0, 0]]
      const b = [0, 0, 0]
      list.forEach(({ sighting: s }, k) => {
        const off = offRay(s.world, s)
        for (let i = 0; i < 3; i++) {
          for (let j = 0; j < 3; j++) if (free[i] && free[j]) a[i][j] += weights[k] * ((i === j ? 1 : 0) - s.dir[i] * s.dir[j])
          if (free[i]) b[i] -= weights[k] * off[i]
        }
      })
      const parts = eigen3(a)
      const top = Math.max(...parts.map((p) => p.value))
      const move = [0, 0, 0]
      let loose: Vec3 | undefined
      for (const { value, vector } of parts) {
        if (value <= top * 0.05) {
          if (vector.some((c, i) => free[i] && Math.abs(c) > 0.1)) loose = vector.map((c) => round(c, 2)) as Vec3
          continue
        }
        const k = dot3(vector, b) / value
        for (let i = 0; i < 3; i++) move[i] += k * vector[i]
      }
      return { move, loose }
    }
    const shifted = (s: Sighting, t: number[]) => Math.hypot(...offRay(s.world.map((w, i) => w + t[i]), s))
    let result = solve(list.map(() => 1))
    for (let pass = 0; robust > 0 && pass < 5; pass++) result = solve(list.map(({ sighting }) => 1 / (1 + (shifted(sighting, result.move) / robust) ** 2)))
    const rms = (t: number[]) => Math.sqrt(list.reduce((sum, { sighting }) => sum + shifted(sighting, t) ** 2, 0) / list.length)
    moves.push({ group, move: result.move.map((m) => round(m)) as Vec3, points: list.length, views: new Set(list.map((l) => l.view)).size, before: rms([0, 0, 0]), after: rms(result.move), loose: result.loose })
  }
  return moves.sort((x, y) => Math.hypot(...y.move) - Math.hypot(...x.move))
}

const sightingsOf = (report: ViewReport, include: (mark: PhotoMark) => boolean, offset: (group: string) => number[] = () => [0, 0, 0]) =>
  report.marks.filter((m) => m.group && include(m)).map((m) => {
    const ray = rayOf(report.frame, m.photo)
    return { view: report.view, sighting: { group: m.group!, id: m.id, world: m.world.map((w, i) => w + offset(m.group!)[i]) as Vec3, ...ray } }
  })

// Moves that fit each checked point with the cameras as they are.
function solveMoves(reports: ViewReport[], axes: Record<string, string> = {}): Move[] {
  return solveGroups(reports.flatMap((r) => sightingsOf(r, (m) => !m.fit)), axes)
}

export interface Solved {
  moves: Move[]
  cameras: { view: string; position: Vec3; moved: number; rms: number }[]
}

// Bundle adjustment by alternation: refit every camera to all its marks with the groups moved,
// then re-solve the group moves from the new cameras. Fit points with no group stay put and fix
// the frame of reference; a check point with no group (a world point that may be wrong) is left out.
export function bundle(reports: ViewReport[], axes: Record<string, string> = {}, rounds = 12): Solved {
  const offsets = new Map<string, number[]>()
  const offset = (group: string) => offsets.get(group) ?? [0, 0, 0]
  const frames = new Map(reports.map((r) => [r.view, { ...r.frame }]))
  const used = (m: PhotoMark) => m.fit || !!m.group
  let moves: Move[] = []
  for (let round = 0; round < rounds; round++) {
    for (const report of reports) {
      const marks = report.marks.filter(used)
      if (marks.length < 4) continue
      const frame = frames.get(report.view)!
      const points = marks.map((m) => ({ photo: m.photo, world: m.world.map((w, i) => w + (m.group ? offset(m.group)[i] : 0)) as Vec3 }))
      const result = fitCamera(points, frame.aspect, frame.camera, frame.lens, frame.hold)
      frames.set(report.view, { ...frame, camera: result.camera, lens: result.lens })
    }
    const sightings = reports.flatMap((r) => sightingsOf({ ...r, frame: frames.get(r.view)! }, used))
    moves = solveGroups(sightings, axes, 0.1)
    for (const m of moves) offsets.set(m.group, m.move)
  }
  const cameras = reports.map((r) => {
    const frame = frames.get(r.view)!
    const residuals = r.marks.filter(used).map((m) => {
      const { uv } = project(frame.camera, frame.aspect, m.world.map((w, i) => w + (m.group ? offset(m.group)[i] : 0)) as Vec3)
      const [u, v] = distort(uv, frame.aspect, frame.lens)
      return Math.hypot((u - m.photo[0]) * frame.aspect, v - m.photo[1])
    })
    return { view: r.view, position: frame.camera.position.map((p) => round(p, 2)) as Vec3, moved: Math.hypot(...sub(frame.camera.position, r.frame.camera.position)), rms: Math.sqrt(residuals.reduce((s, x) => s + x * x, 0) / Math.max(1, residuals.length)) }
  })
  return { moves, cameras }
}

const moveLine = (m: Move) =>
  `  ${m.group.padEnd(24)} [${m.move.map((v) => v.toFixed(2)).join(', ')}]  ${m.points} points in ${m.views} view${m.views === 1 ? '' : 's'}, off by ${distance(m.before)} -> ${distance(m.after)}${m.loose ? `; barely constrained along [${m.loose.join(', ')}]` : ''}`

async function printSolved(solved: Solved, path: string) {
  console.log('\nsolved jointly (cameras refit to every grouped mark; ungrouped fit points held as reference):')
  for (const c of solved.cameras) console.log(`  camera ${c.view.padEnd(17)} at [${c.position.join(', ')}], moved ${distance(c.moved)}, rms ${pct(c.rms)}`)
  console.log('moves (meters, world axes), largest first:')
  for (const m of solved.moves) console.log(moveLine(m))
  await Bun.write(path, JSON.stringify(solved, null, 2) + '\n')
  console.log(`saved ${path}`)
}

export function printSummary(summary: MeasureSummary) {
  for (const report of summary.views) {
    const passed = report.checks.filter((c) => c.pass).length
    console.log(`\n${report.view}  (${report.photo})  ${passed}/${report.checks.length} within tolerance  ->  ${report.overlay}`)
    for (const check of report.checks) {
      console.log(`  ${check.kind.padEnd(7)} ${check.id.padEnd(26)} ${check.pass ? 'ok  ' : 'OFF '} ${check.detail}`)
    }
    for (const problem of report.problems) console.log(`  note: ${problem}`)
  }
  if (summary.moves.length) {
    console.log('\nmoves that best fit the marks (meters, world axes), largest first:')
    for (const m of summary.moves) console.log(moveLine(m))
  }
  console.log(`\nmeasured: ${summary.passed}/${summary.total} checks within tolerance (${pct(summary.rate)}; the score gate needs ${pct(MEASURE_PASS)})`)
}

async function grid(name: string, view: string, photoArg: string | undefined, render: boolean, crop: number[] | undefined) {
  const { views } = existsSync(notesDir(name)) ? await readNotes(name) : { views: {} as Record<string, PhotoNotes> }
  const photo = photoArg ?? views[view]?.photo
  if (!render && !photo) fail(`no measure/${view}.json yet: pass --photo refs/<file> to grid the photo`)
  const outDir = join('scenes', name, 'shots', 'measure')
  mkdirSync(outDir, { recursive: true })
  const browser = await launch()
  try {
    const page = await browser.newPage({ viewport: { width: 750, height: SHOT_EDGE } })
    let src: string
    if (render) {
      await openScene(page, name)
      const aspect = photo ? await page.evaluate(imagePixels, { src: await dataUrl(join('scenes', name, photo)), width: 1, height: 1 }).then((r) => r.natural[0] / r.natural[1]) : 0.75
      await frameTo(page, aspect, SHOT_EDGE)
      await aim(page, view, views[view])
      const path = join(outDir, `${view}-render.png`)
      await page.screenshot({ path })
      src = await dataUrl(path)
    } else {
      src = await dataUrl(join('scenes', name, photo!))
    }
    const area = crop ?? [0, 0, 1, 1]
    const span = Math.max(area[2] - area[0], area[3] - area[1])
    const step = [0.002, 0.005, 0.01, 0.02, 0.05, 0.1].find((s) => span / s <= 25) ?? 0.1
    const png = await page.evaluate(drawPanels, { panels: [{ src, title: `${render ? `render ${view}` : photo} u (yellow) across, v (cyan) down`, dim: 0, crop: area, grid: step, marks: [], strokes: [], links: [] }], height: GRID_EDGE })
    const out = join(outDir, `grid-${view}${render ? '-render' : ''}${crop ? `-${crop.join('_')}` : ''}.png`)
    await Bun.write(out, Buffer.from(png.split(',')[1], 'base64'))
    console.log(`saved ${out}`)
  } finally {
    await browser.close()
  }
}

async function probeView(name: string, view: string, at: number[][]) {
  const { views } = existsSync(notesDir(name)) ? await readNotes(name) : { views: {} as Record<string, PhotoNotes> }
  const browser = await launch()
  try {
    const page = await browser.newPage({ viewport: { width: 750, height: SHOT_EDGE } })
    await openScene(page, name)
    const photo = views[view]?.photo
    const aspect = photo ? await page.evaluate(imagePixels, { src: await dataUrl(join('scenes', name, photo)), width: 1, height: 1 }).then((r) => r.natural[0] / r.natural[1]) : 0.75
    await frameTo(page, aspect, SHOT_EDGE)
    await aim(page, view, views[view])
    for (const result of await page.evaluate(probe, at)) {
      if (!result.hit) {
        console.log(`[${result.uv.join(', ')}]: nothing`)
        continue
      }
      console.log(`[${result.uv.join(', ')}]: world [${result.hit.world.map((v: number) => round(v)).join(', ')}] at ${round(result.hit.distance, 2)} m`)
      for (const owner of result.hit.owners) console.log(`    in "${owner.name}": at [${owner.at.map((v: number) => round(v)).join(', ')}], local [${owner.local.map((v: number) => round(v)).join(', ')}]`)
    }
  } finally {
    await browser.close()
  }
}

if (import.meta.main) {
  const usage = [
    'usage: bun run measure <scene> [--view <id,id>] [--fit] [--solve]',
    '       bun run measure <scene> --grid <view> [--render] [--photo refs/<file>] [--crop u0,v0,u1,v1]',
    '       bun run measure <scene> --probe <view> --at "u,v;u,v"',
  ].join('\n')
  const { values, positionals } = parseArgs({
    args: Bun.argv.slice(2),
    options: {
      view: { type: 'string' },
      fit: { type: 'boolean', default: false },
      solve: { type: 'boolean', default: false },
      grid: { type: 'string' },
      render: { type: 'boolean', default: false },
      photo: { type: 'string' },
      crop: { type: 'string' },
      probe: { type: 'string' },
      at: { type: 'string' },
    },
    allowPositionals: true,
  })
  const name = positionals[0]
  if (!name) fail(usage)
  if (!existsSync(join('scenes', name, 'scene.ts'))) fail(`scenes/${name}/scene.ts not found`)
  const numbers = (text: string) => text.split(',').map(Number)
  if (values.grid) {
    await grid(name, values.grid, values.photo, values.render, values.crop ? numbers(values.crop) : undefined).catch((error: Error) => fail(error.message))
  } else if (values.probe) {
    if (!values.at) fail(usage)
    await probeView(name, values.probe, values.at.split(';').map(numbers)).catch((error: Error) => fail(error.message))
  } else {
    if (!hasNotes(name)) fail(`scenes/${name}/measure/ has no photo notes yet: see skills/scene-from-images/references/measuring.md`)
    const summary = await measureScene(name, { views: values.view?.split(','), fit: values.fit }).catch((error: Error) => fail(error.stack ?? error.message))
    printSummary(summary)
    if (values.solve) await printSolved(bundle(summary.views, (await readNotes(name)).scene.moves), join('scenes', name, 'shots', 'measure', 'solve.json'))
    else if (!summary.pass) process.exitCode = 1
  }
}
