import { useEffect, useMemo, useState } from 'react'
import { Label } from './widgets'
import { DEFAULTS, generate, nest, sheetToDXF, sheetToSVG, testJoint, zip } from './laser/storageGen'

// Laser drawer-cube generator. Rob's ask (22 Dec 2026): the Etsy "12 modular
// drawer boxes" files are 330mm cubes and won't fit the xTool M1 bed, so this
// builds the same idea to any size: rows x columns of drawers in a finger-jointed
// carcass, nested onto bed-sized sheets, exported as DXF/SVG. All client-side.

const STORE = 'tide.laser.params.v1'

const pill = (on) => ({
  padding: '5px 11px', fontSize: 12.5, borderRadius: 999, cursor: 'pointer', background: 'none',
  border: `1px solid ${on ? 'var(--tide-accent-ink)' : 'var(--tide-card-border)'}`,
  color: on ? 'var(--tide-accent-ink)' : 'var(--tide-faint)', fontWeight: on ? 600 : 400,
})

const PRESETS = [
  { label: 'kallax 3×3', p: { width: 330, height: 330, depth: 290, rows: 3, cols: 3, rowRatios: '', colRatios: '' } },
  { label: 'kallax 4×4', p: { width: 330, height: 330, depth: 290, rows: 4, cols: 4, rowRatios: '', colRatios: '' } },
  { label: 'kallax 4 tall', p: { width: 330, height: 330, depth: 290, rows: 4, cols: 1, rowRatios: '', colRatios: '' } },
  { label: 'kallax 2 deep', p: { width: 330, height: 330, depth: 290, rows: 2, cols: 1, rowRatios: '', colRatios: '' } },
  { label: 'mixed', p: { width: 330, height: 330, depth: 290, rows: 3, cols: 3, rowRatios: '2,1,1', colRatios: '' } },
]

function Num({ label, value, onChange, step = 1, min = 0, hint }) {
  return (
    <label style={{ display: 'flex', flexDirection: 'column', gap: 3, fontSize: 12.5, color: 'var(--tide-faint)' }}>
      {label}
      <input className="tide-input" type="number" inputMode="decimal" step={step} min={min} value={value}
        onChange={(e) => onChange(e.target.value === '' ? '' : Number(e.target.value))} style={{ fontSize: 15 }} />
      {hint && <span style={{ fontSize: 11 }}>{hint}</span>}
    </label>
  )
}

function Text({ label, value, onChange, placeholder }) {
  return (
    <label style={{ display: 'flex', flexDirection: 'column', gap: 3, fontSize: 12.5, color: 'var(--tide-faint)' }}>
      {label}
      <input className="tide-input" value={value} placeholder={placeholder} onChange={(e) => onChange(e.target.value)} style={{ fontSize: 15 }} />
    </label>
  )
}

const grid = { display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(120px, 1fr))', gap: 10 }

function download(name, blobOrText, type = 'application/octet-stream') {
  const blob = blobOrText instanceof Blob ? blobOrText : new Blob([blobOrText], { type })
  const a = document.createElement('a')
  a.href = URL.createObjectURL(blob)
  a.download = name
  document.body.appendChild(a); a.click(); a.remove()
  setTimeout(() => URL.revokeObjectURL(a.href), 2000)
}

// Front elevation: the carcass as you'd see it in the Kallax.
function FrontView({ p, info }) {
  const t = +p.thickness, W = +p.width, H = +p.height
  const cells = []
  let y = t
  info.cellH.forEach((h, ri) => {
    let x = t
    info.cellW.forEach((w, ci) => {
      cells.push({ x, y, w, h, key: `${ri}-${ci}` })
      x += w + t
    })
    y += h + t
  })
  return (
    <svg viewBox={`-4 -4 ${W + 8} ${H + 8}`} style={{ width: '100%', maxWidth: 320, display: 'block', color: 'var(--tide-ink, currentColor)' }}>
      <rect x="0" y="0" width={W} height={H} fill="rgba(201,160,110,0.55)" stroke="currentColor" strokeWidth="1" />
      {cells.map((c) => {
        const yy = H - c.y - c.h // svg y-down, bottom row first
        const pw = Math.min(45, c.w * 0.55), pd = Math.min(16, c.h * 0.4)
        return (
          <g key={c.key}>
            <rect x={c.x} y={yy} width={c.w} height={c.h} fill={p.drawers ? 'rgba(230,205,170,0.95)' : 'rgba(0,0,0,0.35)'} stroke="currentColor" strokeOpacity="0.5" strokeWidth="0.8" />
            {p.drawers && p.pull === 'notch' && <path d={`M${c.x + c.w / 2 - pw / 2},${yy} A${pw / 2},${pd} 0 0 0 ${c.x + c.w / 2 + pw / 2},${yy}`} fill="rgba(0,0,0,0.45)" />}
            {p.drawers && p.pull === 'hole' && <rect x={c.x + c.w / 2 - Math.min(40, c.w * 0.5) / 2} y={yy + 6} width={Math.min(40, c.w * 0.5)} height={Math.min(12, c.h * 0.3)} rx="5" fill="rgba(0,0,0,0.45)" />}
          </g>
        )
      })}
    </svg>
  )
}

export default function TideLaser() {
  const [p, setP] = useState(() => {
    try { return { ...DEFAULTS, ...JSON.parse(localStorage.getItem(STORE) || '{}') } } catch { return { ...DEFAULTS } }
  })
  useEffect(() => { try { localStorage.setItem(STORE, JSON.stringify(p)) } catch { /* private mode */ } }, [p])
  const set = (k) => (v) => setP((s) => ({ ...s, [k]: v }))
  const [showSheets, setShowSheets] = useState(false)

  const valid = ['width', 'height', 'depth', 'rows', 'cols', 'thickness', 'sheetW', 'sheetH'].every((k) => +p[k] > 0)
  const result = useMemo(() => {
    if (!valid) return null
    try {
      const g = generate(p)
      const n = nest(g.parts, g.params)
      return { ...g, ...n }
    } catch (e) {
      return { error: e.message }
    }
  }, [p, valid])

  const base = `drawers-${p.width}x${p.height}x${p.depth}-${p.rows}x${p.cols}-${p.thickness}mm`
  const allZip = (fmt) => {
    const files = result.sheets.map((s, i) => ({
      name: `${base}-sheet${String(i + 1).padStart(2, '0')}.${fmt}`,
      data: fmt === 'dxf' ? sheetToDXF(s) : sheetToSVG(s),
    }))
    download(`${base}-${fmt}.zip`, zip(files))
  }
  const testFile = (fmt) => {
    const parts = testJoint(p)
    const { sheets } = nest(parts, { ...p, sheetW: 200, sheetH: 120, margin: 3, spacing: 4 })
    download(`test-joint-${p.thickness}mm-kerf${p.kerf}.${fmt}`, fmt === 'dxf' ? sheetToDXF(sheets[0]) : sheetToSVG(sheets[0]))
  }

  const tooBig = result?.tooBig || []
  const d0 = result?.info?.drawer?.[0]
  const t = +p.thickness

  return (
    <div style={{ maxWidth: 760 }}>
      <div className="tide-greet" style={{ fontSize: 'clamp(24px,5vw,30px)' }}><span className="tide-grad">laser drawers</span></div>
      <p className="tide-sub" style={{ marginTop: 6 }}>
        Drawer cubes for the Kallax, sized to the M1 bed. Finger-jointed carcass, cross-lap shelves, one drawer per cell, DXF or SVG out.
      </p>

      <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6, marginTop: 12 }}>
        {PRESETS.map((pr) => <button key={pr.label} type="button" style={pill(false)} onClick={() => setP((s) => ({ ...s, ...pr.p }))}>{pr.label}</button>)}
        <button type="button" style={pill(false)} onClick={() => setP({ ...DEFAULTS })}>reset all</button>
      </div>

      <div className="tide-card" style={{ marginTop: 14, padding: 16 }}>
        <Label>outside size (mm)</Label>
        <div style={grid}>
          <Num label="width" value={p.width} onChange={set('width')} />
          <Num label="height" value={p.height} onChange={set('height')} />
          <Num label="depth" value={p.depth} onChange={set('depth')} hint="290 leaves bed margin" />
        </div>
        <Label style={{ marginTop: 14 }}>layout</Label>
        <div style={grid}>
          <Num label="rows" value={p.rows} onChange={set('rows')} min={1} />
          <Num label="columns" value={p.cols} onChange={set('cols')} min={1} />
          <Text label="row sizes (bottom up)" value={p.rowRatios} onChange={set('rowRatios')} placeholder="equal, or 2,1,1" />
          <Text label="column sizes (left→right)" value={p.colRatios} onChange={set('colRatios')} placeholder="equal, or 1,2" />
        </div>
        <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6, marginTop: 12 }}>
          <button type="button" style={pill(p.drawers)} onClick={() => set('drawers')(!p.drawers)}>{p.drawers ? '✓ drawers' : 'open shelves'}</button>
          {p.drawers && ['notch', 'hole', 'none'].map((k) => <button key={k} type="button" style={pill(p.pull === k)} onClick={() => set('pull')(k)}>pull: {k}</button>)}
          {p.drawers && <button type="button" style={pill(p.stops)} onClick={() => set('stops')(!p.stops)}>{p.stops ? '✓ back stops' : 'no back stops'}</button>}
        </div>
        <Label style={{ marginTop: 14 }}>material + machine</Label>
        <div style={grid}>
          <Num label="ply thickness" value={p.thickness} onChange={set('thickness')} step={0.05} hint="measure it, don't trust the label" />
          <Num label="kerf" value={p.kerf} onChange={set('kerf')} step={0.01} hint="M1 10W ≈ 0.1–0.15" />
          <Num label="finger width" value={p.finger} onChange={set('finger')} step={1} />
          <Num label="drawer side gap" value={p.gap} onChange={set('gap')} step={0.25} hint="each side" />
          <Num label="drawer top gap" value={p.topGap} onChange={set('topGap')} step={0.25} />
          <Num label="sheet width" value={p.sheetW} onChange={set('sheetW')} hint="M1 bed 385" />
          <Num label="sheet height" value={p.sheetH} onChange={set('sheetH')} hint="M1 bed 300" />
          <Num label="sheet margin" value={p.margin} onChange={set('margin')} step={0.5} />
        </div>
      </div>

      {!valid && <p className="tide-sub" style={{ marginTop: 12 }}>Fill in the sizes.</p>}
      {result?.error && <p className="tide-sub" style={{ marginTop: 12, color: '#d05a5a' }}>{result.error}</p>}

      {result && !result.error && (
        <>
          <div className="tide-card" style={{ marginTop: 14, padding: 16, display: 'flex', flexWrap: 'wrap', gap: 18, alignItems: 'flex-start' }}>
            <FrontView p={p} info={result.info} />
            <div style={{ flex: '1 1 220px', fontSize: 14, lineHeight: 1.6 }}>
              <div><b>{result.sheets.length}</b> sheet{result.sheets.length === 1 ? '' : 's'} of {p.sheetW}×{p.sheetH} · <b>{result.info.totalParts}</b> parts</div>
              <div>cells: {[...new Set(result.info.cellW.map(Math.round))].join(' / ')} wide × {[...new Set(result.info.cellH.map(Math.round))].join(' / ')} high</div>
              {d0 && <div>drawer inside ≈ {Math.round(d0.Wd - 2 * t)} × {Math.round(d0.Dd - 2 * t)} × {Math.round(d0.Hd - t)} mm{result.info.drawer.length > 1 && new Set(result.info.drawer.map((d) => `${Math.round(d.Wd)}x${Math.round(d.Hd)}`)).size > 1 ? ' (smallest row varies)' : ''}</div>}
              <div style={{ color: 'var(--tide-faint)', fontSize: 12.5, marginTop: 4 }}>
                Open back (a full back won't fit the bed). Glue the back stops upright at the rear of each cell floor.
              </div>
              {result.warnings.map((w) => <div key={w} style={{ color: '#d05a5a' }}>⚠ {w}</div>)}
              {tooBig.length > 0 && (
                <div style={{ color: '#d05a5a', marginTop: 6 }}>
                  ⚠ won't fit the sheet: {tooBig.map((x) => `${x.name} (${Math.round(x.w)}×${Math.round(x.h)})`).join(', ')}. Drop the depth or the size.
                </div>
              )}
            </div>
          </div>

          <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8, marginTop: 14 }}>
            <button className="tide-btn tide-btn-primary" style={{ padding: '10px 16px' }} disabled={tooBig.length > 0} onClick={() => allZip('dxf')}>⬇ all sheets · DXF (zip)</button>
            <button className="tide-btn" style={{ padding: '10px 16px' }} disabled={tooBig.length > 0} onClick={() => allZip('svg')}>⬇ all sheets · SVG (zip)</button>
            <button className="tide-btn tide-btn-ghost" style={{ padding: '10px 16px' }} onClick={() => testFile('svg')}>⬇ test joint first (SVG)</button>
            <button className="tide-btn tide-btn-ghost" style={{ padding: '10px 16px' }} onClick={() => testFile('dxf')}>test joint (DXF)</button>
          </div>
          <p className="tide-sub" style={{ fontSize: 12.5, marginTop: 8 }}>
            Cut the test joint first: if it's sloppy raise kerf, if it won't go together lower it (0.02 at a time). SVG imports into xTool Studio at true size; every line is a cut.
          </p>

          <div style={{ marginTop: 16 }}>
            <button type="button" style={pill(showSheets)} onClick={() => setShowSheets(!showSheets)}>{showSheets ? 'hide' : 'show'} the {result.sheets.length} sheets</button>
          </div>
          {showSheets && (
            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(230px, 1fr))', gap: 12, marginTop: 12 }}>
              {result.sheets.map((s, i) => (
                <div key={i} className="tide-card" style={{ padding: 10 }}>
                  <div style={{ width: '100%', color: 'var(--tide-faint)' }}
                    dangerouslySetInnerHTML={{ __html: sheetToSVG(s, { preview: true }).replace(/width="[^"]+mm" height="[^"]+mm"/, 'width="100%"') }} />
                  <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginTop: 6, fontSize: 12.5 }}>
                    <span>sheet {i + 1} · {s.items.length} part{s.items.length === 1 ? '' : 's'}</span>
                    <span style={{ display: 'flex', gap: 6 }}>
                      <button type="button" style={pill(false)} onClick={() => download(`${base}-sheet${String(i + 1).padStart(2, '0')}.dxf`, sheetToDXF(s))}>dxf</button>
                      <button type="button" style={pill(false)} onClick={() => download(`${base}-sheet${String(i + 1).padStart(2, '0')}.svg`, sheetToSVG(s), 'image/svg+xml')}>svg</button>
                    </span>
                  </div>
                </div>
              ))}
            </div>
          )}
        </>
      )}
    </div>
  )
}
