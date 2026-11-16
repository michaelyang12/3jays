// Functions run inside the viewer page through Playwright's `page.evaluate`. Each one is
// serialized on its own, so it may only use its arguments and `window.__3jays` (dev builds).

export interface CameraState {
  position: [number, number, number]
  forward: [number, number, number]
  fov: number
  aspect: number
  near: number
  far: number
}

export function setCamera(args: { view: string | null; position?: number[]; target?: number[]; fov?: number }): CameraState {
  const j = (window as any).__3jays
  const view = args.position ? { position: args.position, target: args.target, fov: args.fov } : args.view ? j.views[args.view] : j.view
  if (!view) throw new Error(`no view "${args.view}"`)
  j.camera.position.fromArray(view.position)
  j.controls.target.fromArray(view.target)
  if (view.fov) j.camera.fov = view.fov
  if (view.near) j.camera.near = view.near
  if (view.far) j.camera.far = view.far
  j.camera.updateProjectionMatrix()
  j.controls.update()
  j.camera.updateMatrixWorld()
  const forward = j.camera.getWorldDirection(new j.THREE.Vector3())
  return {
    position: j.camera.position.toArray(),
    forward: forward.toArray(),
    fov: j.camera.fov,
    aspect: j.camera.aspect,
    near: j.camera.near,
    far: j.camera.far,
  }
}

export interface PointSpec {
  id: string
  world?: number[]
  object?: string
  at?: number[]
  local?: number[]
  top?: boolean
  near?: number[]
}

export function resolvePoints(specs: PointSpec[]): { id: string; world?: number[]; error?: string }[] {
  const { THREE, scene } = (window as any).__3jays
  return specs.map((spec) => {
    if (spec.world) return { id: spec.id, world: spec.world }
    const object = spec.object ? scene.getObjectByName(spec.object) : null
    if (!object) return { id: spec.id, error: `no object named "${spec.object}"` }
    object.updateWorldMatrix(true, true)
    if (spec.local) return { id: spec.id, world: object.localToWorld(new THREE.Vector3(...spec.local)).toArray() }
    if (spec.top) {
      let best: number[] | null = null
      const v = new THREE.Vector3()
      object.traverse((node: any) => {
        if (!node.isMesh || !node.visible) return
        const position = node.geometry.attributes.position
        for (let i = 0; i < position.count; i++) {
          v.fromBufferAttribute(position, i).applyMatrix4(node.matrixWorld)
          if (spec.near && Math.hypot(v.x - spec.near[0], v.z - spec.near[1]) > spec.near[2]) continue
          if (!best || v.y > best[1]) best = v.toArray()
        }
      })
      return best ? { id: spec.id, world: best } : { id: spec.id, error: `no vertices of "${spec.object}" near ${spec.near}` }
    }
    const box = new THREE.Box3().setFromObject(object, true)
    const at = spec.at ?? [0.5, 0.5, 0.5]
    return { id: spec.id, world: [0, 1, 2].map((i) => box.min.getComponent(i) + at[i] * (box.max.getComponent(i) - box.min.getComponent(i))) }
  })
}

// Glows, glass and light washes (transparent and faint, or additive) don't hide what is behind them,
// so probes and masks look through them.
export function probe(points: number[][]) {
  const { THREE, scene, camera } = (window as any).__3jays
  const ray = new THREE.Raycaster()
  const hidden = (node: any): boolean => {
    for (let n = node; n; n = n.parent) {
      if (!n.visible) return true
    }
    if (!node.isMesh || node.userData?.measureSkip) return true
    const materials = Array.isArray(node.material) ? node.material : [node.material]
    return materials.every((m: any) => !m.visible || (m.transparent && (m.opacity < 0.35 || !m.depthWrite)) || m.blending === 2)
  }
  return points.map(([u, v]) => {
    ray.setFromCamera(new THREE.Vector2(u * 2 - 1, 1 - v * 2), camera)
    const hit = ray.intersectObjects(scene.children, true).find((h: any) => !hidden(h.object))
    if (!hit) return { uv: [u, v], hit: null }
    const owners: { name: string; local: number[]; at: number[] }[] = []
    for (let n = hit.object; n && n !== scene; n = n.parent) {
      if (!n.name) continue
      const box = new THREE.Box3().setFromObject(n, true)
      const size = box.getSize(new THREE.Vector3())
      owners.push({
        name: n.name,
        local: n.worldToLocal(hit.point.clone()).toArray(),
        at: [0, 1, 2].map((i) => (size.getComponent(i) > 1e-6 ? (hit.point.getComponent(i) - box.min.getComponent(i)) / size.getComponent(i) : 0.5)),
      })
      if (owners.length >= 4) break
    }
    return { uv: [u, v], hit: { world: hit.point.toArray(), distance: hit.distance, owners } }
  })
}

// Renders every mesh flat in its region's label (0 for background, 255 for meshes in no region)
// into an offscreen target, with no lighting, fog or post. Returns labels top row first, base64.
export function labelMask(args: { regions: { index: number; objects?: string[]; background?: boolean }[]; width: number; height: number }): string {
  const { THREE, scene, camera, renderer } = (window as any).__3jays
  const { width, height } = args
  const byName = new Map<string, number>()
  for (const region of args.regions) for (const name of region.objects ?? []) byName.set(name, region.index)
  const background = args.regions.find((r) => r.background)?.index ?? 0
  const OTHER = 255

  const hidden = (node: any): boolean => {
    if (!node.visible) return true
    if (node.userData?.measureSkip) return true
    if (!node.isMesh) return true
    const materials = Array.isArray(node.material) ? node.material : [node.material]
    return materials.every((m: any) => !m.visible || (m.transparent && (m.opacity < 0.35 || !m.depthWrite)) || m.blending === 2)
  }
  const cache = new Map<string, any>()
  const flat = (index: number, side: number) => {
    const key = `${index}:${side}`
    if (!cache.has(key)) {
      cache.set(key, new THREE.ShaderMaterial({
        vertexShader: '#include <common>\nvoid main() {\n#include <begin_vertex>\n#include <project_vertex>\n}',
        fragmentShader: `void main() { gl_FragColor = vec4(${(index / 255).toFixed(6)}, 0.0, 0.0, 1.0); }`,
        side,
      }))
    }
    return cache.get(key)
  }

  const restore: (() => void)[] = []
  scene.traverse((node: any) => {
    if (node === scene) return
    if (!node.isMesh) {
      if ((node.isPoints || node.isLine || node.isSprite) && node.visible) {
        node.visible = false
        restore.push(() => (node.visible = true))
      }
      return
    }
    if (hidden(node)) {
      if (node.visible) {
        node.visible = false
        restore.push(() => (node.visible = true))
      }
      return
    }
    let index = OTHER
    for (let n = node; n && n !== scene; n = n.parent) {
      if (byName.has(n.name)) {
        index = byName.get(n.name)!
        break
      }
    }
    const original = node.material
    const side = (Array.isArray(original) ? original[0] : original).side
    node.material = flat(index, side)
    restore.push(() => (node.material = original))
  })

  const target = new THREE.WebGLRenderTarget(width, height)
  const saved = { background: scene.background, fog: scene.fog, overrideMaterial: scene.overrideMaterial, clear: renderer.getClearColor(new THREE.Color()), alpha: renderer.getClearAlpha(), target: renderer.getRenderTarget() }
  scene.background = null
  scene.fog = null
  scene.overrideMaterial = null
  renderer.setClearColor(new THREE.Color(background / 255, 0, 0), 1)
  renderer.setRenderTarget(target)
  renderer.clear()
  renderer.render(scene, camera)
  const pixels = new Uint8Array(width * height * 4)
  renderer.readRenderTargetPixels(target, 0, 0, width, height, pixels)
  renderer.setRenderTarget(saved.target)
  renderer.setClearColor(saved.clear, saved.alpha)
  scene.background = saved.background
  scene.fog = saved.fog
  scene.overrideMaterial = saved.overrideMaterial
  for (const undo of restore) undo()
  target.dispose()
  for (const material of cache.values()) material.dispose()

  const labels = new Uint8Array(width * height)
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) labels[y * width + x] = pixels[((height - 1 - y) * width + x) * 4]
  }
  let binary = ''
  for (let i = 0; i < labels.length; i += 8192) binary += String.fromCharCode(...labels.subarray(i, i + 8192))
  return btoa(binary)
}

// Decodes an image and resamples it to width x height. Returns RGBA, base64, plus its natural size.
export async function imagePixels(args: { src: string; width?: number; height?: number }) {
  const image = new Image()
  image.src = args.src
  await image.decode()
  const width = args.width ?? image.naturalWidth
  const height = args.height ?? image.naturalHeight
  const canvas = Object.assign(document.createElement('canvas'), { width, height })
  const ctx = canvas.getContext('2d')!
  ctx.imageSmoothingQuality = 'high'
  ctx.drawImage(image, 0, 0, width, height)
  const data = ctx.getImageData(0, 0, width, height).data
  let binary = ''
  for (let i = 0; i < data.length; i += 8192) binary += String.fromCharCode(...data.subarray(i, i + 8192))
  return { natural: [image.naturalWidth, image.naturalHeight], rgba: btoa(binary) }
}

export interface Mark {
  uv: number[]
  color: string
  label?: string
  size?: number
}

export interface Stroke {
  uvs: number[][]
  color: string
  width?: number
  dash?: boolean
}

export interface Panel {
  src: string
  title: string
  dim: number
  crop?: number[]
  grid?: number
  marks: Mark[]
  strokes: Stroke[]
  links: { a: number[]; b: number[]; color: string }[]
}

// Draws panels side by side: an image (optionally cropped and gridded) with lines and labelled dots in
// its 0-1 coordinates. Returns a PNG data URL.
export async function drawPanels(args: { panels: Panel[]; height: number }) {
  const images = await Promise.all(args.panels.map(async (panel) => {
    const image = new Image()
    image.src = panel.src
    await image.decode()
    return image
  }))
  const H = args.height
  const sizes = args.panels.map((panel, i) => {
    const [u0, v0, u1, v1] = panel.crop ?? [0, 0, 1, 1]
    const w = images[i].naturalWidth * (u1 - u0)
    const h = images[i].naturalHeight * (v1 - v0)
    return { w: Math.round((H * w) / h), u0, v0, u1, v1 }
  })
  const top = 28
  const canvas = Object.assign(document.createElement('canvas'), { width: sizes.reduce((s, x) => s + x.w, 0) + 8 * (sizes.length - 1), height: H + top })
  const ctx = canvas.getContext('2d')!
  ctx.fillStyle = '#111'
  ctx.fillRect(0, 0, canvas.width, canvas.height)
  let left = 0
  args.panels.forEach((panel, i) => {
    const { w, u0, v0, u1, v1 } = sizes[i]
    const image = images[i]
    ctx.save()
    ctx.translate(left, top)
    ctx.beginPath()
    ctx.rect(0, 0, w, H)
    ctx.clip()
    ctx.drawImage(image, u0 * image.naturalWidth, v0 * image.naturalHeight, (u1 - u0) * image.naturalWidth, (v1 - v0) * image.naturalHeight, 0, 0, w, H)
    if (panel.dim > 0) {
      ctx.fillStyle = `rgba(0,0,0,${panel.dim})`
      ctx.fillRect(0, 0, w, H)
    }
    const X = (u: number) => ((u - u0) / (u1 - u0)) * w
    const Y = (v: number) => ((v - v0) / (v1 - v0)) * H
    if (panel.grid) {
      const step = panel.grid
      ctx.font = '11px monospace'
      for (let k = Math.ceil(u0 / step); k * step <= u1 + 1e-9; k++) {
        const u = k * step
        const major = Math.abs((u / (step * 5)) - Math.round(u / (step * 5))) < 1e-6
        ctx.strokeStyle = major ? 'rgba(255,255,0,0.8)' : 'rgba(255,255,0,0.35)'
        ctx.lineWidth = 1
        ctx.beginPath()
        ctx.moveTo(X(u), 0)
        ctx.lineTo(X(u), H)
        ctx.stroke()
        ctx.fillStyle = 'yellow'
        ctx.fillText(u.toFixed(3).replace(/0+$/, '').replace(/\.$/, ''), X(u) + 2, 11)
      }
      for (let k = Math.ceil(v0 / step); k * step <= v1 + 1e-9; k++) {
        const v = k * step
        const major = Math.abs((v / (step * 5)) - Math.round(v / (step * 5))) < 1e-6
        ctx.strokeStyle = major ? 'rgba(0,255,255,0.8)' : 'rgba(0,255,255,0.35)'
        ctx.beginPath()
        ctx.moveTo(0, Y(v))
        ctx.lineTo(w, Y(v))
        ctx.stroke()
        ctx.fillStyle = 'cyan'
        ctx.fillText(v.toFixed(3).replace(/0+$/, '').replace(/\.$/, ''), 2, Y(v) - 2)
      }
    }
    for (const stroke of panel.strokes) {
      ctx.strokeStyle = stroke.color
      ctx.lineWidth = stroke.width ?? 2
      ctx.setLineDash(stroke.dash ? [6, 4] : [])
      ctx.beginPath()
      stroke.uvs.forEach(([u, v], k) => (k ? ctx.lineTo(X(u), Y(v)) : ctx.moveTo(X(u), Y(v))))
      ctx.stroke()
    }
    ctx.setLineDash([])
    for (const link of panel.links) {
      ctx.strokeStyle = link.color
      ctx.lineWidth = 1.5
      ctx.beginPath()
      ctx.moveTo(X(link.a[0]), Y(link.a[1]))
      ctx.lineTo(X(link.b[0]), Y(link.b[1]))
      ctx.stroke()
    }
    ctx.font = '12px sans-serif'
    for (const mark of panel.marks) {
      ctx.fillStyle = mark.color
      ctx.beginPath()
      ctx.arc(X(mark.uv[0]), Y(mark.uv[1]), mark.size ?? 4, 0, Math.PI * 2)
      ctx.fill()
      if (mark.label) {
        ctx.fillStyle = 'rgba(0,0,0,0.6)'
        const width = ctx.measureText(mark.label).width
        ctx.fillRect(X(mark.uv[0]) + 6, Y(mark.uv[1]) - 10, width + 4, 14)
        ctx.fillStyle = mark.color
        ctx.fillText(mark.label, X(mark.uv[0]) + 8, Y(mark.uv[1]) + 1)
      }
    }
    ctx.restore()
    ctx.fillStyle = '#eee'
    ctx.font = '14px sans-serif'
    ctx.fillText(panel.title, left + 6, 19)
    left += w + 8
  })
  return canvas.toDataURL('image/png')
}
