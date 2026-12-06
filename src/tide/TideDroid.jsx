import { useEffect, useMemo, useRef, useState } from 'react'
import { Label } from './widgets'
import { authHeaders } from '../lib/data'

// "droid": an HCR-style R2 vocaliser panel. Four emotion LEDs (Happy, Mad,
// Sad, Scared), each tapped up to level 3 and freely combined; Improv builds a
// fresh phrase from the blend, Canon plays HCR's own rebuilds of R2's film
// lines, Muse lets him chatter on his own, Electrocute is the zap. Audio comes
// from the droidspeak server on the Jarvis box via the parents-only
// /api/family/droid proxy (the clip library is house-use-only app audio).
// The Voice switch flips between HCR's clips and our own MarcDuino slice
// library (lib=md: 630 slices, auto-tagged; Canon is HCR-only).

const API = `${import.meta.env.VITE_API_URL || ''}/api/family/droid`

const LEDS = [
  { key: 'happy', q: 'h', label: 'Happy', color: '#f2c94c' },
  { key: 'angry', q: 'a', label: 'Mad', color: '#eb5757' },
  { key: 'sad', q: 's', label: 'Sad', color: '#4f8fe8' },
  { key: 'scared', q: 'sc', label: 'Scared', color: '#9b6bd9' },
]
const FILMS = { 1: 'I', 2: 'II', 3: 'III', 4: 'IV', 5: 'V', 6: 'VI', 7: 'VII', 8: 'VIII', 9: 'IX' }
const ZERO = { happy: 0, angry: 0, sad: 0, scared: 0 }

function Led({ led, level, onTap }) {
  const on = level > 0
  return (
    <button
      type="button" onClick={onTap}
      style={{
        position: 'relative', padding: '18px 10px 14px', borderRadius: 18, cursor: 'pointer',
        border: `2px solid ${on ? led.color : 'var(--tide-card-border)'}`,
        background: on ? `${led.color}${['00', '26', '4d', '80'][level]}` : 'none',
        boxShadow: on ? `0 0 ${8 + level * 8}px ${led.color}88` : 'none',
        color: on ? 'var(--tide-ink)' : 'var(--tide-faint)', fontSize: 17, fontWeight: 700,
        transition: 'all .15s ease', WebkitTapHighlightColor: 'transparent',
      }}
    >
      {led.label}
      <div style={{ display: 'flex', gap: 6, justifyContent: 'center', marginTop: 8 }}>
        {[1, 2, 3].map((i) => (
          <span key={i} style={{ width: 9, height: 9, borderRadius: 9, background: level >= i ? led.color : 'var(--tide-card-border)' }} />
        ))}
      </div>
    </button>
  )
}

function Seg({ value, options, onChange }) {
  return (
    <div style={{ display: 'flex', border: '1px solid var(--tide-card-border)', borderRadius: 999, overflow: 'hidden' }}>
      {options.map(([v, label]) => (
        <button
          key={v} type="button" onClick={() => onChange(v)}
          style={{
            flex: 1, padding: '8px 14px', fontSize: 14, border: 'none', cursor: 'pointer',
            background: value === v ? 'var(--tide-accent-ink)' : 'none',
            color: value === v ? '#fff' : 'var(--tide-faint)', fontWeight: value === v ? 700 : 400,
          }}
        >{label}</button>
      ))}
    </div>
  )
}

export default function TideDroid() {
  const [lv, setLv] = useState(ZERO)
  const [mode, setMode] = useState('improv')
  const [lib, setLib] = useState(() => localStorage.getItem('tide-droid-lib') || 'hcr')
  const [out, setOut] = useState('phone')
  const [pitch, setPitch] = useState(0)
  const [speed, setSpeed] = useState(1)
  const [muse, setMuse] = useState(false)
  const [busy, setBusy] = useState(false)
  const [status, setStatus] = useState('')
  const [lines, setLines] = useState(null)
  const [search, setSearch] = useState('')
  const ctx = useRef(null)
  const last = useRef(null)
  const src = useRef(null)
  const seed = useRef(Math.floor(Math.random() * 1e6))
  const live = useRef({})
  live.current = { lv, pitch, speed, out, lib }
  useEffect(() => { localStorage.setItem('tide-droid-lib', lib); if (lib === 'md') setMode('improv') }, [lib])

  // Web Audio, unlocked on the first tap (iOS won't play after an await otherwise)
  const unlock = () => {
    if (!ctx.current) ctx.current = new (window.AudioContext || window.webkitAudioContext)()
    if (ctx.current.state === 'suspended') ctx.current.resume()
  }
  const playBuffer = (buf) => {
    try { src.current?.stop() } catch {}
    const s = ctx.current.createBufferSource()
    s.buffer = buf; s.connect(ctx.current.destination); s.start()
    src.current = s
  }

  const params = (extra = {}) => {
    const { lv: l, pitch: p, speed: sp, lib: lb } = live.current
    const q = { seed: seed.current++, pitch: p, speed: sp, ...extra }
    if (lb === 'md') q.lib = 'md'
    if (!extra.canon && !extra.zap) {
      const any = LEDS.some((x) => l[x.key] > 0)
      if (any) LEDS.forEach((x) => { q[x.q] = l[x.key] })
      else q.mood = 'chatty'
    }
    return q
  }

  const say = async (extra = {}, { fromMuse = false } = {}) => {
    if (!fromMuse) unlock()
    const q = params(extra)
    if (live.current.out === 'dome') {
      setBusy(true)
      try {
        const r = await fetch(`${API}/dome`, { method: 'POST', headers: authHeaders({ 'Content-Type': 'application/json' }), body: JSON.stringify(q) })
        setStatus(r.ok ? 'playing on the dome' : 'the dome didn\'t answer')
      } catch { setStatus('the dome didn\'t answer') }
      setBusy(false)
      return
    }
    setBusy(true)
    try {
      const r = await fetch(`${API}/tts?${new URLSearchParams(q)}`, { headers: authHeaders() })
      if (!r.ok) throw new Error(r.status === 502 ? 'R2 is offline (droid server unreachable)' : `HTTP ${r.status}`)
      const line = decodeURIComponent(r.headers.get('X-Droid-Line') || '')
      const buf = await ctx.current.decodeAudioData(await r.arrayBuffer())
      last.current = buf
      playBuffer(buf)
      setStatus(extra.canon ? `“${line || 'film line'}”` : extra.zap ? 'bzzzzt' : `${buf.duration.toFixed(1)}s`)
    } catch (e) {
      setStatus(e.message || 'something went wrong')
    }
    setBusy(false)
  }

  const again = () => { unlock(); if (last.current) playBuffer(last.current) }

  // Muse: R2 chatters on his own every few seconds while it's on
  useEffect(() => {
    if (!muse) return undefined
    let t
    const tick = () => { say({}, { fromMuse: true }); t = setTimeout(tick, 3500 + Math.random() * 5000) }
    t = setTimeout(tick, 600)
    return () => clearTimeout(t)
  }, [muse]) // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    if (mode !== 'canon' || lines) return
    fetch(`${API}/canon`, { headers: authHeaders() })
      .then((r) => (r.ok ? r.json() : Promise.reject(new Error(`HTTP ${r.status}`))))
      .then((d) => setLines(d.lines || []))
      .catch(() => setLines([]))
  }, [mode, lines])

  const tapLed = (k) => { unlock(); setLv((p) => ({ ...p, [k]: (p[k] + 1) % 4 })) }
  const anyLit = LEDS.some((x) => lv[x.key] > 0)

  // Canon list: filter by text, then rank by how well each line's film scores match the lit LEDs
  const shown = useMemo(() => {
    if (!lines) return []
    const s = search.trim().toLowerCase()
    let xs = lines.filter((l) => !s || (l.line || '').toLowerCase().includes(s) || (l.scene || '').toLowerCase().includes(s))
    if (anyLit) {
      const score = (l) => LEDS.reduce((a, x) => a - Math.abs((l.scores?.[x.key] || 0) - lv[x.key]), 0)
      xs = xs.map((l) => ({ l, s: score(l) })).sort((a, b) => b.s - a.s).map((x) => x.l)
    }
    return xs.slice(0, 80)
  }, [lines, search, lv, anyLit])

  return (
    <div style={{ maxWidth: 560 }}>
      <div className="tide-greet" style={{ fontSize: 'clamp(24px,5vw,30px)' }}><span className="tide-grad">droid</span></div>
      <p className="tide-sub" style={{ marginTop: 6 }}>
        🔒 parents only · R2's vocaliser. Tap a mood up to three times, mix them, then let him speak.
      </p>

      <div className="tide-card" style={{ padding: 16, marginTop: 14 }}>
        <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 12 }}>
          {LEDS.map((x) => <Led key={x.key} led={x} level={lv[x.key]} onTap={() => tapLed(x.key)} />)}
        </div>
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginTop: 10 }}>
          <span className="tide-sub" style={{ fontSize: 12.5 }}>
            {anyLit ? LEDS.filter((x) => lv[x.key]).map((x) => `${x.label} ${lv[x.key]}`).join(' + ') : 'no mood lit: he just chats'}
          </span>
          {anyLit && (
            <button onClick={() => setLv(ZERO)} style={{ background: 'none', border: 'none', color: 'var(--tide-accent-ink)', cursor: 'pointer', fontSize: 13 }}>clear</button>
          )}
        </div>

        <div style={{ marginTop: 14 }}>
          <Seg value={lib} onChange={setLib} options={[['hcr', 'HCR voice'], ['md', 'MarcDuino voice']]} />
          {lib === 'md' && (
            <p className="tide-sub" style={{ fontSize: 12, marginTop: 6 }}>
              our 630 MarcDuino slices, auto-tagged (no hand tags yet). Canon is HCR-only.
            </p>
          )}
        </div>

        {lib === 'hcr' && (
          <div style={{ marginTop: 14 }}>
            <Seg value={mode} onChange={setMode} options={[['improv', 'Improv'], ['canon', 'Canon']]} />
          </div>
        )}

        {mode === 'improv' && (
          <button
            type="button" disabled={busy && out === 'dome'} onClick={() => say()}
            style={{
              width: '100%', marginTop: 14, padding: '22px 0', borderRadius: 20, border: 'none', cursor: 'pointer',
              fontSize: 20, fontWeight: 800, letterSpacing: 1, color: '#fff',
              background: 'linear-gradient(135deg, #3b6fd8, #6a8ff0)', boxShadow: '0 6px 18px #3b6fd855',
            }}
          >VOCALISE</button>
        )}

        <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr 1fr', gap: 8, marginTop: 12 }}>
          <button type="button" className={`tide-btn ${muse ? '' : 'tide-btn-ghost'}`} onClick={() => { unlock(); setMuse(!muse) }}>
            {muse ? 'Muse on' : 'Muse'}
          </button>
          <button type="button" className="tide-btn tide-btn-ghost" onClick={() => say({ zap: 1 })}>Electrocute</button>
          <button type="button" className="tide-btn tide-btn-ghost" disabled={!last.current || out === 'dome'} onClick={again}>Again</button>
        </div>

        <div style={{ marginTop: 14, display: 'grid', gap: 10 }}>
          <label style={{ display: 'flex', alignItems: 'center', gap: 10, fontSize: 13.5, color: 'var(--tide-faint)' }}>
            <span style={{ width: 46 }}>pitch</span>
            <input type="range" min={-6} max={6} step={0.5} value={pitch} onChange={(e) => setPitch(+e.target.value)} style={{ flex: 1 }} />
            <span style={{ width: 34, textAlign: 'right' }}>{pitch > 0 ? '+' : ''}{pitch}</span>
          </label>
          <label style={{ display: 'flex', alignItems: 'center', gap: 10, fontSize: 13.5, color: 'var(--tide-faint)' }}>
            <span style={{ width: 46 }}>speed</span>
            <input type="range" min={0.5} max={2} step={0.1} value={speed} onChange={(e) => setSpeed(+e.target.value)} style={{ flex: 1 }} />
            <span style={{ width: 34, textAlign: 'right' }}>{speed.toFixed(1)}x</span>
          </label>
        </div>

        <div style={{ display: 'flex', alignItems: 'center', gap: 10, marginTop: 14 }}>
          <div style={{ width: 170 }}><Seg value={out} onChange={setOut} options={[['phone', 'Phone'], ['dome', 'Dome']]} /></div>
          <span className="tide-sub" style={{ fontSize: 12.5, flex: 1, textAlign: 'right' }}>{busy ? '…' : status}</span>
        </div>
      </div>

      {mode === 'canon' && lib === 'hcr' && (
        <div style={{ marginTop: 18 }}>
          <Label>canon · R2's film lines, rebuilt the HCR way</Label>
          <input className="tide-input" placeholder="search ('I did it', 'hurry', 'Leia'...)" value={search} onChange={(e) => setSearch(e.target.value)} />
          <p className="tide-sub" style={{ fontSize: 12, marginTop: 6 }}>
            {lines === null ? 'loading…' : anyLit ? 'sorted by the lit moods' : `${lines.length} lines`}
          </p>
          <div style={{ display: 'grid', gap: 8, marginTop: 6 }}>
            {shown.map((l) => (
              <button
                key={l.id} type="button" className="tide-card" onClick={() => say({ canon: l.id })}
                style={{ textAlign: 'left', padding: '10px 14px', cursor: 'pointer', border: '1px solid var(--tide-card-border)' }}
              >
                <div style={{ display: 'flex', gap: 8, alignItems: 'baseline' }}>
                  <span style={{ fontWeight: 700, flex: 1, color: 'var(--tide-ink)' }}>{l.line ? `“${l.line}”` : l.scene}</span>
                  <span style={{ display: 'flex', gap: 3 }}>
                    {LEDS.filter((x) => l.scores?.[x.key]).map((x) => (
                      <span key={x.key} style={{ width: 8, height: 8, borderRadius: 8, background: x.color, opacity: 0.35 + 0.22 * l.scores[x.key] }} />
                    ))}
                  </span>
                  <span className="tide-sub" style={{ fontSize: 11.5 }}>Ep {FILMS[l.film] || l.film}</span>
                </div>
                {l.line && <div className="tide-sub" style={{ fontSize: 12, marginTop: 2 }}>{l.scene}</div>}
              </button>
            ))}
          </div>
        </div>
      )}
    </div>
  )
}
