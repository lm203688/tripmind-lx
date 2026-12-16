/* TripMind business module: local-first single-trip planning + BYOK AI itinerary.
   Flow: create one trip (name, destination, dates, budget) -> add day-by-day places with
   addresses/times/costs -> tick a packing and to-do checklist -> keep budget totals in view
   -> BYOK AI drafts a daily plan, route, budget split and checklist. Offline first (sw).
   Free: one trip by hand, up to ~20 AI generations per month (soft limit). Pro: unlimited.
   TripMind is a trip planning tool; it does not book travel, sell tickets, or provide
   financial advice. v1 excludes collaboration, live sync, booking, email import, multi-currency.
   Factory module contract: MODULE = { id, title, order, init(ctx), render(el) }. */
import { makeLimit } from './limit.js';

export const MODULE = {
  id: 'tripmind',
  title: 'Trip',
  order: 70,
  async init(ctx) {
    const api = makeTripmind(ctx.config, ctx);
    ctx.tripmind = api;
    return api;
  },
  render(el) { el.__api.render(el); }
};

export function makeTripmind(config, ctx) {
  const cfg = config || {};
  const aiLimit = (ctx && ctx.limit) || makeLimit({ prefix: 'tripmind_ai_', max: 20 });
  const isPro = () => Boolean(ctx && ctx.pro && ctx.pro.isPro && ctx.pro.isPro());

  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  }
  function money(cents) { return '$' + (Number(cents || 0) / 100).toFixed(2); }
  function dayLabel(day) { return 'Day ' + day; }

  /* ---------- trips ---------- */

  async function listTrips() {
    return (await ctx.db.getAll('trips')).sort((a, b) => String(a.startISO || '').localeCompare(String(b.startISO || '')));
  }

  async function currentTrip() {
    const t = await listTrips();
    return t[0] || null;
  }

  async function createTrip(rec) {
    const name = String(rec.name || '').trim();
    const destination = String(rec.destination || '').trim();
    if (!name) return { ok: false, error: 'Enter a trip name.' };
    if (!destination) return { ok: false, error: 'Enter a destination.' };
    const existing = await listTrips();
    if (existing.length >= (cfg.maxTrips || 1)) {
      return { ok: false, error: 'TripMind plans one trip at a time in Free. Delete the current trip to start another.' };
    }
    const startISO = String(rec.startISO || '').trim() || new Date().toISOString().slice(0, 10);
    const endISO = String(rec.endISO || '').trim() || startISO;
    const budgetCents = Math.max(0, Math.round(Number(rec.budgetCents || 0)));
    const id = await ctx.db.add('trips', {
      name, destination, startISO, endISO, budgetCents, currency: 'USD', createdAt: new Date().toISOString()
    });
    return { ok: true, id };
  }

  async function updateTrip(id, rec) {
    const t = (await listTrips()).find((x) => String(x.id) === String(id));
    if (!t) return { ok: false, error: 'Trip not found.' };
    await ctx.db.put('trips', Object.assign({}, t, rec));
    return { ok: true };
  }

  async function removeTrip(id) {
    await ctx.db.del('trips', id);
    const days = (await ctx.db.getAll('trip_days')).filter((d) => String(d.tripId) === String(id));
    await Promise.all(days.map((d) => ctx.db.del('trip_days', d.id)));
    const cl = (await ctx.db.getAll('checklist')).filter((d) => String(d.tripId) === String(id));
    await Promise.all(cl.map((d) => ctx.db.del('checklist', d.id)));
    return { ok: true };
  }

  /* ---------- days ---------- */

  async function listDays(tripId) {
    return (await ctx.db.getAll('trip_days'))
      .filter((d) => String(d.tripId) === String(tripId))
      .sort((a, b) => Number(a.day || 0) - Number(b.day || 0) || String(a.timeISO || '').localeCompare(String(b.timeISO || '')));
  }

  async function addDay(rec) {
    const place = String(rec.place || '').trim();
    if (!place) return { ok: false, error: 'Enter a place.' };
    const costCents = Math.max(0, Math.round(Number(rec.costCents || 0)));
    const id = await ctx.db.add('trip_days', {
      tripId: String(rec.tripId),
      day: Math.max(1, parseInt(rec.day, 10) || 1),
      place,
      address: String(rec.address || '').trim(),
      timeISO: String(rec.timeISO || '').trim(),
      costCents,
      note: String(rec.note || '').trim()
    });
    return { ok: true, id };
  }

  async function removeDay(id) { await ctx.db.del('trip_days', id); return { ok: true }; }

  /* ---------- checklist ---------- */

  async function listChecklist(tripId) {
    return (await ctx.db.getAll('checklist')).filter((c) => String(c.tripId) === String(tripId));
  }

  async function addChecklist(rec) {
    const item = String(rec.item || '').trim();
    if (!item) return { ok: false, error: 'Enter an item.' };
    const id = await ctx.db.add('checklist', { tripId: String(rec.tripId), item, done: false });
    return { ok: true, id };
  }

  async function toggleChecklist(id) {
    const all = await ctx.db.getAll('checklist');
    const c = all.find((x) => String(x.id) === String(id));
    if (!c) return { ok: false, error: 'Item not found.' };
    await ctx.db.put('checklist', Object.assign({}, c, { done: !c.done }));
    return { ok: true, done: !c.done };
  }

  async function removeChecklist(id) { await ctx.db.del('checklist', id); return { ok: true }; }

  /* ---------- budget ---------- */

  async function budgetTotals(tripId) {
    const days = await listDays(tripId);
    const byDay = {};
    let spent = 0;
    for (const d of days) {
      const c = Number(d.costCents || 0);
      byDay[Number(d.day || 1)] = (byDay[Number(d.day || 1)] || 0) + c;
      spent += c;
    }
    const trip = (await listTrips()).find((t) => String(t.id) === String(tripId));
    const budget = Number(trip && trip.budgetCents || 0);
    return { spent, budget, remaining: budget - spent, byDay };
  }

  /* ---------- AI itinerary (BYOK, no proxy) ---------- */

  function tripText(trip) {
    const days = trip.endISO && trip.startISO
      ? Math.max(1, Math.round((Date.parse(trip.endISO) - Date.parse(trip.startISO)) / 86400000) + 1)
      : 1;
    return 'Trip: ' + trip.name + ' | destination: ' + trip.destination +
      ' | ' + trip.startISO + ' to ' + trip.endISO + ' (' + days + ' days)' +
      ' | budget: ' + money(trip.budgetCents) + ' USD | single trip, no booking needed.';
  }

  async function generateItinerary(opts) {
    opts = opts || {};
    if (!isPro() && aiLimit.remaining() === 0) {
      return { ok: false, error: 'Free plan AI generations are used up this month (up to ~' + aiLimit.max + '). Pro removes the limit.' };
    }
    const trip = await currentTrip();
    if (!trip) return { ok: false, error: 'Create a trip first.' };
    const input = tripText(trip);
    const apiKey = (ctx.settings && ctx.settings.getKey()) || '';
    const r = await ctx.gemini.extract(input, { mock: !!opts.mock, apiKey, provider: 'gemini' });
    if (!r.ok) return { ok: false, error: r.error || 'AI request failed.' };
    const d = r.data || {};
    if (Array.isArray(d.days)) {
      for (const day of d.days.slice(0, 30)) {
        const items = Array.isArray(day.items) ? day.items.slice(0, 30) : [];
        for (const it of items) {
          if (it && it.place) await ctx.db.add('trip_days', {
            tripId: String(trip.id), day: Math.max(1, parseInt(day.day, 10) || 1),
            place: String(it.place), address: '', timeISO: String(it.time || ''), costCents: Math.max(0, Math.round(Number(it.cost || 0) * 100)), note: ''
          });
        }
      }
    }
    if (Array.isArray(d.checklist)) {
      for (const item of d.checklist.slice(0, 50)) {
        if (item) await ctx.db.add('checklist', { tripId: String(trip.id), item: String(item), done: false });
      }
    }
    if (!isPro()) aiLimit.recordUsage();
    return { ok: true, data: d };
  }

  /* ---------- UI ---------- */

  async function render(el) {
    const trip = await currentTrip();
    if (!trip) { await renderNew(el); return; }
    const days = await listDays(trip.id);
    const checklist = await listChecklist(trip.id);
    const budget = await budgetTotals(trip.id);
    const remaining = aiLimit.remaining();
    const maxDay = days.length ? Math.max.apply(null, days.map((d) => Number(d.day || 1))) : 1;
    const byDayMap = {};
    days.forEach((d) => { const k = Number(d.day || 1); (byDayMap[k] = byDayMap[k] || []).push(d); });
    const dayNos = Object.keys(byDayMap).map(Number).sort((a, b) => a - b);

    el.innerHTML =
      '<div class="panel">' +
        '<div class="row"><div class="grow"><h2>' + esc(trip.name) + ' - ' + esc(trip.destination) + '</h2>' +
        '<p class="muted small">' + esc(trip.startISO) + ' to ' + esc(trip.endISO) + ' | budget ' + money(trip.budgetCents) + ' | ' +
        '<b>' + money(budget.remaining) + '</b> left (' + money(budget.spent) + ' planned)</p></div>' +
        '<button class="ghost" data-x="delete">Delete trip</button></div>' +
        '<div class="row"><button class="ghost" data-x="edit">Edit trip</button>' +
        '<button class="ghost" data-x="gen">Generate with AI</button>' +
        '<button class="ghost" data-x="genmock">Preview (offline demo)</button></div>' +
        '<p class="muted small" data-x="ainote">' + (isPro() ? 'Pro: unlimited AI generation.' : 'Free: up to ~' + aiLimit.max + ' AI generations per month, ' + remaining + ' left.') + '</p>' +
      '</div>' +
      '<div class="panel"><h2>Daily plan</h2><div class="list" data-x="days"></div></div>' +
      '<div class="panel"><h2>Add a place</h2>' +
        '<div class="grid">' +
        '<label><span>Day</span><input data-x="day" type="number" min="1" value="' + maxDay + '" /></label>' +
        '<label><span>Place</span><input data-x="place" placeholder="Museum" /></label>' +
        '<label><span>Address</span><input data-x="address" placeholder="Main street 1" /></label>' +
        '<label><span>Time</span><input data-x="time" type="time" /></label>' +
        '<label><span>Cost ($)</span><input data-x="cost" type="number" min="0" step="0.01" placeholder="0" /></label>' +
        '<label><span>Note</span><input data-x="note" placeholder="Optional" /></label>' +
        '</div>' +
        '<div class="row"><button class="primary" data-x="add">Add place</button></div>' +
        '<p class="muted small" data-x="notice"></p>' +
      '</div>' +
      '<div class="panel"><h2>Checklist</h2>' +
        '<div class="row"><input data-x="item" placeholder="Packing or to-do item" /><button class="primary" data-x="additem">Add</button></div>' +
        '<div class="list" data-x="checklist"></div>' +
      '</div>' +
      '<div class="panel"><h2>Budget</h2><div class="grid" data-x="budget"></div>' +
      '<p class="muted small">TripMind is a planning tool. It does not book travel, sell tickets, or provide financial advice. The open-in-maps link opens your own maps app to the address.</p></div>';

    function q(s) { return el.querySelector(s); }
    function mapsUrl(a) { return 'https://www.openstreetmap.org/search?query=' + encodeURIComponent(a); }

    function renderDays() {
      const box = q('[data-x="days"]');
      if (!dayNos.length) { box.innerHTML = '<p class="muted">No places yet. Add one, or let the AI draft the day plan.</p>'; return; }
      let html = '';
      for (const dn of dayNos) {
        const items = byDayMap[dn];
        const spent = items.reduce((a, b) => a + Number(b.costCents || 0), 0);
        html += '<div class="item"><b>' + dayLabel(dn) + '</b> <span class="muted small">' + money(spent) + ' planned</span></div>';
        html += items.map((d) =>
          '<div class="item sub"><b>' + esc(d.place) + '</b>' +
          (d.timeISO ? ' <span class="muted small">' + esc(d.timeISO) + '</span>' : '') +
          (d.address ? ' <a href="' + esc(mapsUrl(d.address)) + '" target="_blank" rel="noopener">' + esc(d.address) + '</a>' : '') +
          (d.costCents ? ' <span class="badge">' + money(d.costCents) + '</span>' : '') +
          (d.note ? ' <span class="muted small">' + esc(d.note) + '</span>' : '') +
          '<span class="grow"></span><button class="ghost" data-deld="' + esc(d.id) + '">Remove</button></div>').join('');
      }
      box.innerHTML = html;
      box.querySelectorAll('[data-deld]').forEach((b) => {
        b.addEventListener('click', async () => { await api.removeDay(b.dataset.deld); await render(el); });
      });
    }

    function renderChecklist() {
      const box = q('[data-x="checklist"]');
      if (!checklist.length) { box.innerHTML = '<p class="muted">Nothing yet. Add an item, or let the AI draft one.</p>'; return; }
      box.innerHTML = checklist.map((c) =>
        '<div class="item"><label class="inline"><input type="checkbox" data-tgl="' + esc(c.id) + '"' + (c.done ? ' checked' : '') + ' /> ' +
        '<span class="' + (c.done ? 'strike' : '') + '">' + esc(c.item) + '</span></label>' +
        '<span class="grow"></span><button class="ghost" data-delc="' + esc(c.id) + '">Remove</button></div>').join('');
      box.querySelectorAll('[data-tgl]').forEach((b) => {
        b.addEventListener('change', async () => { await api.toggleChecklist(b.dataset.tgl); await render(el); });
      });
      box.querySelectorAll('[data-delc]').forEach((b) => {
        b.addEventListener('click', async () => { await api.removeChecklist(b.dataset.delc); await render(el); });
      });
    }

    function renderBudget() {
      const box = q('[data-x="budget"]');
      box.innerHTML =
        '<div class="metric"><b>' + money(budget.budget) + '</b><span>total budget</span></div>' +
        '<div class="metric"><b>' + money(budget.spent) + '</b><span>planned</span></div>' +
        '<div class="metric"><b>' + money(budget.remaining) + '</b><span>left</span></div>' +
        '<div class="metric"><b>' + dayNos.length + '</b><span>days planned</span></div>';
    }

    q('[data-x="add"]').addEventListener('click', async () => {
      const r = await api.addDay({ tripId: trip.id, day: q('[data-x="day"]').value, place: q('[data-x="place"]').value, address: q('[data-x="address"]').value, timeISO: q('[data-x="time"]').value, costCents: Math.round((Number(q('[data-x="cost"]').value) || 0) * 100), note: q('[data-x="note"]').value });
      q('[data-x="notice"]').textContent = r.ok ? 'Place added.' : r.error;
      if (r.ok) { q('[data-x="place"]').value = ''; q('[data-x="address"]').value = ''; q('[data-x="time"]').value = ''; q('[data-x="cost"]').value = ''; q('[data-x="note"]').value = ''; }
    });

    q('[data-x="additem"]').addEventListener('click', async () => {
      const r = await api.addChecklist({ tripId: trip.id, item: q('[data-x="item"]').value });
      q('[data-x="item"]').value = '';
      if (r.ok) await render(el); else q('[data-x="notice"]').textContent = r.error;
    });

    q('[data-x="delete"]').addEventListener('click', async () => {
      if (window.confirm('Delete this trip and all of its places and checklist items?')) { await api.removeTrip(trip.id); await render(el); }
    });

    q('[data-x="edit"]').addEventListener('click', () => { renderEdit(el, trip); });

    q('[data-x="gen"]').addEventListener('click', async () => {
      const r = await api.generateItinerary({});
      if (r.ok) { q('[data-x="notice"]').textContent = 'AI added a draft plan. Review and edit each item.'; await render(el); }
      else q('[data-x="notice"]').textContent = r.error || 'AI request failed.';
    });

    q('[data-x="genmock"]').addEventListener('click', async () => {
      const r = await api.generateItinerary({ mock: true });
      if (r.ok) { q('[data-x="notice"]').textContent = 'Offline demo added a draft plan. Review and edit each item.'; await render(el); }
      else q('[data-x="notice"]').textContent = r.error || 'AI request failed.';
    });

    renderDays();
    renderChecklist();
    renderBudget();
  }

  async function renderNew(el) {
    el.innerHTML =
      '<div class="panel narrow"><h2>Start a trip</h2>' +
      '<div class="grid">' +
      '<label><span>Trip name</span><input data-x="name" placeholder="Japan trip" /></label>' +
      '<label><span>Destination</span><input data-x="destination" placeholder="Tokyo" /></label>' +
      '<label><span>Start date</span><input data-x="start" type="date" /></label>' +
      '<label><span>End date</span><input data-x="end" type="date" /></label>' +
      '<label><span>Budget ($)</span><input data-x="budget" type="number" min="0" step="0.01" placeholder="1000" /></label>' +
      '</div>' +
      '<div class="row"><button class="primary" data-x="create">Create trip</button></div>' +
      '<p class="muted small">Free: one trip at a time, planned by hand, plus up to ~' + aiLimit.max + ' AI generations per month. Pro removes the AI limit.</p>' +
      '<p class="muted small" data-x="notice"></p></div>';
    const q = (s) => el.querySelector(s);
    q('[data-x="create"]').addEventListener('click', async () => {
      const r = await api.createTrip({ name: q('[data-x="name"]').value, destination: q('[data-x="destination"]').value, startISO: q('[data-x="start"]').value, endISO: q('[data-x="end"]').value, budgetCents: Math.round((Number(q('[data-x="budget"]').value) || 0) * 100) });
      q('[data-x="notice"]').textContent = r.ok ? 'Trip created.' : r.error;
      if (r.ok) await render(el);
    });
  }

  function renderEdit(el, trip) {
    el.innerHTML =
      '<div class="panel narrow"><h2>Edit trip</h2>' +
      '<div class="grid">' +
      '<label><span>Trip name</span><input data-x="name" value="' + esc(trip.name) + '" /></label>' +
      '<label><span>Destination</span><input data-x="destination" value="' + esc(trip.destination) + '" /></label>' +
      '<label><span>Start date</span><input data-x="start" type="date" value="' + esc(trip.startISO) + '" /></label>' +
      '<label><span>End date</span><input data-x="end" type="date" value="' + esc(trip.endISO) + '" /></label>' +
      '<label><span>Budget ($)</span><input data-x="budget" type="number" min="0" step="0.01" value="' + (Number(trip.budgetCents) / 100).toFixed(2) + '" /></label>' +
      '</div>' +
      '<div class="row"><button class="primary" data-x="save">Save</button><button class="ghost" data-x="cancel">Cancel</button></div>' +
      '<p class="muted small" data-x="notice"></p></div>';
    const q = (s) => el.querySelector(s);
    q('[data-x="save"]').addEventListener('click', async () => {
      const r = await api.updateTrip(trip.id, { name: q('[data-x="name"]').value, destination: q('[data-x="destination"]').value, startISO: q('[data-x="start"]').value, endISO: q('[data-x="end"]').value, budgetCents: Math.round((Number(q('[data-x="budget"]').value) || 0) * 100) });
      if (r.ok) await render(el); else q('[data-x="notice"]').textContent = r.error;
    });
    q('[data-x="cancel"]').addEventListener('click', () => render(el));
  }

  return {
    listTrips, currentTrip, createTrip, updateTrip, removeTrip,
    listDays, addDay, removeDay, listChecklist, addChecklist, toggleChecklist, removeChecklist,
    budgetTotals, generateItinerary, render
  };
}
