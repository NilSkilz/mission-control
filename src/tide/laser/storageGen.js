// Laser-cut drawer cube generator (Kallax-style modules).
//
// Pure geometry, no React: params in, flat parts out, then nested onto bed-sized
// sheets and exported as DXF (R12 POLYLINE) or SVG, both in millimetres.
//
// Construction (outer W x H x D, material t):
//   - 2 sides (D x H), full height, finger-jointed to top + bottom.
//   - top + bottom (W x D) between the sides.
//   - rows-1 shelves, tabbed into slots in the sides.
//   - cols-1 dividers, tabbed into slots in top + bottom.
//   - shelves and dividers cross-lap (shelf slotted from the back, divider from the front).
//   - open back (a 330 square back won't fit a 300 bed); a small glue-on stop
//     strip per cell keeps drawers from sliding out the back.
//   - one drawer per cell: open-top finger-jointed box with a finger-pull notch.
//
// Panel convention: each panel is drawn around a "nominal" rectangle.
// Edge types: 'e' plain, 'f' fingers protrude outward by t, 'F' edge sits t
// outward with notches where the mating 'f' fingers land, 'T' tabs (like 'f'
// but they go into slots cut in a face rather than a corner). Finger layouts
// are symmetric (odd segment count, ends are gaps) so mating edges always match
// regardless of the direction they're walked.

const r = (n) => Math.round(n * 1000) / 1000

// Finger/gap segment boundaries along an edge of length L. Returns [a,b] finger spans.
export function fingerSpans(L, fw) {
  let n = Math.floor(L / fw)
  if (n % 2 === 0) n -= 1
  if (n < 3) n = 3
  const s = L / n
  const out = []
  for (let i = 1; i < n; i += 2) out.push([i * s, (i + 1) * s])
  return out
}

// Build a closed outline for a nominal w x h rectangle with typed edges.
// edges: [bottom, right, top, left], each { type, notches?: [{pos, width, depth, shape?}] }
// notches are cut inward from the edge line; pos = centre, measured from the edge's start
// (CCW walk: bottom L->R, right B->T, top R->L, left T->B).
export function panelOutline(w, h, edges, t, fw) {
  const corners = [[0, 0], [w, 0], [w, h], [0, h]]
  const dirs = [[1, 0], [0, 1], [-1, 0], [0, -1]]
  const lens = [w, h, w, h]
  const out = (e) => (e.type === 'F' ? t : 0)
  const pts = []
  for (let i = 0; i < 4; i++) {
    const e = edges[i]
    const prev = edges[(i + 3) % 4]
    const next = edges[(i + 1) % 4]
    const [dx, dy] = dirs[i]
    const [nx, ny] = [dy, -dx] // outward normal for a CCW rectangle
    const [sx, sy] = corners[i]
    const L = lens[i]
    const P = (along, off) => [sx + dx * along + nx * off, sy + dy * along + ny * off]
    const base = out(e)
    pts.push(P(-out(prev), base))
    if (e.type === 'f' || e.type === 'T' || e.type === 'F') {
      const hi = e.type === 'F' ? 0 : t // offset at the finger spans
      for (const [a, b] of fingerSpans(L, fw)) {
        pts.push(P(a, base), P(a, hi), P(b, hi), P(b, base))
      }
    } else if (e.notches && e.notches.length) {
      const ns = [...e.notches].sort((p, q) => p.pos - q.pos)
      for (const n of ns) {
        const a = n.pos - n.width / 2
        const b = n.pos + n.width / 2
        if (n.shape === 'arc') {
          // half-ellipse finger pull
          const steps = 24
          for (let k = 0; k <= steps; k++) {
            const th = Math.PI - (Math.PI * k) / steps
            pts.push(P(n.pos + Math.cos(th) * n.width / 2, -Math.sin(th) * n.depth))
          }
        } else {
          pts.push(P(a, 0), P(a, -n.depth), P(b, -n.depth), P(b, 0))
        }
      }
    }
    pts.push(P(L + out(next), base))
  }
  return clean(pts)
}

// Rectangular slots (holes) for tabs: line from (x0,y0) running `len` along axis,
// slot thickness t centred on the line, slots at the tab spans of an edge of length len.
function tabSlots(x0, y0, len, axis, t, fw) {
  return fingerSpans(len, fw).map(([a, b]) => {
    if (axis === 'x') return rect(x0 + a, y0 - t / 2, x0 + b, y0 + t / 2)
    return rect(x0 - t / 2, y0 + a, x0 + t / 2, y0 + b)
  })
}

const rect = (x0, y0, x1, y1) => [[x0, y0], [x1, y0], [x1, y1], [x0, y1]]

// Drop duplicate and collinear points.
function clean(pts) {
  const p = []
  for (const q of pts) {
    const last = p[p.length - 1]
    if (!last || Math.abs(last[0] - q[0]) > 1e-6 || Math.abs(last[1] - q[1]) > 1e-6) p.push([r(q[0]), r(q[1])])
  }
  if (p.length > 1 && Math.abs(p[0][0] - p[p.length - 1][0]) < 1e-6 && Math.abs(p[0][1] - p[p.length - 1][1]) < 1e-6) p.pop()
  let changed = true
  while (changed && p.length > 3) {
    changed = false
    for (let i = 0; i < p.length; i++) {
      const a = p[(i + p.length - 1) % p.length], b = p[i], c = p[(i + 1) % p.length]
      const cross = (b[0] - a[0]) * (c[1] - b[1]) - (b[1] - a[1]) * (c[0] - b[0])
      const dot = (b[0] - a[0]) * (c[0] - b[0]) + (b[1] - a[1]) * (c[1] - b[1])
      if (Math.abs(cross) < 1e-9 && dot > 0) { p.splice(i, 1); changed = true; break }
    }
  }
  return p
}

const area = (p) => p.reduce((s, a, i) => { const b = p[(i + 1) % p.length]; return s + a[0] * b[1] - b[0] * a[1] }, 0) / 2

// Miter offset; positive k grows a CCW polygon.
export function offsetPoly(poly, k) {
  if (!k) return poly
  const p = area(poly) < 0 ? [...poly].reverse() : poly
  const n = p.length
  const lines = p.map((a, i) => {
    const b = p[(i + 1) % n]
    const len = Math.hypot(b[0] - a[0], b[1] - a[1]) || 1
    const nx = (b[1] - a[1]) / len, ny = -(b[0] - a[0]) / len
    return { a: [a[0] + nx * k, a[1] + ny * k], d: [(b[0] - a[0]) / len, (b[1] - a[1]) / len] }
  })
  return lines.map((l2, i) => {
    const l1 = lines[(i + n - 1) % n]
    const den = l1.d[0] * l2.d[1] - l1.d[1] * l2.d[0]
    if (Math.abs(den) < 1e-9) return [r(l2.a[0]), r(l2.a[1])]
    const s = ((l2.a[0] - l1.a[0]) * l2.d[1] - (l2.a[1] - l1.a[1]) * l2.d[0]) / den
    return [r(l1.a[0] + l1.d[0] * s), r(l1.a[1] + l1.d[1] * s)]
  })
}

function parseRatios(str, n) {
  const v = String(str || '').split(/[\s,]+/).map(Number).filter((x) => x > 0)
  if (v.length !== n) return Array(n).fill(1)
  return v
}

export const DEFAULTS = {
  width: 330, height: 330, depth: 290,
  rows: 3, cols: 3, rowRatios: '', colRatios: '',
  thickness: 3, kerf: 0.15, finger: 10,
  drawers: true, gap: 0.75, topGap: 1.5, pull: 'notch', stops: true,
  sheetW: 385, sheetH: 300, margin: 3, spacing: 3,
}

// Returns { parts, cells, warnings, info }
export function generate(input) {
  const o = { ...DEFAULTS, ...input }
  const t = +o.thickness, fw = Math.max(+o.finger, 2 * t)
  const W = +o.width, H = +o.height, D = +o.depth
  const rows = Math.max(1, Math.floor(+o.rows)), cols = Math.max(1, Math.floor(+o.cols))
  const warnings = []
  const Wi = W - 2 * t, Hi = H - 2 * t

  const rr = parseRatios(o.rowRatios, rows), cr = parseRatios(o.colRatios, cols)
  const freeH = Hi - (rows - 1) * t, freeW = Wi - (cols - 1) * t
  const rowH = rr.map((x) => (freeH * x) / rr.reduce((a, b) => a + b, 0)) // bottom row first
  const colW = cr.map((x) => (freeW * x) / cr.reduce((a, b) => a + b, 0)) // left col first
  // Shelf k (1..rows-1) centre height measured from the inside of the bottom panel.
  const shelfY = [], divX = []
  { let y = 0; for (let k = 0; k < rows - 1; k++) { y += rowH[k]; shelfY.push(y + t / 2); y += t } }
  { let x = 0; for (let k = 0; k < cols - 1; k++) { x += colW[k]; divX.push(x + t / 2); x += t } }

  const parts = []
  const add = (name, outline, holes = [], qty = 1, note = '') => parts.push({ name, outline, holes, qty, note })
  const E = { type: 'e' }, f = { type: 'f' }, F = { type: 'F' }, T = { type: 'T' }

  // Sides: nominal D (x, 0 = front) by Hi (y). Top/bottom edges F. Slots for shelf tabs.
  add('side', panelOutline(D, Hi, [F, E, F, E], t, fw), shelfY.map((y) => tabSlots(0, y, D, 'x', t, fw)).flat(), 2)

  // Top + bottom: nominal Wi (x) by D (y, 0 = front). Left/right f. Slots for divider tabs.
  add('top / bottom', panelOutline(Wi, D, [E, f, E, f], t, fw), divX.map((x) => tabSlots(x, 0, D, 'y', t, fw)).flat(), 2)

  // Shelves: Wi x D, tabs left/right, cross-lap slots from the back edge (top edge in local coords).
  if (rows > 1) {
    const notches = divX.map((x) => ({ pos: Wi - x, width: t, depth: D / 2 }))
    add('shelf', panelOutline(Wi, D, [E, T, { type: 'e', notches }, T], t, fw), [], rows - 1)
  }
  // Dividers: D (x, 0 = front) by Hi (y), tabs top/bottom, cross-lap slots from the front edge (left edge, walked top->bottom).
  if (cols > 1) {
    const notches = shelfY.map((y) => ({ pos: Hi - y, width: t, depth: D / 2 }))
    add('divider', panelOutline(D, Hi, [T, E, T, { type: 'e', notches }], t, fw), [], cols - 1)
  }

  // Drawers.
  const stopDepth = o.stops ? t : 0
  const cells = []
  for (let ri = 0; ri < rows; ri++) for (let ci = 0; ci < cols; ci++) cells.push({ r: ri, c: ci, w: colW[ci], h: rowH[ri] })

  if (o.stops && o.drawers) {
    // One upright strip per cell, glued at the back of the cell floor. Grouped by width.
    const byW = new Map()
    for (const c of cells) { const k = r(c.w); byW.set(k, (byW.get(k) || 0) + 1) }
    for (const [w, n] of byW) add(`back stop ${Math.round(w)}mm`, rect(0, 0, w - 1, Math.min(15, Math.max(8, rowH[0] / 4))), [], n, 'glue upright at the back of each cell floor')
  }

  if (o.drawers) {
    const sizes = new Map()
    for (const c of cells) {
      const key = `${r(c.w)}x${r(c.h)}`
      if (!sizes.has(key)) sizes.set(key, { w: c.w, h: c.h, n: 0 })
      sizes.get(key).n++
    }
    let idx = 0
    for (const { w, h, n } of sizes.values()) {
      idx++
      const tag = sizes.size > 1 ? ` ${String.fromCharCode(64 + idx)}` : ''
      const Wd = w - 2 * o.gap, Hd = h - o.topGap, Dd = D - stopDepth - 1
      if (Wd < 4 * t + 10 || Hd < 3 * t + 10) { warnings.push(`cells are too small for drawers (${Math.round(w)} x ${Math.round(h)}mm)`); continue }
      const wN = Wd - 2 * t, dN = Dd - 2 * t, hN = Hd - t
      // Bottom: wN x dN, fingers all round.
      add(`drawer${tag} bottom`, panelOutline(wN, dN, [f, f, f, f], t, fw), [], n)
      // Front: wN x hN, bottom F, sides f, top plain with a pull notch.
      const pullW = Math.min(45, wN * 0.55), pullD = Math.min(16, hN * 0.4)
      const frontTop = o.pull === 'notch' ? { type: 'e', notches: [{ pos: wN / 2, width: pullW, depth: pullD, shape: 'arc' }] } : E
      const frontHoles = []
      if (o.pull === 'hole') {
        const hw = Math.min(40, wN * 0.5), hh = Math.min(12, hN * 0.3)
        const cy = hN - Math.max(hh, 8) - 4
        frontHoles.push(roundedSlot(wN / 2, cy, hw, hh))
      }
      add(`drawer${tag} front`, panelOutline(wN, hN, [F, f, frontTop, f], t, fw), frontHoles, n)
      add(`drawer${tag} back`, panelOutline(wN, hN, [F, f, E, f], t, fw), [], n)
      add(`drawer${tag} side`, panelOutline(dN, hN, [F, F, E, F], t, fw), [], 2 * n)
    }
  }

  // Kerf + bbox.
  const k = (+o.kerf || 0) / 2
  for (const p of parts) {
    p.cutOutline = offsetPoly(p.outline, k)
    p.cutHoles = p.holes.map((h) => offsetPoly(h, -k))
    const xs = p.cutOutline.map((q) => q[0]), ys = p.cutOutline.map((q) => q[1])
    p.minX = Math.min(...xs); p.minY = Math.min(...ys)
    p.w = Math.max(...xs) - p.minX; p.h = Math.max(...ys) - p.minY
  }

  const info = {
    cellW: colW, cellH: rowH,
    drawer: o.drawers ? cells.map((c) => ({ ...c, Wd: c.w - 2 * o.gap, Hd: c.h - o.topGap, Dd: D - stopDepth - 1 })) : [],
    totalParts: parts.reduce((s, p) => s + p.qty, 0),
  }
  if (colW.some((x) => x < 20) || rowH.some((x) => x < 20)) warnings.push('some cells are under 20mm, check rows/columns')
  return { parts, warnings, info, params: o }
}

function roundedSlot(cx, cy, w, h) {
  const rr = h / 2, pts = [], steps = 12
  for (let i = 0; i <= steps; i++) { const a = -Math.PI / 2 + (Math.PI * i) / steps; pts.push([cx + w / 2 - rr + Math.cos(a) * rr, cy + Math.sin(a) * rr]) }
  for (let i = 0; i <= steps; i++) { const a = Math.PI / 2 + (Math.PI * i) / steps; pts.push([cx - w / 2 + rr + Math.cos(a) * rr, cy + Math.sin(a) * rr]) }
  return clean(pts)
}

// Shelf-pack every part instance onto sheets. Tries a few orientation strategies
// (best fit per part, all landscape, all portrait) and keeps whichever uses fewest sheets.
export function nest(parts, opts) {
  const uw = opts.sheetW - 2 * opts.margin, uh = opts.sheetH - 2 * opts.margin, sp = opts.spacing
  const per = (w, h) => Math.floor((uw + sp) / (w + sp)) * Math.floor((uh + sp) / (h + sp))
  const strategies = [
    (p, fits, fitsRot) => fitsRot && (!fits || per(p.h, p.w) > per(p.w, p.h)),
    (p, fits, fitsRot) => fitsRot && (!fits || p.w < p.h),
    (p, fits, fitsRot) => fitsRot && (!fits || p.w > p.h),
  ]
  let best = null
  for (const choose of strategies) {
    const res = nestWith(parts, opts, choose)
    if (!best || res.sheets.length < best.sheets.length) best = res
  }
  return best
}

function nestWith(parts, { sheetW, sheetH, margin, spacing }, choose) {
  const uw = sheetW - 2 * margin, uh = sheetH - 2 * margin
  const items = []
  const tooBig = []
  for (const p of parts) {
    for (let i = 0; i < p.qty; i++) {
      const fits = p.w <= uw && p.h <= uh
      const fitsRot = p.h <= uw && p.w <= uh
      if (!fits && !fitsRot) { if (i === 0) tooBig.push(p); continue }
      const rot = choose(p, fits, fitsRot)
      items.push({ p, rot, w: rot ? p.h : p.w, h: rot ? p.w : p.h, n: i + 1 })
    }
  }
  items.sort((a, b) => b.h - a.h || b.w - a.w)
  const sheets = []
  const place = (it) => {
    for (const s of sheets) {
      for (const row of s.rows) {
        if (it.h <= row.h && row.x + it.w <= uw) { s.items.push({ ...it, x: margin + row.x, y: margin + row.y }); row.x += it.w + spacing; return }
      }
      if (s.nextY + it.h <= uh) {
        const row = { y: s.nextY, h: it.h, x: it.w + spacing }
        s.rows.push(row); s.items.push({ ...it, x: margin, y: margin + row.y }); s.nextY += it.h + spacing; return
      }
    }
    sheets.push({ rows: [{ y: 0, h: it.h, x: it.w + spacing }], nextY: it.h + spacing, items: [{ ...it, x: margin, y: margin }] })
  }
  items.forEach(place)
  return { sheets: sheets.map((s) => ({ items: s.items, w: sheetW, h: sheetH })), tooBig }
}

// Transform a part's polygons into sheet coordinates for a placed item.
export function placedPolys(it) {
  const { p, rot, x, y } = it
  const tf = ([px, py]) => {
    const lx = px - p.minX, ly = py - p.minY
    return rot ? [r(x + (p.h - ly)), r(y + lx)] : [r(x + lx), r(y + ly)]
  }
  return [p.cutOutline.map(tf), ...p.cutHoles.map((h) => h.map(tf))]
}

export function sheetToDXF(sheet) {
  const L = ['0', 'SECTION', '2', 'HEADER', '9', '$ACADVER', '1', 'AC1009', '9', '$INSUNITS', '70', '4', '0', 'ENDSEC',
    '0', 'SECTION', '2', 'ENTITIES']
  for (const it of sheet.items) {
    for (const poly of placedPolys(it)) {
      L.push('0', 'POLYLINE', '8', 'CUT', '66', '1', '70', '1', '10', '0', '20', '0', '30', '0')
      for (const [x, y] of poly) L.push('0', 'VERTEX', '8', 'CUT', '10', x.toFixed(3), '20', y.toFixed(3), '30', '0')
      L.push('0', 'SEQEND', '8', 'CUT')
    }
  }
  L.push('0', 'ENDSEC', '0', 'EOF')
  return L.join('\n') + '\n'
}

// SVG with y flipped (DXF is y-up, SVG y-down). `preview` adds the sheet outline and labels.
export function sheetToSVG(sheet, { preview = false } = {}) {
  const { w, h } = sheet
  const path = (poly) => 'M' + poly.map(([x, y]) => `${x},${r(h - y)}`).join('L') + 'Z'
  const body = sheet.items.map((it) => {
    const d = placedPolys(it).map(path).join(' ')
    const label = preview
      ? `<text x="${r(it.x + it.w / 2)}" y="${r(h - (it.y + it.h / 2))}" font-size="${Math.min(12, it.w / 8, it.h / 2.5).toFixed(1)}" text-anchor="middle" dominant-baseline="middle" fill="currentColor" opacity="0.55" font-family="sans-serif">${it.p.name}</text>`
      : ''
    return `<path d="${d}" fill="${preview ? 'rgba(201,160,110,0.28)' : 'none'}" fill-rule="evenodd" stroke="${preview ? 'currentColor' : '#ff0000'}" stroke-width="${preview ? 0.6 : 0.1}"/>${label}`
  }).join('\n')
  const frame = preview ? `<rect x="0" y="0" width="${w}" height="${h}" fill="none" stroke="currentColor" stroke-opacity="0.35" stroke-dasharray="4 3"/>` : ''
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${w}mm" height="${h}mm" viewBox="0 0 ${w} ${h}">${frame}\n${body}\n</svg>\n`
}

// Minimal store-only ZIP so "download all" is one file. No deps.
const CRC = (() => { const t = new Uint32Array(256); for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; t[n] = c >>> 0 } return t })()
const crc32 = (u8) => { let c = 0xffffffff; for (const b of u8) c = CRC[(c ^ b) & 0xff] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0 }
export function zip(files) {
  const enc = new TextEncoder()
  const chunks = [], central = []
  let offset = 0
  for (const { name, data } of files) {
    const nm = enc.encode(name), body = typeof data === 'string' ? enc.encode(data) : data
    const crc = crc32(body)
    const hdr = new DataView(new ArrayBuffer(30))
    hdr.setUint32(0, 0x04034b50, true); hdr.setUint16(4, 20, true); hdr.setUint32(14, crc, true)
    hdr.setUint32(18, body.length, true); hdr.setUint32(22, body.length, true); hdr.setUint16(26, nm.length, true)
    chunks.push(new Uint8Array(hdr.buffer), nm, body)
    const c = new DataView(new ArrayBuffer(46))
    c.setUint32(0, 0x02014b50, true); c.setUint16(4, 20, true); c.setUint16(6, 20, true); c.setUint32(16, crc, true)
    c.setUint32(20, body.length, true); c.setUint32(24, body.length, true); c.setUint16(28, nm.length, true); c.setUint32(42, offset, true)
    central.push(new Uint8Array(c.buffer), nm)
    offset += 30 + nm.length + body.length
  }
  const csize = central.reduce((s, a) => s + a.length, 0)
  const end = new DataView(new ArrayBuffer(22))
  end.setUint32(0, 0x06054b50, true); end.setUint16(8, files.length, true); end.setUint16(10, files.length, true)
  end.setUint32(12, csize, true); end.setUint32(16, offset, true)
  return new Blob([...chunks, ...central, new Uint8Array(end.buffer)], { type: 'application/zip' })
}

// Two small plates with a mating finger joint plus a tab-and-slot pair, cut with the
// same thickness/kerf/finger settings, so the fit can be checked before a full run.
export function testJoint(input) {
  const o = { ...DEFAULTS, ...input }
  const t = +o.thickness, fw = Math.max(+o.finger, 2 * t), L = Math.max(5 * fw, 50)
  const E = { type: 'e' }
  const parts = [
    { name: 'test A (fingers + tab)', outline: panelOutline(L, 30, [E, E, { type: 'f' }, { type: 'T' }], t, fw), holes: [], qty: 1 },
    { name: 'test B (corner)', outline: panelOutline(L, 30, [{ type: 'F' }, E, E, E], t, fw), holes: [], qty: 1 },
    { name: 'test C (slots)', outline: rect(0, 0, 30 + 2 * t, 30 + t), holes: tabSlots(15 + t, 0, 30, 'y', t, fw).map((h) => h.map(([x, y]) => [x, y + t / 2])), qty: 1 },
  ]
  const k = (+o.kerf || 0) / 2
  for (const p of parts) {
    p.cutOutline = offsetPoly(p.outline, k)
    p.cutHoles = p.holes.map((h) => offsetPoly(h, -k))
    const xs = p.cutOutline.map((q) => q[0]), ys = p.cutOutline.map((q) => q[1])
    p.minX = Math.min(...xs); p.minY = Math.min(...ys)
    p.w = Math.max(...xs) - p.minX; p.h = Math.max(...ys) - p.minY
  }
  return parts
}
