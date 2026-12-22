import { useEffect, useMemo, useState } from 'react'
import { Label, EmptyHint } from './widgets'
import { getStock, addStockItem, updateStockItem, deleteStockItem } from '../lib/data'

// Component stock: what's in the drawers, bins and bags, and where it lives.
// Per-person private like projects. Search-first, because the question is
// always "have I got a 10k / an ADS1115 / M3 heat-sets, and where?". Jarvis
// does the bulk entry from photos via the X-Jarvis-Key API; this page is for
// finding things and nudging counts.

const GROUPS = [
  { key: 'category', label: 'by type' },
  { key: 'location', label: 'by place' },
]

const pill = (on) => ({
  padding: '5px 11px', fontSize: 12.5, borderRadius: 999, cursor: 'pointer', background: 'none',
  border: `1px solid ${on ? 'var(--tide-accent-ink)' : 'var(--tide-card-border)'}`,
  color: on ? 'var(--tide-accent-ink)' : 'var(--tide-faint)', fontWeight: on ? 600 : 400,
})

const isLow = (i) => i.lowAt !== null && i.lowAt !== undefined && i.qty !== null && i.qty !== undefined && i.qty <= i.lowAt

function StockForm({ initial, categories, locations, onSubmit, onCancel, onDelete, submitLabel }) {
  const [f, setF] = useState({
    name: initial?.name || '', spec: initial?.spec || '', category: initial?.category || '',
    package: initial?.package || '', qty: initial?.qty ?? '', location: initial?.location || '',
    lowAt: initial?.lowAt ?? '', source: initial?.source || '', url: initial?.url || '', note: initial?.note || '',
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
      <input className="tide-input" placeholder="what is it (resistor, ESP32, heat-set insert...)" value={f.name} onChange={set('name')} autoFocus />
      <div style={row}>
        <input className="tide-input" style={{ flex: 1, minWidth: 0 }} placeholder="value / variant (10k, M3x5)" value={f.spec} onChange={set('spec')} />
        <input className="tide-input" style={{ width: 110 }} placeholder="package" value={f.package} onChange={set('package')} />
      </div>
      <div style={row}>
        <input className="tide-input" style={{ flex: 1, minWidth: 0 }} placeholder="type (passives...)" list="tide-stock-cats" value={f.category} onChange={set('category')} />
        <datalist id="tide-stock-cats">{categories.map((c) => <option key={c} value={c} />)}</datalist>
        <input className="tide-input" style={{ flex: 1, minWidth: 0 }} placeholder="where (bin A3...)" list="tide-stock-locs" value={f.location} onChange={set('location')} />
        <datalist id="tide-stock-locs">{locations.map((l) => <option key={l} value={l} />)}</datalist>
      </div>
      <div style={row}>
        <input className="tide-input" style={{ flex: 1, minWidth: 0 }} placeholder="qty (blank = some)" value={f.qty} onChange={set('qty')} inputMode="numeric" />
        <input className="tide-input" style={{ flex: 1, minWidth: 0 }} placeholder="warn at" value={f.lowAt} onChange={set('lowAt')} inputMode="numeric" />
      </div>
      <input className="tide-input" style={{ marginTop: 8 }} placeholder="from (aliexpress, salvage...)" value={f.source} onChange={set('source')} />
      <input className="tide-input" style={{ marginTop: 8 }} placeholder="link (optional)" value={f.url} onChange={set('url')} inputMode="url" />
      <textarea className="tide-input" style={{ marginTop: 8, minHeight: 46, resize: 'vertical', fontFamily: 'inherit', lineHeight: 1.5 }} placeholder="note" value={f.note} onChange={set('note')} />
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

function QtyControl({ item, onDelta }) {
  const btn = {
    width: 30, height: 30, borderRadius: 999, border: '1px solid var(--tide-card-border)', background: 'none',
    color: 'var(--tide-ink)', cursor: 'pointer', fontSize: 16, lineHeight: 1, padding: 0,
  }
  const counted = item.qty !== null && item.qty !== undefined
  return (
    <div style={{ display: 'flex', alignItems: 'center', gap: 6, flex: 'none' }} onClick={(e) => e.stopPropagation()}>
      {counted && <button type="button" style={btn} onClick={() => onDelta(-1)} aria-label="use one">−</button>}
      <div style={{ minWidth: 34, textAlign: 'center', fontWeight: 700, fontSize: 15, color: isLow(item) ? '#d05a5a' : 'var(--tide-ink)' }}>
        {counted ? item.qty : <span className="tide-sub" style={{ fontWeight: 400, fontSize: 12 }}>some</span>}
      </div>
      {counted && <button type="button" style={btn} onClick={() => onDelta(1)} aria-label="add one">+</button>}
    </div>
  )
}

function StockRow({ item, groupBy, categories, locations, onPatch, onDelete }) {
  const [open, setOpen] = useState(false)
  const [editing, setEditing] = useState(false)
  if (editing) {
    return (
      <StockForm
        initial={item} categories={categories} locations={locations} submitLabel="save"
        onSubmit={async (f) => { await onPatch(f); setEditing(false) }}
        onCancel={() => setEditing(false)} onDelete={onDelete}
      />
    )
  }
  // Show whichever of type/place isn't the current grouping, so the row always says where it is.
  const tag = groupBy === 'category' ? item.location : item.category
  return (
    <div className="tide-card" style={{ padding: '10px 12px', cursor: 'pointer', borderLeft: isLow(item) ? '3px solid #d05a5a' : undefined }} onClick={() => setOpen(!open)}>
      <div style={{ display: 'flex', gap: 10, alignItems: 'center' }}>
        <div style={{ flex: 1, minWidth: 0 }}>
          <div style={{ fontSize: 14, lineHeight: 1.35, color: 'var(--tide-ink)' }}>
            {item.name}{item.spec && <b> · {item.spec}</b>}
          </div>
          <div className="tide-sub" style={{ fontSize: 12, marginTop: 3, display: 'flex', flexWrap: 'wrap', gap: '2px 10px' }}>
            {tag && <span>{groupBy === 'category' ? '📍 ' : ''}{tag}</span>}
            {item.package && <span>{item.package}</span>}
            {isLow(item) && <span style={{ color: '#d05a5a' }}>running low</span>}
          </div>
        </div>
        <QtyControl item={item} onDelta={(d) => onPatch({ delta: d })} />
      </div>
      {open && (
        <>
          <div className="tide-sub" style={{ marginTop: 8, fontSize: 12.5, lineHeight: 1.6 }}>
            {item.location && <div>where: {item.location}</div>}
            {item.category && <div>type: {item.category}</div>}
            {item.source && <div>from: {item.source}</div>}
            {item.lowAt !== null && item.lowAt !== undefined && <div>warn at: {item.lowAt}</div>}
            {item.note && <div style={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere', marginTop: 4 }}>{item.note}</div>}
            {item.url && <a href={item.url} target="_blank" rel="noreferrer" onClick={(e) => e.stopPropagation()} style={{ color: 'var(--tide-accent-ink)', fontWeight: 600 }}>link ↗</a>}
          </div>
          <div style={{ display: 'flex', justifyContent: 'flex-end', marginTop: 8 }}>
            <button className="tide-btn tide-btn-ghost" style={{ padding: '5px 12px', fontSize: 12.5 }} onClick={(e) => { e.stopPropagation(); setEditing(true) }}>edit</button>
          </div>
        </>
      )}
    </div>
  )
}

export default function TideStock() {
  const [state, setState] = useState({ loading: true, items: [], categories: [], locations: [], error: null })
  const [q, setQ] = useState('')
  const [groupBy, setGroupBy] = useState('category')
  const [lowOnly, setLowOnly] = useState(false)
  const [adding, setAdding] = useState(false)

  const reload = async () => {
    try {
      const d = await getStock()
      setState({ loading: false, items: d.items || [], categories: d.categories || [], locations: d.locations || [], error: null })
    } catch (e) {
      setState((s) => ({ ...s, loading: false, error: e.message || 'failed to load' }))
    }
  }
  useEffect(() => { reload() }, [])

  // Search client-side: the whole stock is small enough, and it's instant on a phone.
  const visible = useMemo(() => {
    const terms = q.trim().toLowerCase().split(/\s+/).filter(Boolean)
    return state.items.filter((i) => {
      if (lowOnly && !isLow(i)) return false
      if (!terms.length) return true
      const hay = [i.name, i.spec, i.category, i.package, i.location, i.note, i.source].filter(Boolean).join(' ').toLowerCase()
      return terms.every((t) => hay.includes(t))
    })
  }, [state.items, q, lowOnly])

  const groups = useMemo(() => {
    const m = new Map()
    for (const i of visible) {
      const key = i[groupBy] || (groupBy === 'location' ? 'somewhere (unsorted)' : 'other')
      if (!m.has(key)) m.set(key, [])
      m.get(key).push(i)
    }
    return [...m.entries()].sort((a, b) => a[0].localeCompare(b[0]))
  }, [visible, groupBy])

  const lowCount = state.items.filter(isLow).length

  const patch = async (id, p) => {
    if ('delta' in p) {
      setState((s) => ({ ...s, items: s.items.map((i) => (i.id === id ? { ...i, qty: Math.max(0, (i.qty ?? 0) + p.delta) } : i)) }))
    }
    await updateStockItem(id, p)
    reload()
  }
  const add = async (f) => { await addStockItem(f); setAdding(false); reload() }
  const remove = async (id) => {
    if (!window.confirm('Remove this from stock?')) return
    await deleteStockItem(id); reload()
  }

  return (
    <div style={{ maxWidth: 720 }}>
      <div className="tide-greet" style={{ fontSize: 'clamp(24px,5vw,30px)' }}><span className="tide-grad">stock</span></div>
      <p className="tide-sub" style={{ marginTop: 6 }}>
        🔒 just you · {state.items.length} thing{state.items.length === 1 ? '' : 's'} in {state.locations.length} place{state.locations.length === 1 ? '' : 's'}
        {lowCount > 0 && <> · <span style={{ color: '#d05a5a' }}>{lowCount} running low</span></>}
      </p>
      <p className="tide-sub" style={{ fontSize: 12.5, marginTop: 2 }}>Fastest way in: photo a bag, bin or drawer to Jarvis on Telegram and say where it lives.</p>

      <input
        className="tide-input" style={{ marginTop: 14, fontSize: 15 }} placeholder="search: 10k, esp32, m3, bin a3…"
        value={q} onChange={(e) => setQ(e.target.value)} type="search"
      />
      <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6, marginTop: 10 }}>
        {GROUPS.map((g) => <button key={g.key} type="button" style={pill(groupBy === g.key)} onClick={() => setGroupBy(g.key)}>{g.label}</button>)}
        {lowCount > 0 && <button type="button" style={pill(lowOnly)} onClick={() => setLowOnly(!lowOnly)}>running low</button>}
      </div>

      <div style={{ marginTop: 14 }}>
        {adding ? (
          <StockForm categories={state.categories} locations={state.locations} submitLabel="add" onSubmit={add} onCancel={() => setAdding(false)} />
        ) : (
          <button className="tide-btn tide-btn-primary" style={{ padding: '10px 18px', width: '100%' }} onClick={() => setAdding(true)}>+ add something</button>
        )}
      </div>

      <div style={{ display: 'flex', flexDirection: 'column', gap: 18, marginTop: 16 }}>
        {state.loading && <p className="tide-sub">loading…</p>}
        {state.error && <p className="tide-sub">{state.error}</p>}
        {!state.loading && state.items.length === 0 && <EmptyHint>nothing logged yet.</EmptyHint>}
        {state.items.length > 0 && visible.length === 0 && <EmptyHint>nothing matches. Probably need to buy it.</EmptyHint>}
        {groups.map(([key, items]) => (
          <div key={key}>
            <Label>{key} · {items.length}</Label>
            <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
              {items.map((i) => (
                <StockRow
                  key={i.id} item={i} groupBy={groupBy} categories={state.categories} locations={state.locations}
                  onPatch={(p) => patch(i.id, p)} onDelete={() => remove(i.id)}
                />
              ))}
            </div>
          </div>
        ))}
      </div>
    </div>
  )
}
