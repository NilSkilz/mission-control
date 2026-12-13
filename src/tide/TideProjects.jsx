import { useEffect, useMemo, useState } from 'react'
import { Link } from 'react-router-dom'
import { Label, EmptyHint, formatGBP } from './widgets'
import { getProjects, addProject, updateProject, deleteProject } from '../lib/data'

// "projects": Rob's shelf of things he could pick up, grouped by stage, each
// with the next concrete step and any blocker. Per-person private (journal
// model): each parent sees only their own list, kids are gated out entirely.
// Jarvis keeps it current from chat via the X-Jarvis-Key API.

const STAGES = {
  building: { label: 'building', accent: '#f08c5a', hint: 'hands on it right now' },
  planning: { label: 'planning', accent: '#d9a05a', hint: 'designed or scoped, not started' },
  idea: { label: 'idea', accent: '#8a7bd9', hint: 'a thought worth keeping' },
  live: { label: 'live', accent: '#5aa88c', hint: 'shipped and ticking over, pick up a tweak any time' },
  paused: { label: 'paused', accent: '#6f8fc7', hint: 'mid-flight, waiting on something' },
  parked: { label: 'parked', accent: '#8a8f99', hint: 'deliberately on the shelf for now' },
  done: { label: 'done', accent: '#8a8f99', hint: 'finished' },
}
const STAGE_ORDER = ['building', 'planning', 'idea', 'paused', 'live', 'parked', 'done']
const PICKER_ORDER = ['idea', 'planning', 'building', 'live', 'paused', 'parked', 'done']

function ago(iso) {
  const days = Math.floor((Date.now() - new Date(iso).getTime()) / 86400000)
  if (days <= 0) return 'today'
  if (days === 1) return 'yesterday'
  if (days < 30) return `${days}d ago`
  return new Date(iso).toLocaleDateString('en-GB', { day: 'numeric', month: 'short' })
}

function Pill({ on, accent, onClick, children }) {
  return (
    <button
      type="button" onClick={onClick}
      style={{
        padding: '5px 11px', fontSize: 12.5, borderRadius: 999, cursor: 'pointer',
        border: `1px solid ${on ? accent : 'var(--tide-card-border)'}`,
        background: 'none', color: on ? accent : 'var(--tide-faint)', fontWeight: on ? 600 : 400,
      }}
    >
      {children}
    </button>
  )
}

function StagePicker({ value, onChange }) {
  return (
    <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6 }}>
      {PICKER_ORDER.map((s) => (
        <Pill key={s} on={value === s} accent={STAGES[s].accent} onClick={() => onChange(s)}>{STAGES[s].label}</Pill>
      ))}
    </div>
  )
}

function ProjectForm({ initial, onSubmit, onCancel, onDelete, submitLabel }) {
  const [f, setF] = useState({
    name: initial?.name || '', stage: initial?.stage || 'idea', area: initial?.area || '',
    summary: initial?.summary || '', nextStep: initial?.nextStep || '', blocker: initial?.blocker || '',
  })
  const [busy, setBusy] = useState(false)
  const set = (k) => (e) => setF({ ...f, [k]: e.target.value })
  const submit = async (e) => {
    e.preventDefault()
    if (!f.name.trim()) return
    setBusy(true)
    await onSubmit(f)
    setBusy(false)
  }
  const ta = { minHeight: 56, resize: 'vertical', fontFamily: 'inherit', lineHeight: 1.5, marginTop: 8 }
  return (
    <form onSubmit={submit} className="tide-card" style={{ padding: 16 }}>
      <input className="tide-input" placeholder="project name" value={f.name} onChange={set('name')} autoFocus />
      <input className="tide-input" style={{ marginTop: 8 }} placeholder="area (code, making, home, money...)" value={f.area} onChange={set('area')} />
      <textarea className="tide-input" style={ta} placeholder="what it is" value={f.summary} onChange={set('summary')} />
      <textarea className="tide-input" style={ta} placeholder="next step" value={f.nextStep} onChange={set('nextStep')} />
      <input className="tide-input" style={{ marginTop: 8 }} placeholder="blocked by (optional)" value={f.blocker} onChange={set('blocker')} />
      <div style={{ marginTop: 10 }}><StagePicker value={f.stage} onChange={(stage) => setF({ ...f, stage })} /></div>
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

function ProjectCard({ project, onSave, onDelete }) {
  const [editing, setEditing] = useState(false)
  const [open, setOpen] = useState(false)
  const accent = STAGES[project.stage]?.accent

  if (editing) {
    return (
      <ProjectForm
        initial={project} submitLabel="save"
        onSubmit={async (f) => { await onSave(f); setEditing(false) }}
        onCancel={() => setEditing(false)}
        onDelete={onDelete}
      />
    )
  }

  return (
    <div className="tide-card" style={{ padding: 14, borderLeft: `3px solid ${accent}`, cursor: 'pointer' }} onClick={() => setOpen(!open)}>
      <div style={{ display: 'flex', gap: 10, alignItems: 'baseline' }}>
        <div style={{ flex: 1, minWidth: 0, fontSize: 15.5, fontWeight: 600, color: 'var(--tide-ink)' }}>{project.name}</div>
        {project.area && <span className="tide-sub" style={{ fontSize: 11.5, whiteSpace: 'nowrap' }}>{project.area}</span>}
      </div>
      {project.nextStep && (
        <div style={{ marginTop: 6, fontSize: 13.5, lineHeight: 1.45, color: 'var(--tide-ink)', opacity: 0.88 }}>
          <span style={{ color: accent, fontWeight: 600 }}>next → </span>{project.nextStep}
        </div>
      )}
      {project.blocker && (
        <div style={{ marginTop: 4, fontSize: 13, lineHeight: 1.45, color: '#d05a5a' }}>⛔ {project.blocker}</div>
      )}
      {project.itemCount > 0 && (
        <div className="tide-sub" style={{ marginTop: 5, fontSize: 12.5 }}>
          🧾 {project.itemsIn}/{project.itemCount} parts in{project.spent > 0 ? ` · ${formatGBP(project.spent)} spent` : ''}{project.noteCount > 0 ? ` · ${project.noteCount} note${project.noteCount === 1 ? '' : 's'}` : ''}
        </div>
      )}
      {open && (
        <>
          {project.summary && (
            <div className="tide-sub" style={{ marginTop: 8, fontSize: 13.5, lineHeight: 1.5, whiteSpace: 'pre-wrap' }}>{project.summary}</div>
          )}
          <div style={{ display: 'flex', alignItems: 'center', marginTop: 10, gap: 8 }}>
            <span className="tide-sub" style={{ fontSize: 11.5, flex: 1 }}>updated {ago(project.updatedAt)}</span>
            <button
              className="tide-btn tide-btn-ghost" style={{ padding: '5px 12px', fontSize: 12.5 }}
              onClick={(e) => { e.stopPropagation(); setEditing(true) }}
            >edit</button>
            <Link
              to={`/projects/${project.id}`} className="tide-btn tide-btn-primary"
              style={{ padding: '5px 12px', fontSize: 12.5, textDecoration: 'none' }}
              onClick={(e) => e.stopPropagation()}
            >parts & notes →</Link>
          </div>
        </>
      )}
      {!open && <div className="tide-sub" style={{ marginTop: 6, fontSize: 11.5 }}>updated {ago(project.updatedAt)}</div>}
    </div>
  )
}

export default function TideProjects() {
  const [state, setState] = useState({ loading: true, projects: [] })
  const [area, setArea] = useState(null)
  const [adding, setAdding] = useState(false)
  const [showDone, setShowDone] = useState(false)

  const reload = async () => {
    const data = await getProjects()
    setState({ loading: false, projects: data.projects || [] })
  }
  useEffect(() => { reload() }, [])

  const areas = useMemo(
    () => [...new Set(state.projects.map((p) => p.area).filter(Boolean))].sort(),
    [state.projects]
  )
  const visible = state.projects.filter((p) => !area || p.area === area)
  const counts = Object.fromEntries(STAGE_ORDER.map((s) => [s, visible.filter((p) => p.stage === s).length]))

  const add = async (f) => { await addProject(f); setAdding(false); reload() }
  const save = async (id, f) => { await updateProject(id, f); reload() }
  const removeOne = async (id) => {
    if (typeof window !== 'undefined' && !window.confirm('Delete this project? (Parking or marking it done keeps the history.)')) return
    await deleteProject(id); reload()
  }

  return (
    <div style={{ maxWidth: 720 }}>
      <div className="tide-greet" style={{ fontSize: 'clamp(24px,5vw,30px)' }}><span className="tide-grad">projects</span></div>
      <p className="tide-sub" style={{ marginTop: 6 }}>
        🔒 just you · everything you could pick up, where it's at, and the next step
      </p>

      {!state.loading && state.projects.length > 0 && (
        <div style={{ display: 'flex', flexWrap: 'wrap', gap: 14, marginTop: 14, fontSize: 13 }}>
          {['building', 'planning', 'idea', 'paused', 'live'].filter((s) => counts[s]).map((s) => (
            <span key={s}><b style={{ color: STAGES[s].accent }}>{counts[s]}</b> <span className="tide-sub">{s}</span></span>
          ))}
        </div>
      )}

      {areas.length > 1 && (
        <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6, marginTop: 12 }}>
          <Pill on={!area} accent="var(--tide-accent-ink)" onClick={() => setArea(null)}>all</Pill>
          {areas.map((a) => (
            <Pill key={a} on={area === a} accent="var(--tide-accent-ink)" onClick={() => setArea(area === a ? null : a)}>{a}</Pill>
          ))}
        </div>
      )}

      <div style={{ marginTop: 18, display: 'flex', flexDirection: 'column', gap: 22 }}>
        {adding ? (
          <ProjectForm submitLabel="add" onSubmit={add} onCancel={() => setAdding(false)} />
        ) : (
          <button className="tide-btn tide-btn-primary" style={{ padding: '11px 18px', width: '100%' }} onClick={() => setAdding(true)}>
            + add a project
          </button>
        )}

        {state.loading ? (
          <p className="tide-sub">loading…</p>
        ) : state.projects.length === 0 ? (
          <EmptyHint>nothing on the shelf yet.</EmptyHint>
        ) : (
          STAGE_ORDER.map((s) => {
            const items = visible.filter((p) => p.stage === s)
            if (!items.length) return null
            const collapsed = s === 'done' && !showDone
            return (
              <div key={s}>
                <Label style={{ color: STAGES[s].accent }}>
                  {STAGES[s].label} · {items.length}
                </Label>
                <p className="tide-sub" style={{ marginTop: -4, marginBottom: 8, fontSize: 12.5 }}>
                  {STAGES[s].hint}
                  {s === 'done' && (
                    <button onClick={() => setShowDone(!showDone)} style={{ marginLeft: 8, background: 'none', border: 'none', color: 'var(--tide-accent-ink)', cursor: 'pointer', fontSize: 12.5 }}>
                      {showDone ? 'hide' : 'show'}
                    </button>
                  )}
                </p>
                {!collapsed && (
                  <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
                    {items.map((p) => (
                      <ProjectCard key={p.id} project={p} onSave={(f) => save(p.id, f)} onDelete={() => removeOne(p.id)} />
                    ))}
                  </div>
                )}
              </div>
            )
          })
        )}
      </div>
    </div>
  )
}
