// Family data API backed by the local SQLite store (server/lib/familyDb.js).
// Response shapes match the old Amplify models so the frontend data layer maps 1:1.
import express from 'express';
import db, { list, get, create, update, remove } from '../lib/familyDb.js';
import { getEvents } from '../lib/icsCalendar.js';
import { randomUUID } from 'crypto';
import { vapidPublicKey, notifyNewLift, notifyLiftResolved, notifyLiftStillWaiting } from '../lib/push.js';

const router = express.Router();

// ==================== CALENDAR (read-only, from published iCloud ICS) ====================
// GET /api/family/calendar?date=YYYY-MM-DD&days=N  (defaults: today, 1 day)
router.get('/calendar', async (req, res) => {
  const url = process.env.CALENDAR_ICS_URL;
  if (!url) return res.json({ events: [], configured: false });
  const startDate = req.query.date || new Date().toISOString().slice(0, 10);
  const days = Math.min(Math.max(parseInt(req.query.days || '1', 10) || 1, 1), 42);
  try {
    const events = await getEvents({ url, startDate, days });
    res.json({ events, configured: true });
  } catch (e) {
    res.status(502).json({ events: [], configured: true, error: e.message });
  }
});

function crud(resource, table, { creatable, updatable, afterCreate }) {
  router.get(`/${resource}`, (req, res) => res.json(list(table)));

  router.get(`/${resource}/:id`, (req, res) => {
    const row = get(table, req.params.id);
    if (!row) return res.status(404).json({ error: 'not found' });
    res.json(row);
  });

  router.post(`/${resource}`, (req, res) => {
    const data = pick(req.body, creatable);
    try {
      const row = create(table, data);
      if (afterCreate) Promise.resolve(afterCreate(row, req)).catch((e) => console.error(`${resource} afterCreate:`, e));
      res.status(201).json(row);
    } catch (e) {
      res.status(400).json({ error: e.message });
    }
  });

  router.patch(`/${resource}/:id`, (req, res) => {
    const data = pick(req.body, updatable || creatable);
    try {
      const row = update(table, req.params.id, data);
      if (!row) return res.status(404).json({ error: 'not found' });
      res.json(row);
    } catch (e) {
      res.status(400).json({ error: e.message });
    }
  });

  router.delete(`/${resource}/:id`, (req, res) => {
    if (!remove(table, req.params.id)) return res.status(404).json({ error: 'not found' });
    res.status(204).end();
  });
}

function pick(body, keys) {
  const out = {};
  for (const k of keys) if (body[k] !== undefined) out[k] = body[k];
  return out;
}

crud('users', 'users', {
  creatable: ['username', 'displayName', 'role', 'avatar', 'color'],
});

crud('chore-templates', 'choreTemplates', {
  creatable: ['title', 'defaultAmount', 'paid', 'suggestedRecurring'],
});

crud('chores', 'chores', {
  creatable: ['title', 'assignedTo', 'paid', 'amount', 'recurring', 'templateId'],
});

crud('shopping', 'shoppingItems', {
  creatable: ['name', 'quantity', 'estimatedCost', 'addedBy', 'checked'],
});

router.post('/shopping/clear-checked', (req, res) => {
  const cleared = db.prepare('DELETE FROM shoppingItems WHERE checked = 1').run().changes;
  res.json({ cleared });
});

// ---- Lifts (kids ask for a lift, parents accept/deny, first response wins) ----

crud('lifts', 'liftRequests', {
  creatable: ['createdBy', 'dateTime', 'location', 'lat', 'lng', 'extras', 'note'],
  afterCreate: (row) => notifyNewLift(row, list('users')),
});

// A parent accepts or denies an open request.
//  - First ACCEPT wins: the atomic UPDATE only fires while still 'open', so a
//    second responder trying to accept gets a 409.
//  - A DENY does not close the request. We record the parent in `deniedBy` and
//    leave it open for the other parent(s). It only flips to 'denied' once every
//    parent who could take it has passed. Node is single-threaded and there's no
//    await between the read and write below, so the read-modify-write is atomic.
router.post('/lifts/:id/respond', (req, res) => {
  const { userId, decision, note } = req.body;
  if (!['accepted', 'denied'].includes(decision)) {
    return res.status(400).json({ error: 'decision must be "accepted" or "denied"' });
  }
  const actor = userId ? get('users', userId) : null;
  if (!actor || actor.role !== 'parent') {
    return res.status(403).json({ error: 'only a parent can respond to a lift request' });
  }
  const row = get('liftRequests', req.params.id);
  if (!row) return res.status(404).json({ error: 'not found' });
  if (row.status !== 'open') return res.status(409).json({ error: 'already resolved', request: row });

  const now = new Date().toISOString();
  const trimmedNote = (note && note.trim()) || null;
  const users = list('users');

  if (decision === 'accepted') {
    const result = db.prepare(
      `UPDATE liftRequests
          SET status = 'accepted', respondedBy = @userId, respondedAt = @now,
              responseNote = @note, updatedAt = @now
        WHERE id = @id AND status = 'open'`
    ).run({ id: req.params.id, userId, now, note: trimmedNote });
    const updated = get('liftRequests', req.params.id);
    if (result.changes === 0) return res.status(409).json({ error: 'already resolved', request: updated });
    notifyLiftResolved(updated, users).catch((e) => console.error('lift resolve notify:', e));
    return res.json(updated);
  }

  // decision === 'denied'
  const requiredDeniers = users
    .filter((u) => u.role === 'parent' && u.id !== row.createdBy)
    .map((u) => u.id);
  const deniedBy = new Set(JSON.parse(row.deniedBy || '[]'));
  deniedBy.add(userId);
  const deniedJson = JSON.stringify([...deniedBy]);
  const allPassed = requiredDeniers.length > 0 && requiredDeniers.every((id) => deniedBy.has(id));

  if (allPassed) {
    db.prepare(
      `UPDATE liftRequests
          SET status = 'denied', respondedBy = @userId, respondedAt = @now,
              responseNote = @note, deniedBy = @deniedBy, updatedAt = @now
        WHERE id = @id AND status = 'open'`
    ).run({ id: req.params.id, userId, now, note: trimmedNote, deniedBy: deniedJson });
    const updated = get('liftRequests', req.params.id);
    notifyLiftResolved(updated, users).catch((e) => console.error('lift resolve notify:', e));
    return res.json(updated);
  }

  // Still open — this parent passed, waiting on the other(s). Nudge them.
  db.prepare(
    `UPDATE liftRequests
        SET deniedBy = @deniedBy, updatedAt = @now
      WHERE id = @id AND status = 'open'`
  ).run({ id: req.params.id, now, deniedBy: deniedJson });
  const updated = get('liftRequests', req.params.id);
  notifyLiftStillWaiting(updated, users, userId).catch((e) => console.error('lift waiting notify:', e));
  res.json(updated);
});

// Mark an accepted lift as arrived (picked up) — clears it from the active view.
// The requester or any parent can tap it.
router.post('/lifts/:id/arrived', (req, res) => {
  const row = get('liftRequests', req.params.id);
  if (!row) return res.status(404).json({ error: 'not found' });
  const actor = req.body.userId ? get('users', req.body.userId) : null;
  if (!actor || (actor.id !== row.createdBy && actor.role !== 'parent')) {
    return res.status(403).json({ error: 'only the requester or a parent can mark arrived' });
  }
  if (row.status !== 'accepted') return res.status(409).json({ error: 'not accepted', request: row });
  res.json(update('liftRequests', req.params.id, { status: 'arrived' }));
});

// The requester cancels their own still-open request.
router.post('/lifts/:id/cancel', (req, res) => {
  const row = get('liftRequests', req.params.id);
  if (!row) return res.status(404).json({ error: 'not found' });
  if (row.createdBy !== req.body.userId) {
    return res.status(403).json({ error: 'only the requester can cancel' });
  }
  if (row.status !== 'open') return res.status(409).json({ error: 'not open', request: row });
  res.json(update('liftRequests', req.params.id, { status: 'cancelled' }));
});

// ---- Web push subscriptions ----

router.get('/push/key', (req, res) => res.json({ publicKey: vapidPublicKey() }));

router.post('/push/subscribe', (req, res) => {
  const { endpoint, keys } = req.body || {};
  if (!endpoint || !keys || !keys.p256dh || !keys.auth) {
    return res.status(400).json({ error: 'invalid subscription' });
  }
  const now = new Date().toISOString();
  db.prepare(`
    INSERT INTO pushSubscriptions (id, userId, endpoint, p256dh, auth, createdAt, updatedAt)
    VALUES (@id, @userId, @endpoint, @p256dh, @auth, @now, @now)
    ON CONFLICT(endpoint) DO UPDATE SET userId = @userId, p256dh = @p256dh, auth = @auth, updatedAt = @now
  `).run({ id: randomUUID(), userId: req.userId, endpoint, p256dh: keys.p256dh, auth: keys.auth, now });
  res.status(201).json({ ok: true });
});

router.post('/push/unsubscribe', (req, res) => {
  if (req.body && req.body.endpoint) {
    db.prepare('DELETE FROM pushSubscriptions WHERE endpoint = ?').run(req.body.endpoint);
  }
  res.json({ ok: true });
});

// ---- Chore completions (the approval/wallet loop) ----

router.get('/completions', (req, res) => {
  const where = {};
  if (req.query.userId) where.userId = req.query.userId;
  if (req.query.choreId) where.choreId = req.query.choreId;
  res.json(list('choreCompletions', where));
});

router.post('/chores/:id/complete', (req, res) => {
  const chore = get('chores', req.params.id);
  if (!chore) return res.status(404).json({ error: 'chore not found' });
  const completion = create('choreCompletions', {
    choreId: chore.id,
    userId: req.body.userId || chore.assignedTo,
    choreTitle: chore.title,
    amount: chore.paid ? chore.amount || 0 : 0,
    completedAt: new Date().toISOString(),
    approved: false,
    paidOut: false,
  });
  res.status(201).json(completion);
});

router.post('/completions/:id/approve', (req, res) => {
  const row = update('choreCompletions', req.params.id, {
    approved: true,
    approvedAt: new Date().toISOString(),
  });
  if (!row) return res.status(404).json({ error: 'not found' });
  res.json(row);
});

router.delete('/completions/:id', (req, res) => {
  if (!remove('choreCompletions', req.params.id)) return res.status(404).json({ error: 'not found' });
  res.status(204).end();
});

// Pay out all approved unpaid completions for a user
router.post('/users/:id/payout', (req, res) => {
  const now = new Date().toISOString();
  const paid = db.prepare(`
    UPDATE choreCompletions SET paidOut = 1, paidAt = ?, updatedAt = ?
    WHERE userId = ? AND approved = 1 AND paidOut = 0
  `).run(now, now, req.params.id).changes;
  res.json({ paid });
});

// Reset a user's wallet to £0 once the cash has actually been handed over.
// Marks paid-out completions as settled (cashed out) rather than deleting them,
// so streaks and week-earned history stay intact.
router.post('/users/:id/settle', (req, res) => {
  const now = new Date().toISOString();
  const settled = db.prepare(`
    UPDATE choreCompletions SET settled = 1, settledAt = ?, updatedAt = ?
    WHERE userId = ? AND paidOut = 1 AND settled = 0
  `).run(now, now, req.params.id).changes;
  res.json({ settled });
});

// ---- Meals (upsert keyed on date + mealType; empty meal deletes the slot) ----

router.get('/meals', (req, res) => res.json(list('meals')));

router.put('/meals', (req, res) => {
  const { date, mealType, meal, mealId = null } = req.body;
  if (!date || !mealType) return res.status(400).json({ error: 'date and mealType required' });
  const existing = db.prepare('SELECT * FROM meals WHERE date = ? AND mealType = ?').get(date, mealType);
  if (!meal) {
    if (existing) remove('meals', existing.id);
    return res.json({ deleted: !!existing });
  }
  const row = existing
    ? update('meals', existing.id, { meal, mealId })
    : create('meals', { date, mealType, meal, mealId });
  res.json(row);
});

// ---- Meal recipes (tags/ingredients stored as JSON text, served as arrays) ----

function serveRecipe(row) {
  return { ...row, tags: JSON.parse(row.tags || '[]'), ingredients: JSON.parse(row.ingredients || '[]') };
}

function storeRecipe(body) {
  const data = pick(body, ['name', 'category', 'tags', 'serves', 'time', 'day', 'note', 'ingredients', 'isCustom']);
  if (data.tags !== undefined) data.tags = JSON.stringify(data.tags || []);
  if (data.ingredients !== undefined) data.ingredients = JSON.stringify(data.ingredients || []);
  return data;
}

router.get('/recipes', (req, res) => res.json(list('mealRecipes').map(serveRecipe)));

router.get('/recipes/:id', (req, res) => {
  const row = get('mealRecipes', req.params.id);
  if (!row) return res.status(404).json({ error: 'not found' });
  res.json(serveRecipe(row));
});

router.post('/recipes', (req, res) => {
  try {
    const data = storeRecipe(req.body);
    if (!data.category) data.category = 'Midweek Mains';
    res.status(201).json(serveRecipe(create('mealRecipes', data)));
  } catch (e) {
    res.status(400).json({ error: e.message });
  }
});

router.patch('/recipes/:id', (req, res) => {
  const row = update('mealRecipes', req.params.id, storeRecipe(req.body));
  if (!row) return res.status(404).json({ error: 'not found' });
  res.json(serveRecipe(row));
});

router.delete('/recipes/:id', (req, res) => {
  if (!remove('mealRecipes', req.params.id)) return res.status(404).json({ error: 'not found' });
  res.status(204).end();
});

// ---- Notes (family noticeboard: seen-by receipts, optional expiry) ----

function serveNote(row) {
  const receipts = db.prepare('SELECT userId, seenAt FROM noteReceipts WHERE noteId = ?').all(row.id);
  return { ...row, seenBy: receipts };
}

router.get('/notes', (req, res) => {
  let notes = list('notes');
  if (req.query.includeExpired !== '1') {
    const now = new Date().toISOString();
    notes = notes.filter((n) => !n.expiresAt || n.expiresAt > now);
  }
  // pinned first, then newest
  notes.sort((a, b) => (b.pinned - a.pinned) || (b.createdAt || '').localeCompare(a.createdAt || ''));
  res.json(notes.map(serveNote));
});

router.post('/notes', (req, res) => {
  const data = pick(req.body, ['authorId', 'body', 'targetUserId', 'pinned', 'expiresAt']);
  if (!data.authorId || !data.body) return res.status(400).json({ error: 'authorId and body required' });
  try {
    res.status(201).json(serveNote(create('notes', data)));
  } catch (e) {
    res.status(400).json({ error: e.message });
  }
});

router.patch('/notes/:id', (req, res) => {
  const row = update('notes', req.params.id, pick(req.body, ['body', 'targetUserId', 'pinned', 'expiresAt']));
  if (!row) return res.status(404).json({ error: 'not found' });
  res.json(serveNote(row));
});

router.delete('/notes/:id', (req, res) => {
  if (!remove('notes', req.params.id)) return res.status(404).json({ error: 'not found' });
  res.status(204).end();
});

router.post('/notes/:id/seen', (req, res) => {
  const note = get('notes', req.params.id);
  if (!note) return res.status(404).json({ error: 'not found' });
  if (!req.body.userId) return res.status(400).json({ error: 'userId required' });
  db.prepare(`
    INSERT INTO noteReceipts (noteId, userId, seenAt) VALUES (?, ?, ?)
    ON CONFLICT (noteId, userId) DO NOTHING
  `).run(note.id, req.body.userId, new Date().toISOString());
  res.json(serveNote(note));
});

// ---- Jarvis (family chat) ----
// Real conversation is powered by the Jarvis chat bridge (Rob's Claude Code
// subscription, running on the jarvis LXC) when JARVIS_BRIDGE_URL is set.
// Actions (add to shopping, kids' "can I..." -> parent note) are always handled
// here deterministically since the bridge is text-only. If the bridge is
// unreachable, we fall back to the grounded responder below.

const todayStr = () => new Date().toISOString().slice(0, 10);
const firstNameOf = (u) => (u.displayName || '').split(' ')[0];
const isKidRequest = (q) => /can i|could i|please can|may i|i want to|allowed to|are we allowed/.test(q);

// Build a compact, current snapshot of family life for the LLM to ground on.
async function buildContext(user) {
  const isKid = user.role === 'child';
  const lines = [`Today is ${new Date().toDateString()}.`];

  const dinner = list('meals').find((m) => m.date === todayStr() && (m.mealType || '').toLowerCase() === 'dinner');
  if (dinner) lines.push(`Dinner tonight: ${dinner.meal}.`);

  try {
    const evs = await getEvents({ url: process.env.CALENDAR_ICS_URL, startDate: todayStr(), days: 2 });
    const byDay = { today: [], tomorrow: [] };
    for (const e of evs) (e.date === todayStr() ? byDay.today : byDay.tomorrow).push(`${e.allDay ? 'all day' : e.time} ${e.summary}`);
    if (byDay.today.length) lines.push(`Today's calendar: ${byDay.today.join('; ')}.`);
    if (byDay.tomorrow.length) lines.push(`Tomorrow: ${byDay.tomorrow.join('; ')}.`);
  } catch { /* calendar offline */ }

  const completions = list('choreCompletions');
  if (isKid) {
    const mine = completions.filter((c) => c.userId === user.id);
    const balance = mine.filter((c) => c.paidOut && !c.settled).reduce((s, c) => s + (c.amount || 0), 0);
    const pending = mine.filter((c) => c.approved && !c.paidOut).reduce((s, c) => s + (c.amount || 0), 0);
    const doneToday = new Set(mine.filter((c) => c.completedAt?.slice(0, 10) === todayStr()).map((c) => c.choreId));
    const left = list('chores').filter((c) => c.assignedTo === user.id && !doneToday.has(c.id)).map((c) => c.title);
    lines.push(`${firstNameOf(user)}'s wallet: £${balance.toFixed(2)}${pending ? ` (£${pending.toFixed(2)} awaiting Sunday payout)` : ''}.`);
    lines.push(left.length ? `Chores left today: ${left.join(', ')}.` : `All chores done today.`);
  } else {
    const pendingApprovals = completions.filter((c) => c.approved === false && c.completedAt?.slice(0, 10) === todayStr()).length;
    if (pendingApprovals) lines.push(`${pendingApprovals} chore(s) waiting for a parent to approve.`);
  }

  const notes = list('notes')
    .filter((n) => (!n.expiresAt || n.expiresAt > new Date().toISOString()))
    .filter((n) => !n.targetUserId || n.targetUserId === user.id || n.authorId === user.id)
    .slice(-4).map((n) => n.body);
  if (notes.length) lines.push(`Notice board: ${notes.map((b) => `"${b}"`).join('; ')}.`);

  const shop = list('shoppingItems').filter((i) => !i.checked).map((i) => i.name);
  if (shop.length) lines.push(`Shopping list: ${shop.join(', ')}.`);

  return lines.join('\n');
}

async function callBridge(user, message, context) {
  const url = process.env.JARVIS_BRIDGE_URL;
  if (!url) return null;
  const res = await fetch(`${url.replace(/\/$/, '')}/chat`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Bridge-Token': process.env.JARVIS_BRIDGE_TOKEN || '' },
    body: JSON.stringify({ name: firstNameOf(user), role: user.role, context, message }),
    signal: AbortSignal.timeout(95_000),
  });
  if (!res.ok) throw new Error(`bridge ${res.status}`);
  return (await res.json()).reply;
}

async function groundedReply(user, text) {
  const q = (text || '').toLowerCase().trim();
  const isKid = user.role === 'child';
  const name = (user.displayName || '').split(' ')[0];

  const ask = (re) => re.test(q);

  // add to shopping: "add milk to shopping" / "add milk to the list"
  const addMatch = q.match(/add (.+?)(?: to (?:the )?(?:shopping|list|shop))?$/);
  if (ask(/\b(add|need|buy|get)\b/) && ask(/shop|list|milk|bread|need|buy/) && addMatch) {
    const item = addMatch[1].replace(/\b(to|the|shopping|list|shop)\b/g, '').trim();
    if (item) {
      create('shoppingItems', { name: item, quantity: 1, addedBy: user.id, checked: false });
      return { reply: `Done — added **${item}** to the shopping list.` };
    }
  }

  // dinner / food tonight
  if (ask(/dinner|tea|eat|food|cook|what'?s for/)) {
    const m = list('meals').find((x) => x.date === todayStr() && (x.mealType || '').toLowerCase() === 'dinner');
    return { reply: m ? `Dinner tonight is **${m.meal}** 🍽️` : `No dinner's planned yet. Someone can pick one on the meals page.` };
  }

  // tomorrow / today's calendar
  if (ask(/tomorrow|what'?s on|calendar|schedule|plan|happening/)) {
    const wantsTomorrow = ask(/tomorrow/);
    const start = wantsTomorrow ? new Date(Date.now() + 86400000).toISOString().slice(0, 10) : todayStr();
    let events = [];
    try { events = await getEvents({ url: process.env.CALENDAR_ICS_URL, startDate: start, days: 1 }); } catch { /* offline */ }
    if (events.length === 0) return { reply: `Nothing on the calendar ${wantsTomorrow ? 'tomorrow' : 'today'}.` };
    const lines = events.map((e) => `• ${e.allDay ? 'all day' : e.time} — ${e.summary}`).join('\n');
    return { reply: `${wantsTomorrow ? 'Tomorrow' : 'Today'}:\n${lines}` };
  }

  // chores / wallet
  if (ask(/chore|job|task|wallet|money|pocket|earn/)) {
    const completions = list('choreCompletions').filter((c) => c.userId === user.id);
    const balance = completions.filter((c) => c.paidOut && !c.settled).reduce((s, c) => s + (c.amount || 0), 0);
    const pending = completions.filter((c) => c.approved && !c.paidOut).reduce((s, c) => s + (c.amount || 0), 0);
    if (ask(/wallet|money|pocket|earn/)) {
      return { reply: `Your wallet is **£${balance.toFixed(2)}**${pending > 0 ? `, with £${pending.toFixed(2)} approved and waiting for Sunday's payout.` : '.'}` };
    }
    const mine = list('chores').filter((c) => c.assignedTo === user.id);
    const doneIds = new Set(completions.filter((c) => c.completedAt?.slice(0, 10) === todayStr()).map((c) => c.choreId));
    const left = mine.filter((c) => !doneIds.has(c.id));
    return { reply: left.length ? `You've got ${left.length} chore${left.length > 1 ? 's' : ''} left today: ${left.map((c) => c.title).join(', ')}.` : `All your chores are done — nice one. 🎉` };
  }

  // kid requests: "can I ..." (the note is created in the route, not here)
  if (isKid && isKidRequest(q)) {
    return { reply: `I've passed that to Mum and Dad to say yes or no. 🙏` };
  }

  // shopping view
  if (ask(/shopping|shop|list/)) {
    const items = list('shoppingItems').filter((i) => !i.checked);
    return { reply: items.length ? `On the shopping list: ${items.map((i) => i.name).join(', ')}.` : `The shopping list is empty right now.` };
  }

  // help / greeting
  return {
    reply: `Hi ${name}! I know the family's calendar, chores, meals and shopping. Try "what's for dinner?", "my chores", "what's on tomorrow?"${isKid ? ', or ask me for something and I\'ll check with a grown-up.' : ', or "add milk to the shopping".'}`,
  };
}

router.post('/jarvis', async (req, res) => {
  const { userId, message } = req.body;
  const user = userId && get('users', userId);
  if (!user) return res.status(400).json({ error: 'unknown user' });
  if (!message || !message.trim()) return res.status(400).json({ error: 'message required' });
  const at = new Date().toISOString();
  const q = message.toLowerCase().trim();

  try {
    // ACTION: add to shopping — reliable, done here (the bridge is text-only)
    const addMatch = q.match(/(?:add|put)\s+(.+?)\s+(?:to|on|onto)\s+(?:the\s+)?(?:shopping|list|shop)/);
    if (addMatch && addMatch[1]) {
      const item = addMatch[1].trim();
      create('shoppingItems', { name: item, quantity: 1, addedBy: user.id, checked: false });
      return res.json({ reply: `Done — added **${item}** to the shopping list.`, at });
    }

    // ACTION: a kid asking permission always gets logged as a note for the parents
    if (user.role === 'child' && isKidRequest(q)) {
      create('notes', { authorId: user.id, body: `${firstNameOf(user)} asks: "${message.trim()}"`, targetUserId: null, pinned: 0 });
    }

    // Conversation: real reply via the bridge (Rob's Claude), grounded fallback otherwise
    try {
      const reply = await callBridge(user, message, await buildContext(user));
      if (reply) return res.json({ reply, at, via: 'jarvis' });
    } catch { /* bridge down -> fall through to grounded */ }

    const result = await groundedReply(user, message);
    res.json({ ...result, at, via: 'grounded' });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// ---- Film requests (cinema: kid asks -> parent approves; the 90% wrapped, Seerr for the 10%) ----

router.get('/film-requests', (req, res) => {
  const rows = list('filmRequests');
  rows.sort((a, b) => (b.createdAt || '').localeCompare(a.createdAt || ''));
  res.json(rows);
});

router.post('/film-requests', (req, res) => {
  const data = pick(req.body, ['title', 'requestedBy', 'kind', 'note']);
  if (!data.title || !data.requestedBy) return res.status(400).json({ error: 'title and requestedBy required' });
  data.kind = data.kind === 'tv' ? 'tv' : 'film';
  data.status = 'pending';
  try {
    res.status(201).json(create('filmRequests', data));
  } catch (e) {
    res.status(400).json({ error: e.message });
  }
});

router.patch('/film-requests/:id', (req, res) => {
  const row = update('filmRequests', req.params.id, pick(req.body, ['status', 'note', 'title']));
  if (!row) return res.status(404).json({ error: 'not found' });
  res.json(row);
});

router.delete('/film-requests/:id', (req, res) => {
  if (!remove('filmRequests', req.params.id)) return res.status(404).json({ error: 'not found' });
  res.status(204).end();
});

// ==================== HEALTH (calorie + exercise tracking, PARENTS ONLY) ====================
// Rob + Aimee track calories/exercise for weight loss. The kids must never see
// this: nav is parentsOnly, the route is role-gated, and the API 403s children.
// Rob logs by chat (Jarvis POSTs with the shared key on his behalf); both
// parents can also log in the UI. `date` is a local YYYY-MM-DD day string.

// Resolve who is acting: a logged-in user (req.userId), or the user Jarvis is
// acting for (req.jarvisUser, a username). Returns the full user row or null.
function actingUser(req) {
  const users = list('users');
  if (req.isJarvis) return users.find((u) => u.username === req.jarvisUser) || null;
  return users.find((u) => u.id === req.userId) || null;
}

// Guard: only parents reach health data. Writes a 401/403 and returns null on
// failure, so callers do `const me = requireParent(req, res); if (!me) return;`.
function requireParent(req, res) {
  const me = actingUser(req);
  if (!me) { res.status(401).json({ error: 'unknown user' }); return null; }
  if (me.role !== 'parent') { res.status(403).json({ error: 'parents only' }); return null; }
  return me;
}

// Which parent a log entry is for: an explicit parent userId, else the actor.
function targetParentId(req, actor) {
  if (req.body.userId && req.body.userId !== actor.id) {
    const t = list('users').find((u) => u.id === req.body.userId);
    if (!t || t.role !== 'parent') return null;
    return t.id;
  }
  return actor.id;
}

const localDay = (d) => new Date(d).toLocaleDateString('en-CA'); // YYYY-MM-DD
const todayLocal = () => localDay(new Date());

// Daily step goal for the health ring (env-tunable, mirrors STEP_KCAL below).
const STEP_GOAL = Number(process.env.STEP_GOAL || 10000);
// Pull the step count out of the day's steps row (stored as a "12,345 steps" desc).
const parseSteps = (row) => (row ? parseInt(String(row.description).replace(/[^0-9]/g, ''), 10) || 0 : 0);

// GET /health/day?date=YYYY-MM-DD  -> both parents' totals, entries, 7-day trend
router.get('/health/day', (req, res) => {
  if (!requireParent(req, res)) return;
  const date = /^\d{4}-\d{2}-\d{2}$/.test(req.query.date || '') ? req.query.date : todayLocal();
  const parents = list('users').filter((u) => u.role === 'parent');

  const foodFor = db.prepare('SELECT * FROM foodLog WHERE userId=? AND date=? ORDER BY createdAt');
  const exFor = db.prepare('SELECT * FROM exerciseLog WHERE userId=? AND date=? ORDER BY createdAt');
  const sumFood = db.prepare('SELECT COALESCE(SUM(calories),0) n FROM foodLog WHERE userId=? AND date=?');
  const sumEx = db.prepare('SELECT COALESCE(SUM(calories),0) n FROM exerciseLog WHERE userId=? AND date=?');
  const stepsFor = db.prepare("SELECT description FROM exerciseLog WHERE userId=? AND date=? AND loggedBy='steps'");

  // 7 days ending on `date`
  const days = [];
  const base = new Date(date + 'T12:00:00');
  for (let i = 6; i >= 0; i--) { const d = new Date(base); d.setDate(d.getDate() - i); days.push(localDay(d)); }

  const users = parents.map((u) => {
    const food = foodFor.all(u.id, date);
    const exercise = exFor.all(u.id, date);
    const eaten = food.reduce((s, f) => s + f.calories, 0);
    const burned = exercise.reduce((s, e) => s + e.calories, 0);
    const steps = parseSteps(stepsFor.get(u.id, date));
    const week = days.map((d) => ({ date: d, eaten: sumFood.get(u.id, d).n, burned: sumEx.get(u.id, d).n }));
    return {
      id: u.id, name: u.displayName, color: u.color, target: u.calorieTarget,
      eaten, burned, net: eaten - burned, steps, stepGoal: STEP_GOAL, food, exercise, week,
      habits: list('habitCounters', { userId: u.id }),
    };
  });
  res.json({ date, today: todayLocal(), users });
});

// POST /health/food  { description, calories, mealType?, date?, userId? }
router.post('/health/food', (req, res) => {
  const me = requireParent(req, res); if (!me) return;
  const { description, calories } = req.body;
  if (!description || calories == null || isNaN(Number(calories))) {
    return res.status(400).json({ error: 'description and calories required' });
  }
  const userId = targetParentId(req, me);
  if (!userId) return res.status(400).json({ error: 'invalid user' });
  const valid = ['breakfast', 'lunch', 'dinner', 'snack'];
  const row = create('foodLog', {
    userId,
    date: /^\d{4}-\d{2}-\d{2}$/.test(req.body.date || '') ? req.body.date : todayLocal(),
    mealType: valid.includes(req.body.mealType) ? req.body.mealType : 'snack',
    description: String(description).slice(0, 300),
    calories: Math.max(0, Math.round(Number(calories))),
    loggedBy: req.isJarvis ? 'jarvis' : 'self',
  });
  res.status(201).json(row);
});

// POST /health/exercise  { description, calories, minutes?, date?, userId? }
router.post('/health/exercise', (req, res) => {
  const me = requireParent(req, res); if (!me) return;
  const { description, calories } = req.body;
  if (!description || calories == null || isNaN(Number(calories))) {
    return res.status(400).json({ error: 'description and calories required' });
  }
  const userId = targetParentId(req, me);
  if (!userId) return res.status(400).json({ error: 'invalid user' });
  const row = create('exerciseLog', {
    userId,
    date: /^\d{4}-\d{2}-\d{2}$/.test(req.body.date || '') ? req.body.date : todayLocal(),
    description: String(description).slice(0, 300),
    minutes: req.body.minutes != null ? Math.max(0, Math.round(Number(req.body.minutes))) : null,
    calories: Math.max(0, Math.round(Number(calories))),
    loggedBy: req.isJarvis ? 'jarvis' : 'self',
  });
  res.status(201).json(row);
});

// POST /health/steps  { steps, date?, userId? }
// iPhone Health -> Tide bridge. An Apple Shortcut reads the day's step count and
// POSTs it here (via cracky.co.uk, X-Jarvis-Key). Steps become a single
// "burned" exercise row per user/day, UPSERTED so re-syncing the day replaces
// it rather than stacking. kcal ~= steps * STEP_KCAL (env-tunable).
const STEP_KCAL = Number(process.env.STEP_KCAL || 0.045);
router.post('/health/steps', (req, res) => {
  const me = requireParent(req, res); if (!me) return;
  const steps = Number(req.body.steps);
  if (req.body.steps == null || isNaN(steps) || steps < 0) {
    return res.status(400).json({ error: 'steps required' });
  }
  const userId = targetParentId(req, me);
  if (!userId) return res.status(400).json({ error: 'invalid user' });
  const date = /^\d{4}-\d{2}-\d{2}$/.test(req.body.date || '') ? req.body.date : todayLocal();
  const stepsInt = Math.max(0, Math.round(steps));
  const kcal = Math.round(stepsInt * STEP_KCAL);
  const desc = `${stepsInt.toLocaleString('en-GB')} steps`;
  const now = new Date().toISOString();
  const existing = db.prepare("SELECT id FROM exerciseLog WHERE userId=? AND date=? AND loggedBy='steps'").get(userId, date);
  if (existing) {
    db.prepare('UPDATE exerciseLog SET description=?, calories=?, updatedAt=? WHERE id=?')
      .run(desc, kcal, now, existing.id);
    return res.json({ id: existing.id, userId, date, steps: stepsInt, calories: kcal, updated: true });
  }
  const row = create('exerciseLog', {
    userId, date, description: desc, minutes: null, calories: kcal, loggedBy: 'steps',
  });
  res.status(201).json({ ...row, steps: stepsInt });
});

// PATCH /health/target  { userId?, calorieTarget }  (null clears / stops tracking)
router.patch('/health/target', (req, res) => {
  const me = requireParent(req, res); if (!me) return;
  const userId = targetParentId(req, me);
  if (!userId) return res.status(400).json({ error: 'invalid user' });
  const t = req.body.calorieTarget;
  const value = t == null || t === '' ? null : Math.max(0, Math.round(Number(t)));
  if (value != null && isNaN(value)) return res.status(400).json({ error: 'invalid target' });
  db.prepare('UPDATE users SET calorieTarget=?, updatedAt=? WHERE id=?')
    .run(value, new Date().toISOString(), userId);
  res.json({ id: userId, calorieTarget: value });
});

// DELETE entries — only a parent can, and only from a parent's log.
function deleteHealthEntry(table) {
  return (req, res) => {
    if (!requireParent(req, res)) return;
    const row = get(table, req.params.id);
    if (!row) return res.status(404).json({ error: 'not found' });
    const owner = list('users').find((u) => u.id === row.userId);
    if (!owner || owner.role !== 'parent') return res.status(403).json({ error: 'forbidden' });
    remove(table, req.params.id);
    res.status(204).end();
  };
}
router.delete('/health/food/:id', deleteHealthEntry('foodLog'));
router.delete('/health/exercise/:id', deleteHealthEntry('exerciseLog'));

// ==================== HABIT COUNTERS ("days since", PARENTS ONLY) ====================
// Habit-breaking counters a la the "Days Since" app: each one counts up from
// the moment of the last slip, and the reset button is the one you really
// don't want to press. Delivered through /health/day (habits per user above).

// POST /health/habits  { name, userId?, startDate? }
// startDate (YYYY-MM-DD) backdates the counter to "I last did this on <date>".
router.post('/health/habits', (req, res) => {
  const me = requireParent(req, res); if (!me) return;
  const name = String(req.body.name || '').trim();
  if (!name) return res.status(400).json({ error: 'name required' });
  const userId = targetParentId(req, me);
  if (!userId) return res.status(400).json({ error: 'invalid user' });
  let startedAt = new Date().toISOString();
  if (/^\d{4}-\d{2}-\d{2}$/.test(req.body.startDate || '')) {
    const d = new Date(req.body.startDate + 'T12:00:00');
    if (!isNaN(d) && d.getTime() <= Date.now()) startedAt = d.toISOString();
  }
  const row = create('habitCounters', { userId, name: name.slice(0, 100), startedAt });
  res.status(201).json(row);
});

// POST /health/habits/:id/reset — the slip. Restart the clock, remember the best streak.
router.post('/health/habits/:id/reset', (req, res) => {
  if (!requireParent(req, res)) return;
  const row = get('habitCounters', req.params.id);
  if (!row) return res.status(404).json({ error: 'not found' });
  const streakDays = Math.max(0, Math.floor((Date.now() - new Date(row.startedAt).getTime()) / 86400000));
  const now = new Date().toISOString();
  db.prepare('UPDATE habitCounters SET startedAt=?, bestDays=?, resetCount=resetCount+1, updatedAt=? WHERE id=?')
    .run(now, Math.max(row.bestDays, streakDays), now, req.params.id);
  res.json(get('habitCounters', req.params.id));
});

router.delete('/health/habits/:id', deleteHealthEntry('habitCounters'));

// ==================== JOURNAL + MOOD (PARENTS ONLY, PER-PERSON PRIVATE) ====================
// Rob + Aimee each keep a private journal and mood log. Unlike health, there is
// NO cross-parent access: every query is scoped to the acting user's own id, so
// neither parent (nor the kids, who are role-gated out entirely) can read the
// other's entries. Writes always land against the acting user — there is no
// `userId` override here on purpose. A row can be a quick mood check-in, a
// written entry, or both (see journalEntries in familyDb.js).

const MOOD_RANGES = { 7: 7, 30: 30, 90: 90 };
const clampMood = (m) => {
  if (m == null || m === '') return null;
  const n = Math.round(Number(m));
  if (isNaN(n) || n < 1 || n > 5) return undefined; // undefined => invalid
  return n;
};

// GET /journal?range=30  -> own written entries (newest first) + a per-day mood
// series across the range (avg mood per day, null on empty days).
router.get('/journal', (req, res) => {
  const me = requireParent(req, res); if (!me) return;
  const range = MOOD_RANGES[String(req.query.range)] || 30;

  const entries = db.prepare(
    `SELECT id, date, mood, title, body, loggedBy, createdAt, updatedAt
       FROM journalEntries
      WHERE userId = ? AND (body IS NOT NULL AND TRIM(body) != '')
      ORDER BY createdAt DESC`
  ).all(me.id);

  // Build the full day axis [today-(range-1) .. today] so gaps render as gaps.
  const days = [];
  const base = new Date(todayLocal() + 'T12:00:00');
  for (let i = range - 1; i >= 0; i--) { const d = new Date(base); d.setDate(d.getDate() - i); days.push(localDay(d)); }
  const from = days[0];

  const rows = db.prepare(
    `SELECT date, AVG(mood) avg, COUNT(mood) count
       FROM journalEntries
      WHERE userId = ? AND mood IS NOT NULL AND date >= ?
      GROUP BY date`
  ).all(me.id, from);
  const byDay = Object.fromEntries(rows.map((r) => [r.date, r]));
  const mood = days.map((d) => ({
    date: d,
    avg: byDay[d] ? Math.round(byDay[d].avg * 10) / 10 : null,
    count: byDay[d] ? byDay[d].count : 0,
  }));

  const latest = db.prepare(
    `SELECT mood, date FROM journalEntries
      WHERE userId = ? AND mood IS NOT NULL ORDER BY createdAt DESC LIMIT 1`
  ).get(me.id);

  res.json({ today: todayLocal(), range, entries, mood, latestMood: latest || null });
});

// POST /journal  { mood?, title?, body?, date? }  -> create an entry for ME.
// Must carry at least a mood or a non-empty body.
router.post('/journal', (req, res) => {
  const me = requireParent(req, res); if (!me) return;
  const mood = clampMood(req.body.mood);
  if (mood === undefined) return res.status(400).json({ error: 'mood must be 1–5' });
  const title = req.body.title != null ? String(req.body.title).slice(0, 200).trim() : null;
  const body = req.body.body != null ? String(req.body.body).slice(0, 20000).trim() : null;
  if (mood == null && !body) return res.status(400).json({ error: 'need a mood or something written' });
  const row = create('journalEntries', {
    userId: me.id,
    date: /^\d{4}-\d{2}-\d{2}$/.test(req.body.date || '') ? req.body.date : todayLocal(),
    mood,
    title: title || null,
    body: body || null,
    loggedBy: req.isJarvis ? 'jarvis' : 'self',
  });
  res.status(201).json(row);
});

// PATCH /journal/:id  { mood?, title?, body? }  -> only my own entry.
router.patch('/journal/:id', (req, res) => {
  const me = requireParent(req, res); if (!me) return;
  const row = get('journalEntries', req.params.id);
  if (!row || row.userId !== me.id) return res.status(404).json({ error: 'not found' });
  const patch = {};
  if ('mood' in req.body) {
    const mood = clampMood(req.body.mood);
    if (mood === undefined) return res.status(400).json({ error: 'mood must be 1–5' });
    patch.mood = mood;
  }
  if ('title' in req.body) patch.title = req.body.title ? String(req.body.title).slice(0, 200).trim() || null : null;
  if ('body' in req.body) patch.body = req.body.body ? String(req.body.body).slice(0, 20000).trim() || null : null;
  const updated = update('journalEntries', req.params.id, patch);
  res.json(updated);
});

// DELETE /journal/:id  -> only my own entry (404 otherwise, so existence never leaks).
router.delete('/journal/:id', (req, res) => {
  const me = requireParent(req, res); if (!me) return;
  const row = get('journalEntries', req.params.id);
  if (!row || row.userId !== me.id) return res.status(404).json({ error: 'not found' });
  remove('journalEntries', req.params.id);
  res.status(204).end();
});

// ==================== AGREEMENTS ("us" page — PARENTS ONLY, SHARED) ====================
// The inverse of the journal: one list both parents read and write, so an
// agreement lives in writing instead of in one person's memory of a chat.
// Either parent can add, reword or remove; addedBy/updatedAt keep provenance.
// Kids never see it: nav is parent-gated, the route is role-gated, API 403s.

// Every entry has a kind: a plain agreement, a soft limit (talk first), a
// hard limit (absolute no), a messy-list entry (a person neither parent
// plays with; text = the name, note = optional context) or an interested-list
// entry (a person one parent has mentioned potential interest in; text = the
// name). Interested entries also carry `who` — the parent whose interest it
// is (username), which drives the two-column layout on the page, or 'both'
// for a couple the parents might want to play with together (its own lane).
const ENM_KINDS = ['agreement', 'soft', 'hard', 'messy', 'interested'];

// Resolve a `who` value to a real parent's username, or null if it isn't one.
function parentUsername(who) {
  const row = db.prepare("SELECT username FROM users WHERE lower(username) = lower(?) AND role = 'parent'").get(String(who || ''));
  return row ? row.username : null;
}

// `who` on an interested entry: a parent's username, or 'both' for a joint
// (as-a-couple) interest. Null if it's neither.
function interestWho(who) {
  if (String(who || '').toLowerCase() === 'both') return 'both';
  return parentUsername(who);
}

// GET /enm -> every agreement, oldest first, with the adder's display name,
// plus the parents (for the interested list's two columns).
router.get('/enm', (req, res) => {
  if (!requireParent(req, res)) return;
  const rows = db.prepare(
    `SELECT a.id, a.text, a.note, a.kind, a.who, a.addedBy, a.createdAt, a.updatedAt, u.displayName AS addedByName
       FROM enmAgreements a LEFT JOIN users u ON u.id = a.addedBy
      ORDER BY a.createdAt ASC`
  ).all();
  const parents = db.prepare("SELECT username, displayName FROM users WHERE role = 'parent' ORDER BY username").all();
  res.json({ agreements: rows, parents });
});

// POST /enm  { text, note?, kind?, who? }
router.post('/enm', (req, res) => {
  const me = requireParent(req, res); if (!me) return;
  const text = String(req.body.text || '').slice(0, 1000).trim();
  if (!text) return res.status(400).json({ error: 'an agreement needs some words' });
  const note = req.body.note != null ? String(req.body.note).slice(0, 2000).trim() : null;
  const kind = req.body.kind != null ? String(req.body.kind) : 'agreement';
  if (!ENM_KINDS.includes(kind)) return res.status(400).json({ error: `kind must be one of: ${ENM_KINDS.join(', ')}` });
  let who = null;
  if (kind === 'interested') {
    who = interestWho(req.body.who != null ? req.body.who : me.username);
    if (!who) return res.status(400).json({ error: "who must be one of the parents, or 'both'" });
  }
  const row = create('enmAgreements', { text, note: note || null, kind, who, addedBy: me.id });
  res.status(201).json(row);
});

// PATCH /enm/:id  { text?, note?, kind?, who? } — shared list, so either parent can edit.
router.patch('/enm/:id', (req, res) => {
  const me = requireParent(req, res); if (!me) return;
  const row = get('enmAgreements', req.params.id);
  if (!row) return res.status(404).json({ error: 'not found' });
  const patch = {};
  if ('text' in req.body) {
    const text = String(req.body.text || '').slice(0, 1000).trim();
    if (!text) return res.status(400).json({ error: 'an agreement needs some words' });
    patch.text = text;
  }
  if ('note' in req.body) patch.note = req.body.note ? String(req.body.note).slice(0, 2000).trim() || null : null;
  if ('kind' in req.body) {
    const kind = String(req.body.kind);
    if (!ENM_KINDS.includes(kind)) return res.status(400).json({ error: `kind must be one of: ${ENM_KINDS.join(', ')}` });
    patch.kind = kind;
  }
  // Keep `who` consistent with the (possibly changing) kind: required for
  // interested entries, cleared for everything else.
  const nextKind = patch.kind || row.kind || 'agreement';
  if (nextKind === 'interested') {
    const who = interestWho('who' in req.body ? req.body.who : (row.who || me.username));
    if (!who) return res.status(400).json({ error: "who must be one of the parents, or 'both'" });
    patch.who = who;
  } else if (row.who != null || 'who' in req.body) {
    patch.who = null;
  }
  res.json(update('enmAgreements', req.params.id, patch));
});

// DELETE /enm/:id — either parent; removing an agreement is itself a conversation
// they'll have had, the app just reflects it.
router.delete('/enm/:id', (req, res) => {
  if (!requireParent(req, res)) return;
  if (!remove('enmAgreements', req.params.id)) return res.status(404).json({ error: 'not found' });
  res.status(204).end();
});

// ==================== PROJECTS (PARENTS ONLY, PER-PERSON PRIVATE) ====================
// The "what could I pick up" shelf. Same privacy model as the journal: scoped
// to the acting user, no cross-parent reads, 404 on someone else's row so
// existence never leaks. Jarvis keeps it current via X-Jarvis-Key.
const PROJECT_STAGES = ['idea', 'planning', 'building', 'live', 'paused', 'parked', 'done'];
const PROJECT_TEXT = { name: 200, area: 40, summary: 2000, nextStep: 1000, blocker: 1000 };

function projectFields(body, { requireName }) {
  const out = {};
  for (const [k, max] of Object.entries(PROJECT_TEXT)) {
    if (!(k in body)) continue;
    out[k] = body[k] ? String(body[k]).slice(0, max).trim() || null : null;
  }
  if ('area' in out && out.area) out.area = out.area.toLowerCase();
  if (requireName || 'name' in out) {
    if (!out.name) return { error: 'a project needs a name' };
  }
  if ('stage' in body) {
    const stage = String(body.stage || '').toLowerCase();
    if (!PROJECT_STAGES.includes(stage)) return { error: `stage must be one of: ${PROJECT_STAGES.join(', ')}` };
    out.stage = stage;
  }
  return { out };
}

// GET /projects -> my projects, most recently touched first, plus the stage list.
router.get('/projects', (req, res) => {
  const me = requireParent(req, res); if (!me) return;
  const rows = db.prepare(
    `SELECT p.id, p.name, p.stage, p.area, p.summary, p.nextStep, p.blocker, p.createdAt, p.updatedAt,
            (SELECT COUNT(*) FROM projectItems i WHERE i.projectId = p.id) AS itemCount,
            (SELECT COUNT(*) FROM projectItems i WHERE i.projectId = p.id AND i.status IN ('delivered','have')) AS itemsIn,
            (SELECT COALESCE(SUM(i.paid), 0) FROM projectItems i WHERE i.projectId = p.id) AS spent,
            (SELECT COUNT(*) FROM projectNotes n WHERE n.projectId = p.id) AS noteCount
       FROM projects p WHERE p.userId = ? ORDER BY p.updatedAt DESC`
  ).all(me.id);
  res.json({ projects: rows, stages: PROJECT_STAGES });
});

router.post('/projects', (req, res) => {
  const me = requireParent(req, res); if (!me) return;
  const { out, error } = projectFields(req.body || {}, { requireName: true });
  if (error) return res.status(400).json({ error });
  res.status(201).json(create('projects', { stage: 'idea', ...out, userId: me.id }));
});

router.patch('/projects/:id', (req, res) => {
  const me = requireParent(req, res); if (!me) return;
  const row = get('projects', req.params.id);
  if (!row || row.userId !== me.id) return res.status(404).json({ error: 'not found' });
  const { out, error } = projectFields(req.body || {}, { requireName: false });
  if (error) return res.status(400).json({ error });
  res.json(update('projects', req.params.id, out));
});

router.delete('/projects/:id', (req, res) => {
  const me = requireParent(req, res); if (!me) return;
  const row = get('projects', req.params.id);
  if (!row || row.userId !== me.id) return res.status(404).json({ error: 'not found' });
  db.prepare('DELETE FROM projectItems WHERE projectId = ?').run(req.params.id);
  db.prepare('DELETE FROM projectNotes WHERE projectId = ?').run(req.params.id);
  remove('projects', req.params.id);
  res.status(204).end();
});

// ---- project detail: parts list + notes log ----
const ITEM_STATUSES = ['need', 'ordered', 'delivered', 'have'];
const ITEM_TEXT = { section: 80, name: 300, url: 1000, note: 2000 };

function myProject(req, res) {
  const me = requireParent(req, res); if (!me) return null;
  const project = get('projects', req.params.id);
  if (!project || project.userId !== me.id) { res.status(404).json({ error: 'not found' }); return null; }
  return { me, project };
}

function money(v) {
  if (v === null || v === undefined || v === '') return null;
  const n = Number(String(v).replace(/[£,\s]/g, ''));
  return Number.isFinite(n) && n >= 0 ? Math.round(n * 100) / 100 : undefined;
}

function itemFields(body, { requireName, current }) {
  const out = {};
  for (const [k, max] of Object.entries(ITEM_TEXT)) {
    if (!(k in body)) continue;
    out[k] = body[k] ? String(body[k]).slice(0, max).trim() || null : null;
  }
  if (requireName || 'name' in out) {
    if (!out.name) return { error: 'an item needs a name' };
  }
  for (const k of ['estCost', 'paid']) {
    if (!(k in body)) continue;
    const m = money(body[k]);
    if (m === undefined) return { error: `${k} must be a number of pounds` };
    out[k] = m;
  }
  if ('qty' in body) {
    const q = parseInt(body.qty, 10);
    out.qty = Number.isFinite(q) && q > 0 ? Math.min(q, 9999) : 1;
  }
  if ('sortOrder' in body) out.sortOrder = parseInt(body.sortOrder, 10) || 0;
  if ('status' in body) {
    const status = String(body.status || '').toLowerCase();
    if (!ITEM_STATUSES.includes(status)) return { error: `status must be one of: ${ITEM_STATUSES.join(', ')}` };
    out.status = status;
    // Stamp the moment it moved, so the page can say "ordered 13 Dec".
    const now = new Date().toISOString();
    const prev = current?.status;
    if (status !== prev) {
      if (status === 'ordered') { out.orderedAt = current?.orderedAt || now; out.deliveredAt = null; }
      if (status === 'delivered') { out.deliveredAt = now; if (!current?.orderedAt) out.orderedAt = now; }
      if (status === 'need') { out.orderedAt = null; out.deliveredAt = null; }
    }
  }
  // Explicit dates win (backfilling something ordered days ago).
  for (const k of ['orderedAt', 'deliveredAt']) {
    if (body[k] && !Number.isNaN(Date.parse(body[k]))) out[k] = new Date(body[k]).toISOString();
  }
  return { out };
}

// GET /projects/:id -> the project, its parts and its notes (newest first).
router.get('/projects/:id', (req, res) => {
  const ctx = myProject(req, res); if (!ctx) return;
  const items = db.prepare(
    'SELECT * FROM projectItems WHERE projectId = ? AND userId = ? ORDER BY sortOrder, createdAt'
  ).all(req.params.id, ctx.me.id);
  const notes = db.prepare(
    'SELECT * FROM projectNotes WHERE projectId = ? AND userId = ? ORDER BY createdAt DESC'
  ).all(req.params.id, ctx.me.id);
  res.json({ project: ctx.project, items, notes, statuses: ITEM_STATUSES, stages: PROJECT_STAGES });
});

router.post('/projects/:id/items', (req, res) => {
  const ctx = myProject(req, res); if (!ctx) return;
  const { out, error } = itemFields(req.body || {}, { requireName: true });
  if (error) return res.status(400).json({ error });
  if (!('sortOrder' in out)) {
    const max = db.prepare('SELECT COALESCE(MAX(sortOrder), 0) AS m FROM projectItems WHERE projectId = ?').get(req.params.id).m;
    out.sortOrder = max + 10;
  }
  const item = create('projectItems', { status: 'need', qty: 1, ...out, projectId: req.params.id, userId: ctx.me.id });
  update('projects', req.params.id, {});
  res.status(201).json(item);
});

router.patch('/projects/:id/items/:itemId', (req, res) => {
  const ctx = myProject(req, res); if (!ctx) return;
  const row = get('projectItems', req.params.itemId);
  if (!row || row.projectId !== req.params.id || row.userId !== ctx.me.id) return res.status(404).json({ error: 'not found' });
  const { out, error } = itemFields(req.body || {}, { requireName: false, current: row });
  if (error) return res.status(400).json({ error });
  const item = update('projectItems', req.params.itemId, out);
  update('projects', req.params.id, {});
  res.json(item);
});

router.delete('/projects/:id/items/:itemId', (req, res) => {
  const ctx = myProject(req, res); if (!ctx) return;
  const row = get('projectItems', req.params.itemId);
  if (!row || row.projectId !== req.params.id || row.userId !== ctx.me.id) return res.status(404).json({ error: 'not found' });
  remove('projectItems', req.params.itemId);
  res.status(204).end();
});

router.post('/projects/:id/notes', (req, res) => {
  const ctx = myProject(req, res); if (!ctx) return;
  const text = String(req.body?.text || '').slice(0, 5000).trim();
  if (!text) return res.status(400).json({ error: 'a note needs some words' });
  const note = create('projectNotes', { text, projectId: req.params.id, userId: ctx.me.id });
  update('projects', req.params.id, {});
  res.status(201).json(note);
});

router.patch('/projects/:id/notes/:noteId', (req, res) => {
  const ctx = myProject(req, res); if (!ctx) return;
  const row = get('projectNotes', req.params.noteId);
  if (!row || row.projectId !== req.params.id || row.userId !== ctx.me.id) return res.status(404).json({ error: 'not found' });
  const text = String(req.body?.text || '').slice(0, 5000).trim();
  if (!text) return res.status(400).json({ error: 'a note needs some words' });
  res.json(update('projectNotes', req.params.noteId, { text }));
});

router.delete('/projects/:id/notes/:noteId', (req, res) => {
  const ctx = myProject(req, res); if (!ctx) return;
  const row = get('projectNotes', req.params.noteId);
  if (!row || row.projectId !== req.params.id || row.userId !== ctx.me.id) return res.status(404).json({ error: 'not found' });
  remove('projectNotes', req.params.noteId);
  res.status(204).end();
});

// ==================== STOCK (PARENTS ONLY, PER-PERSON PRIVATE) ====================
// Component inventory: what's in the drawers and where. Scoped to the acting
// parent exactly like projects. Jarvis bulk-logs photo hauls via POST /stock/bulk.
const STOCK_TEXT = { name: 200, category: 60, spec: 120, package: 60, location: 120, source: 120, url: 1000, note: 2000, projectItemId: 64 };

function stockFields(body, { requireName }) {
  const out = {};
  for (const [k, max] of Object.entries(STOCK_TEXT)) {
    if (!(k in body)) continue;
    out[k] = body[k] !== null && body[k] !== undefined && body[k] !== '' ? String(body[k]).slice(0, max).trim() || null : null;
  }
  if (out.category) out.category = out.category.toLowerCase();
  if (requireName || 'name' in out) {
    if (!out.name) return { error: 'a stock item needs a name' };
  }
  for (const k of ['qty', 'lowAt']) {
    if (!(k in body)) continue;
    if (body[k] === null || body[k] === '' || body[k] === undefined) { out[k] = null; continue; }
    const n = parseInt(body[k], 10);
    if (!Number.isFinite(n) || n < 0) return { error: `${k} must be a whole number, or empty for "some"` };
    out[k] = Math.min(n, 1000000);
  }
  return { out };
}

// GET /stock?q= -> my stock (optionally searched), plus known categories + locations for pickers.
router.get('/stock', (req, res) => {
  const me = requireParent(req, res); if (!me) return;
  const q = String(req.query.q || '').trim().toLowerCase();
  let rows = db.prepare('SELECT * FROM stockItems WHERE userId = ? ORDER BY category, name, spec').all(me.id);
  if (q) {
    const terms = q.split(/\s+/);
    rows = rows.filter((r) => {
      const hay = [r.name, r.category, r.spec, r.package, r.location, r.note, r.source].filter(Boolean).join(' ').toLowerCase();
      return terms.every((t) => hay.includes(t));
    });
  }
  const all = db.prepare('SELECT DISTINCT category, location FROM stockItems WHERE userId = ?').all(me.id);
  res.json({
    items: rows,
    categories: [...new Set(all.map((r) => r.category).filter(Boolean))].sort(),
    locations: [...new Set(all.map((r) => r.location).filter(Boolean))].sort(),
  });
});

router.post('/stock', (req, res) => {
  const me = requireParent(req, res); if (!me) return;
  const { out, error } = stockFields(req.body || {}, { requireName: true });
  if (error) return res.status(400).json({ error });
  res.status(201).json(create('stockItems', { ...out, userId: me.id }));
});

// POST /stock/bulk { items: [...] } -> logs a whole haul in one go; per-item errors reported, the rest still land.
router.post('/stock/bulk', (req, res) => {
  const me = requireParent(req, res); if (!me) return;
  const items = Array.isArray(req.body?.items) ? req.body.items.slice(0, 500) : [];
  const created = []; const failures = [];
  items.forEach((it, i) => {
    const { out, error } = stockFields(it || {}, { requireName: true });
    if (error) failures.push({ index: i, error });
    else created.push(create('stockItems', { ...out, userId: me.id }));
  });
  res.status(201).json({ created, failures });
});

// PATCH /stock/:id — fields, or { delta: -2 } to use/add some without retyping the count.
router.patch('/stock/:id', (req, res) => {
  const me = requireParent(req, res); if (!me) return;
  const row = get('stockItems', req.params.id);
  if (!row || row.userId !== me.id) return res.status(404).json({ error: 'not found' });
  const { out, error } = stockFields(req.body || {}, { requireName: false });
  if (error) return res.status(400).json({ error });
  if ('delta' in (req.body || {})) {
    const d = parseInt(req.body.delta, 10);
    if (!Number.isFinite(d)) return res.status(400).json({ error: 'delta must be a whole number' });
    out.qty = Math.max(0, (row.qty ?? 0) + d);
  }
  res.json(update('stockItems', req.params.id, out));
});

router.delete('/stock/:id', (req, res) => {
  const me = requireParent(req, res); if (!me) return;
  const row = get('stockItems', req.params.id);
  if (!row || row.userId !== me.id) return res.status(404).json({ error: 'not found' });
  remove('stockItems', req.params.id);
  res.status(204).end();
});

// ==================== DROID (R2 vocaliser, PARENTS ONLY) ====================
// Proxies the droidspeak server on the Jarvis box (LAN :3090) so the R2 mood
// panel works from cracky.co.uk away from home. The voice is our own tagged
// slice library, but the audio it plays is film-derived builder-club sound, so
// this stays behind the parent login and only whitelisted params pass through.
const DROID_URL = process.env.DROIDSPEAK_URL || 'http://192.168.1.11:3090';
const DROID_PARAMS = ['h', 's', 'a', 'sc', 'zap', 'seed', 'pitch', 'speed', 'mood', 'intensity'];
function droidQuery(src) {
  const q = new URLSearchParams({ engine: 'vox' });
  for (const k of DROID_PARAMS) {
    const v = src[k];
    if (v === undefined || v === null || v === '') continue;
    if (k === 'mood') { if (/^[a-z]{2,12}$/.test(String(v))) q.set(k, String(v)); continue; }
    if (Number.isFinite(+v)) q.set(k, String(+v));
  }
  return q;
}
router.get('/droid/tts', async (req, res) => {
  if (!requireParent(req, res)) return;
  try {
    const r = await fetch(`${DROID_URL}/api/tts.wav?${droidQuery(req.query)}`, { signal: AbortSignal.timeout(15000) });
    if (!r.ok) return res.status(502).json({ error: `droid ${r.status}` });
    const buf = Buffer.from(await r.arrayBuffer());
    res.set({
      'Content-Type': 'audio/wav', 'Cache-Control': 'no-store',
      'X-Droid-Seconds': r.headers.get('x-droidspeak-seconds') || '',
    }).send(buf);
  } catch (e) {
    res.status(502).json({ error: 'droid server unreachable' });
  }
});
router.post('/droid/dome', async (req, res) => {
  if (!requireParent(req, res)) return;
  try {
    const body = Object.fromEntries(droidQuery(req.body || {}));
    delete body.engine;
    const r = await fetch(`${DROID_URL}/api/lib/dome`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body), signal: AbortSignal.timeout(12000),
    });
    res.status(r.ok ? 200 : 502).json(r.ok ? { ok: true } : { error: `dome ${r.status}` });
  } catch (e) {
    res.status(502).json({ error: 'droid server unreachable' });
  }
});

export default router;
