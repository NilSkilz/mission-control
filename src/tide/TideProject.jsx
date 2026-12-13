import { useEffect, useMemo, useState } from 'react'
import { Link, useParams } from 'react-router-dom'
import { Label, EmptyHint, formatGBP } from './widgets'
import {
  getProjectDetail, addProjectItem, updateProjectItem, deleteProjectItem,
  addProjectNote, deleteProjectNote,
} from '../lib/data'

// One project, opened up: a parts list you tick through need -> ordered ->
// delivered (or "have" for drawer stock), what you actually paid against the
// guide price, a running total, and a dated notes log. Per-person private,
// same as the shelf. Jarvis seeds and updates it via the X-Jarvis-Key API.

const STATUS = {
  need: { label: 'to buy', short: 'buy', accent: '#d9a05a' },
  ordered: { label: 'ordered', short: 'ordered', accent: '#6f8fc7' },
  delivered: { label: 'delivered', short: 'in', accent: '#5aa88c' },
  have: { label: 'have it', short: 'have', accent: '#8a8f99' },
}
const NEXT = { need: 'ordered', ordered: 'delivered', delivered: 'need', have: 'need' }
const FILTERS = [
  { key: 'all', label: 'all', test: () => true },
  { key: 'need', label: 'to buy', test: (i) => i.status === 'need' },
  { key: 'ordered', label: 'on the way', test: (i) => i.status === 'ordered' },
  { key: 'in', label: 'in hand', test: (i) => i.status === 'delivered' || i.status === 'have' },
]

const shortDate = (iso) => new Date(iso).toLocaleDateString('en-GB', { day: 'numeric', month: 'short' })
const noteDate = (iso) => new Date(iso).toLocaleString('en-GB', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' })
const hasNum = (v) => v !== null && v !== undefined && v !== ''

function StatusChip({ status, onClick }) {
  const s = STATUS[status] || STATUS.need
  const done = status === 'delivered' || status === 'have'
  return (
    <button
      type="button" onClick={onClick} title="tap to move it on"
      style={{
        flex: 'none', width: 74, padding: '6px 0', fontSize: 12, borderRadius: 999, cursor: 'pointer',
        border: `1px solid ${s.accent}`, background: done ? s.accent : 'none',
        color: done ? '#fff' : s.accent, fontWeight: 600,
      }}
    >
      {done ? '✓ ' : ''}{s.short}
    </button>
  )
}

function Tile({ label, value, sub, accent }) {
  return (
    <div className="tide-card" style={{ padding: '12px 14px', flex: '1 1 0', minWidth: 0 }}>
      <div className="tide-sub" style={{ fontSize: 11.5 }}>{label}</div>
      <div style={{ fontSize: 21, fontWeight: 700, color: accent || 'var(--tide-ink)', marginTop: 2 }}>{value}</div>
      {sub && <div className="tide-sub" style={{ fontSize: 11.5, marginTop: 2 }}>{sub}</div>}
    </div>
  )
}

function ItemForm({ initial, sections, onSubmit, onCancel, onDelete, submitLabel }) {
  const [f, setF] = useState({
    name: initial?.name || '', section: initial?.section || '', url: initial?.url || '',
    qty: initial?.qty || 1, estCost: initial?.estCost ?? '', paid: initial?.paid ?? '',
    status: initial?.status || 'need', note: initial?.note || '',
  })
  const [busy, setBusy] = useState(false)
  const [err, setErr] = useState(null)
  const set = (k) => (e) => setF({ ...f, [k]: e.target.value })
  const submit = async (e) => {
    e.preventDefault()
    if (!f.name.trim()) return
    setBusy(true); setErr(null)
    try { await onSubmit(f) } catch (x) { setErr(x.message || 'save failed') }
    setBusy(false)
  }
  const row = { display: 'flex', gap: 8, marginTop: 8 }
  return (
    <form onSubmit={submit} className="tide-card" style={{ padding: 14 }} onClick={(e) => e.stopPropagation()}>
      <input className="tide-input" placeholder="part" value={f.name} onChange={set('name')} autoFocus />
      <input className="tide-input" style={{ marginTop: 8 }} placeholder="section (power, plug...)" list="tide-item-sections" value={f.section} onChange={set('section')} />
      <datalist id="tide-item-sections">{sections.map((s) => <option key={s} value={s} />)}</datalist>
      <input className="tide-input" style={{ marginTop: 8 }} placeholder="link (optional)" value={f.url} onChange={set('url')} inputMode="url" />
      <div style={row}>
        <input className="tide-input" style={{ width: 70 }} placeholder="qty" value={f.qty} onChange={set('qty')} inputMode="numeric" />
        <input className="tide-input" style={{ flex: 1, minWidth: 0 }} placeholder="guide £" value={f.estCost} onChange={set('estCost')} inputMode="decimal" />
        <input className="tide-input" style={{ flex: 1, minWidth: 0 }} placeholder="paid £" value={f.paid} onChange={set('paid')} inputMode="decimal" />
      </div>
      <textarea className="tide-input" style={{ marginTop: 8, minHeight: 50, resize: 'vertical', fontFamily: 'inherit', lineHeight: 1.5 }} placeholder="note (variant, size, where from...)" value={f.note} onChange={set('note')} />
      <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6, marginTop: 10 }}>
        {Object.entries(STATUS).map(([k, s]) => (
          <button
            key={k} type="button" onClick={() => setF({ ...f, status: k })}
            style={{
              padding: '5px 11px', fontSize: 12.5, borderRadius: 999, cursor: 'pointer', background: 'none',
              border: `1px solid ${f.status === k ? s.accent : 'var(--tide-card-border)'}`,
              color: f.status === k ? s.accent : 'var(--tide-faint)', fontWeight: f.status === k ? 600 : 400,
            }}
          >{s.label}</button>
        ))}
      </div>
      {err && <div style={{ color: '#d05a5a', fontSize: 12.5, marginTop: 8 }}>{err}</div>}
      <div style={{ display: 'flex', gap: 8, marginTop: 12, alignItems: 'center' }}>
        {onDelete && (
          <button type="button" onClick={onDelete} style={{ background: 'none', border: 'none', color: 'var(--tide-faint)', cursor: 'pointer', fontSize: 12.5 }}>delete</button>
        )}
        <div style={{ flex: 1 }} />
        <button type="button" className="tide-btn tide-btn-ghost" style={{ padding: '8px 14px' }} onClick={onCancel}>cancel</button>
        <button className="tide-btn tide-btn-primary" style={{ padding: '8px 16px' }} disabled={busy || !f.name.trim()}>{submitLabel}</button>
      </div>
    </form>
  )
}

function PaidInput({ item, onSave }) {
  const [v, setV] = useState(hasNum(item.paid) ? String(item.paid) : '')
  useEffect(() => { setV(hasNum(item.paid) ? String(item.paid) : '') }, [item.paid])
  const commit = () => {
    const now = v.trim()
    const before = hasNum(item.paid) ? String(item.paid) : ''
    if (now !== before) onSave({ paid: now === '' ? null : now })
  }
  return (
    <span style={{ display: 'inline-flex', alignItems: 'center', gap: 3 }} onClick={(e) => e.stopPropagation()}>
      <span className="tide-sub" style={{ fontSize: 12 }}>paid £</span>
      <input
        className="tide-input" value={v} onChange={(e) => setV(e.target.value)} onBlur={commit}
        onKeyDown={(e) => { if (e.key === 'Enter') e.currentTarget.blur() }}
        inputMode="decimal" placeholder="–"
        style={{ width: 64, padding: '3px 6px', fontSize: 13 }}
      />
    </span>
  )
}

// Short, tappable label for a part's link: "aliexpress", "amazon", etc.
function linkLabel(url) {
  try {
    const host = new URL(url).hostname.replace(/^www\./, '')
    const parts = host.split('.')
    const name = parts.length > 2 && /^(co|com|org|net)$/.test(parts[parts.length - 2]) ? parts[parts.length - 3] : parts[parts.length - 2]
    return name || 'link'
  } catch { return 'link' }
}

// Render plain text with any http(s) URLs (and markdown [text](url) links) as real links.
const LINK_RE = /\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)|(https?:\/\/[^\s<>()]+[^\s<>().,;:!?'"])/g
function Linkify({ text }) {
  if (!text) return null
  const out = []
  let last = 0
  let m
  LINK_RE.lastIndex = 0
  while ((m = LINK_RE.exec(text))) {
    if (m.index > last) out.push(text.slice(last, m.index))
    const href = m[2] || m[3]
    const label = m[1] || (linkLabel(href) + ' ↗')
    out.push(
      <a key={m.index} href={href} target="_blank" rel="noreferrer" onClick={(e) => e.stopPropagation()}
        style={{ color: 'var(--tide-accent-ink)', fontWeight: 600, textDecoration: 'underline', textUnderlineOffset: 2 }}>{label}</a>
    )
    last = m.index + m[0].length
  }
  if (last < text.length) out.push(text.slice(last))
  return <>{out}</>
}

function ItemRow({ item, sections, onPatch, onDelete }) {
  const [open, setOpen] = useState(false)
  const [editing, setEditing] = useState(false)
  if (editing) {
    return (
      <ItemForm
        initial={item} sections={sections} submitLabel="save"
        onSubmit={async (f) => { await onPatch(f); setEditing(false) }}
        onCancel={() => setEditing(false)} onDelete={onDelete}
      />
    )
  }
  const s = STATUS[item.status] || STATUS.need
  const done = item.status === 'delivered' || item.status === 'have'
  const when = item.status === 'delivered' && item.deliveredAt ? `in ${shortDate(item.deliveredAt)}`
    : item.status === 'ordered' && item.orderedAt ? `ordered ${shortDate(item.orderedAt)}` : null
  return (
    <div className="tide-card" style={{ padding: '10px 12px', cursor: 'pointer', borderLeft: `3px solid ${s.accent}` }} onClick={() => setOpen(!open)}>
      <div style={{ display: 'flex', gap: 10, alignItems: 'center' }}>
        <StatusChip status={item.status} onClick={(e) => { e.stopPropagation(); onPatch({ status: NEXT[item.status] || 'need' }) }} />
        <div style={{ flex: 1, minWidth: 0 }}>
          <div style={{ fontSize: 14, lineHeight: 1.35, color: 'var(--tide-ink)', opacity: done ? 0.6 : 1, textDecoration: done ? 'line-through' : 'none' }}>
            {item.qty > 1 && <b>{item.qty}× </b>}{item.name}
          </div>
          <div style={{ display: 'flex', flexWrap: 'wrap', gap: '4px 12px', alignItems: 'center', marginTop: 4 }}>
            {item.url && (
              <a
                href={item.url} target="_blank" rel="noreferrer" onClick={(e) => e.stopPropagation()}
                style={{ fontSize: 12, fontWeight: 600, color: 'var(--tide-accent-ink)', textDecoration: 'none', padding: '3px 9px', borderRadius: 999, border: '1px solid var(--tide-accent-ink)' }}
              >{linkLabel(item.url)} ↗</a>
            )}
            {hasNum(item.estCost) && <span className="tide-sub" style={{ fontSize: 12 }}>guide {formatGBP(item.estCost)}</span>}
            {item.status !== 'need' && <PaidInput item={item} onSave={onPatch} />}
            {when && <span className="tide-sub" style={{ fontSize: 12 }}>{when}</span>}
          </div>
        </div>
      </div>
      {open && (
        <>
          {item.note && <div className="tide-sub" style={{ marginTop: 8, fontSize: 13, lineHeight: 1.5, whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}><Linkify text={item.note} /></div>}
          <div style={{ display: 'flex', justifyContent: 'flex-end', marginTop: 8 }}>
            <button className="tide-btn tide-btn-ghost" style={{ padding: '5px 12px', fontSize: 12.5 }} onClick={(e) => { e.stopPropagation(); setEditing(true) }}>edit</button>
          </div>
        </>
      )}
    </div>
  )
}

function Notes({ notes, onAdd, onDelete }) {
  const [text, setText] = useState('')
  const [busy, setBusy] = useState(false)
  const add = async (e) => {
    e.preventDefault()
    if (!text.trim()) return
    setBusy(true)
    await onAdd(text.trim())
    setText(''); setBusy(false)
  }
  return (
    <div>
      <Label>notes · {notes.length}</Label>
      <form onSubmit={add} style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
        <textarea
          className="tide-input" value={text} onChange={(e) => setText(e.target.value)}
          placeholder="measured the shaft, it's 8mm..." style={{ minHeight: 60, resize: 'vertical', fontFamily: 'inherit', lineHeight: 1.5 }}
        />
        <button className="tide-btn tide-btn-primary" style={{ padding: '9px 16px', alignSelf: 'flex-end' }} disabled={busy || !text.trim()}>add note</button>
      </form>
      <div style={{ display: 'flex', flexDirection: 'column', gap: 8, marginTop: 12 }}>
        {notes.length === 0 && <EmptyHint>no notes yet.</EmptyHint>}
        {notes.map((n) => (
          <div key={n.id} className="tide-card" style={{ padding: '10px 12px' }}>
            <div style={{ fontSize: 13.5, lineHeight: 1.5, whiteSpace: 'pre-wrap', overflowWrap: 'anywhere', color: 'var(--tide-ink)' }}><Linkify text={n.text} /></div>
            <div style={{ display: 'flex', marginTop: 6 }}>
              <span className="tide-sub" style={{ fontSize: 11.5, flex: 1 }}>{noteDate(n.createdAt)}</span>
              <button
                onClick={() => { if (window.confirm('Delete this note?')) onDelete(n.id) }}
                style={{ background: 'none', border: 'none', color: 'var(--tide-faint)', cursor: 'pointer', fontSize: 11.5 }}
              >delete</button>
            </div>
          </div>
        ))}
      </div>
    </div>
  )
}

export default function TideProject() {
  const { id } = useParams()
  const [state, setState] = useState({ loading: true, project: null, items: [], notes: [], error: null })
  const [filter, setFilter] = useState('all')
  const [adding, setAdding] = useState(false)

  const reload = async () => {
    try {
      const d = await getProjectDetail(id)
      setState({ loading: false, project: d.project, items: d.items || [], notes: d.notes || [], error: null })
    } catch (e) {
      setState((s) => ({ ...s, loading: false, error: e.message || 'not found' }))
    }
  }
  useEffect(() => { reload() }, [id])

  const sections = useMemo(() => [...new Set(state.items.map((i) => i.section).filter(Boolean))], [state.items])

  const totals = useMemo(() => {
    const t = { spent: 0, toBuy: 0, unpriced: 0, unpricedEst: 0, need: 0, ordered: 0, inHand: 0 }
    for (const i of state.items) {
      if (hasNum(i.paid)) t.spent += Number(i.paid)
      if (i.status === 'need') { t.need++; if (hasNum(i.estCost)) t.toBuy += Number(i.estCost) }
      if (i.status === 'ordered') t.ordered++
      if (i.status === 'delivered' || i.status === 'have') t.inHand++
      if ((i.status === 'ordered' || i.status === 'delivered') && !hasNum(i.paid)) {
        t.unpriced++
        if (hasNum(i.estCost)) t.unpricedEst += Number(i.estCost)
      }
    }
    t.projected = t.spent + t.unpricedEst + t.toBuy
    return t
  }, [state.items])

  // Optimistic patch so the status tap feels instant on a phone.
  const patch = async (itemId, p) => {
    setState((s) => ({ ...s, items: s.items.map((i) => (i.id === itemId ? { ...i, ...(p.status ? { status: p.status } : {}) } : i)) }))
    await updateProjectItem(id, itemId, p)
    reload()
  }
  const add = async (f) => { await addProjectItem(id, f); setAdding(false); reload() }
  const removeItem = async (itemId) => {
    if (!window.confirm('Delete this part?')) return
    await deleteProjectItem(id, itemId); reload()
  }

  if (state.loading) return <p className="tide-sub">loading…</p>
  if (state.error || !state.project) {
    return (
      <div>
        <Link to="/projects" className="tide-sub" style={{ textDecoration: 'none' }}>← projects</Link>
        <p className="tide-sub" style={{ marginTop: 14 }}>couldn't find that project.</p>
      </div>
    )
  }

  const p = state.project
  const f = FILTERS.find((x) => x.key === filter)
  const visible = state.items.filter(f.test)
  const groups = []
  for (const i of visible) {
    const key = i.section || 'other'
    let g = groups.find((x) => x.key === key)
    if (!g) groups.push((g = { key, items: [] }))
    g.items.push(i)
  }

  return (
    <div style={{ maxWidth: 720 }}>
      <Link to="/projects" className="tide-sub" style={{ textDecoration: 'none', fontSize: 13 }}>← projects</Link>
      <div className="tide-greet" style={{ fontSize: 'clamp(24px,5vw,30px)', marginTop: 6 }}><span className="tide-grad">{p.name}</span></div>
      <p className="tide-sub" style={{ marginTop: 6 }}>🔒 just you · {p.stage}{p.area ? ` · ${p.area}` : ''}</p>
      {p.nextStep && (
        <div style={{ marginTop: 8, fontSize: 14, lineHeight: 1.45, color: 'var(--tide-ink)' }}>
          <span style={{ color: 'var(--tide-accent-ink)', fontWeight: 600 }}>next → </span>{p.nextStep}
        </div>
      )}
      {p.blocker && <div style={{ marginTop: 4, fontSize: 13, color: '#d05a5a' }}>⛔ {p.blocker}</div>}

      {state.items.length > 0 && (
        <>
          <div style={{ display: 'flex', gap: 8, marginTop: 16 }}>
            <Tile label="spent" value={formatGBP(totals.spent)} accent="#5aa88c"
              sub={totals.unpriced ? `${totals.unpriced} ordered without a price` : 'from what you paid'} />
            <Tile label="still to buy" value={`~${formatGBP(totals.toBuy)}`} accent="#d9a05a" sub={`${totals.need} part${totals.need === 1 ? '' : 's'}, guide prices`} />
            <Tile label="all in" value={`~${formatGBP(totals.projected)}`} sub="spent + the rest" />
          </div>
          <div className="tide-sub" style={{ fontSize: 12.5, marginTop: 10 }}>
            <b style={{ color: STATUS.delivered.accent }}>{totals.inHand}</b> in hand · <b style={{ color: STATUS.ordered.accent }}>{totals.ordered}</b> on the way · <b style={{ color: STATUS.need.accent }}>{totals.need}</b> to buy
          </div>
        </>
      )}

      <div style={{ marginTop: 18 }}>
        <Label>parts · {state.items.length}</Label>
        <p className="tide-sub" style={{ marginTop: -4, marginBottom: 10, fontSize: 12.5 }}>tap the chip to move a part on: buy → ordered → in. Tap the row for notes and edit.</p>
        {state.items.length > 0 && (
          <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6, marginBottom: 12 }}>
            {FILTERS.map((x) => (
              <button
                key={x.key} type="button" onClick={() => setFilter(x.key)}
                style={{
                  padding: '5px 11px', fontSize: 12.5, borderRadius: 999, cursor: 'pointer', background: 'none',
                  border: `1px solid ${filter === x.key ? 'var(--tide-accent-ink)' : 'var(--tide-card-border)'}`,
                  color: filter === x.key ? 'var(--tide-accent-ink)' : 'var(--tide-faint)', fontWeight: filter === x.key ? 600 : 400,
                }}
              >{x.label}</button>
            ))}
          </div>
        )}
        {adding ? (
          <ItemForm sections={sections} submitLabel="add" onSubmit={add} onCancel={() => setAdding(false)} />
        ) : (
          <button className="tide-btn tide-btn-primary" style={{ padding: '10px 18px', width: '100%' }} onClick={() => setAdding(true)}>+ add a part</button>
        )}
        <div style={{ display: 'flex', flexDirection: 'column', gap: 18, marginTop: 14 }}>
          {state.items.length === 0 && <EmptyHint>no parts yet.</EmptyHint>}
          {state.items.length > 0 && visible.length === 0 && <EmptyHint>nothing in this view.</EmptyHint>}
          {groups.map((g) => (
            <div key={g.key}>
              <div className="tide-sub" style={{ fontSize: 12, fontWeight: 600, textTransform: 'uppercase', letterSpacing: 0.6, marginBottom: 6 }}>{g.key}</div>
              <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
                {g.items.map((i) => (
                  <ItemRow key={i.id} item={i} sections={sections} onPatch={(pp) => patch(i.id, pp)} onDelete={() => removeItem(i.id)} />
                ))}
              </div>
            </div>
          ))}
        </div>
      </div>

      <div style={{ marginTop: 28 }}>
        <Notes
          notes={state.notes}
          onAdd={async (t) => { await addProjectNote(id, t); reload() }}
          onDelete={async (nid) => { await deleteProjectNote(id, nid); reload() }}
        />
      </div>
    </div>
  )
}
