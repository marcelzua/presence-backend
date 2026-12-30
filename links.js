// presence. - invitation links, and a copy of everybody's seeks
//
// Public link:  anybody may open it and pass it on.
// Private link: opens only for the numbers the host invited, each on one phone.
//               The numbers arrive here already scrambled; the key for that is in
//               the part of the link after the #, which browsers never send.
// Seeks:        kept under a random key. In browsers the key is a cookie that the
//               page itself cannot read, and that Safari does not clear after a week.
const crypto = require('crypto');

const sha = s => crypto.createHash('sha256').update(String(s)).digest('hex');
const ALPHABET = '23456789abcdefghjkmnpqrstuvwxyzABCDEFGHJKLMNPQRSTUVWXYZ';
const newId = n => Array.from(crypto.randomBytes(n), b => ALPHABET[b % ALPHABET.length]).join('');
const HEX = /^[0-9a-f]{40,64}$/;
const ID = /^[0-9A-Za-z]{6,16}$/;
const text = (v, max) => String(v ?? '').replace(/[\u0000-\u001f\u007f]+/g, ' ').trim().slice(0, max);
// A name is a name: no links or numbers to call in somebody else's invitation
const nameOf = v => { const s = text(v, 24); return /https?:|www\.|\.\w{2,}\/|@|\d{5,}/i.test(s) ? '' : s; };
const dayOf = (d, plus = 0) => { const t = Date.parse(String(d).slice(0, 10) + 'T00:00:00Z'); return isNaN(t) ? null : new Date(t + plus * 864e5).toISOString().slice(0, 10); };

module.exports = function links(app, { db, limiter, guard, findEvent, loadCity, fetch, cityNames }) {
  const making = limiter(60, 60), opening = limiter(300, 10), knocking = limiter(40, 15), keeping = limiter(200, 10), asking = limiter(20, 10);
  const slow = (l, req, res) => { if (l.full(req.ip)) { res.status(429).json({ error: 'slow down' }); return true; } l.add(req.ip); return false; };
  // Saving comes through presence.events, so the visitor's own address is the first one listed
  const visitor = req => ({ ip: keyFrom(req) || String(req.headers['x-forwarded-for'] || req.ip).split(',')[0].trim() });
  const body = req => (req.body && typeof req.body === 'object' ? req.body : {});

  // ---------- public: pass it on ----------
  app.post('/link', guard(async (req, res) => {
    if (slow(making, req, res)) return;
    const { events, city, from } = body(req);
    const where = cityNames[String(city || '').toLowerCase()];
    const ids = [...new Set(Array.isArray(events) ? events.map(String) : [])].slice(0, 12);
    if (!where || !ids.length) return res.status(400).json({ error: 'events' });
    // Only events we really list: nobody can put their own text on our page.
    let found = ids.map(id => findEvent(id, where));
    if (found.some(e => !e)) { await loadCity(where); found = ids.map(id => findEvent(id, where, true)); }
    found = found.filter(Boolean);
    if (!found.length) return res.status(404).json({ error: 'no such event' });
    const last = found.map(e => dayOf(e.eventKind === 'ongoing' && e.dateEnd ? e.dateEnd : e.date, 1)).filter(Boolean).sort().pop();
    const until = [last, dayOf(new Date(Date.now() + 200 * 864e5).toISOString())].sort()[0];
    const data = { from: nameOf(from), city: where, events: found.map(e => ({ ...e, vibeChecks: [] })) };
    for (let i = 0; i < 4; i++) {
      const id = newId(7);
      if (await db('presence_link_make', { p_id: id, p_private: false, p_data: data, p_host: '', p_until: until })) return res.json({ id, count: found.length });
    }
    throw new Error('no free id');
  }));

  app.get('/link/:id', guard(async (req, res) => {
    if (slow(opening, req, res)) return;
    res.set('Cache-Control', 'no-store');
    if (!ID.test(req.params.id)) return res.json({ is: 'over' });
    res.json((await db('presence_link_look', { p_id: req.params.id })) || { is: 'over' });
  }));

  // ---------- private: the host ----------
  app.post('/private', guard(async (req, res) => {
    if (slow(making, req, res)) return;
    const { event: e, host, guests } = body(req);
    if (!e || !HEX.test(host || '') || !text(e.name, 120) || !dayOf(e.date) || !/^\d\d:\d\d$/.test(e.timeStart || '')) return res.status(400).json({ error: 'event' });
    if (Date.parse(dayOf(e.date)) < Date.now() - 2 * 864e5 || Date.parse(dayOf(e.date)) > Date.now() + 400 * 864e5) return res.status(400).json({ error: 'date' });
    const at = v => (Number.isFinite(Number(v)) && Math.abs(Number(v)) <= 180 ? Number(v) : 0);
    const data = {
      from: nameOf(e.from), name: text(e.name, 120), venue: text(e.venue, 120), address: text(e.address, 200),
      description: text(e.description, 400), date: dayOf(e.date) + `T${e.timeStart}:00`, timeStart: e.timeStart,
      lat: at(e.lat), lng: at(e.lng), tags: (Array.isArray(e.tags) ? e.tags : []).map(t => text(t, 30)).filter(t => /^is:[a-z/]+$/.test(t)).slice(0, 2),
    };
    const who = (Array.isArray(guests) ? guests : []).filter(w => HEX.test(w)).slice(0, 300);
    for (let i = 0; i < 4; i++) {
      const id = newId(10);
      if (!await db('presence_link_make', { p_id: id, p_private: true, p_data: data, p_host: sha(host), p_until: dayOf(e.date, 1) })) continue;
      const view = await db('presence_host_do', { p_id: id, p_host: sha(host), p_do: 'add', p_who: who });
      return res.json({ id, view });
    }
    throw new Error('no free id');
  }));

  app.post('/private/:id/host', guard(async (req, res) => {
    if (slow(opening, req, res)) return;
    const { host, act, who } = body(req);
    if (!ID.test(req.params.id) || !HEX.test(host || '')) return res.status(400).json({ error: 'host' });
    const list = (Array.isArray(who) ? who : []).filter(w => HEX.test(w)).slice(0, 300);
    const view = ['add', 'remove', 'free', 'close', 'seen'].includes(act)
      ? await db('presence_host_do', { p_id: req.params.id, p_host: sha(host), p_do: act, p_who: list })
      : await db('presence_host_view', { p_id: req.params.id, p_host: sha(host) });
    if (!view) return res.status(404).json({ error: 'gone' });
    res.json({ view });
  }));

  // ---------- private: a guest ----------
  app.post('/private/:id', guard(async (req, res) => {
    // Guessing numbers is slow: only so many wrong ones per address
    if (knocking.full(req.ip)) return res.status(429).json({ error: 'slow down' });
    const { who, phone, going, name } = body(req);
    if (!ID.test(req.params.id) || !HEX.test(who || '') || !HEX.test(phone || '')) return res.status(400).json({ error: 'who' });
    const args = { p_id: req.params.id, p_who: who, p_phone: sha(phone) };
    const out = typeof going === 'boolean'
      ? await db('presence_guest_answer', { ...args, p_going: going, p_name: nameOf(name) })
      : await db('presence_guest_open', args);
    if (out.is !== 'guest') knocking.add(req.ip);
    res.set('Cache-Control', 'no-store').json(out);
  }));

  // ---------- where is this address? Asked of OpenStreetMap, not remembered ----------
  let lastAsk = 0;
  app.post('/where', guard(async (req, res) => {
    if (slow(asking, req, res)) return;
    const q = text(body(req).q, 160);
    if (q.length < 5) return res.json({ found: null });
    const wait = Math.max(0, lastAsk + 1100 - Date.now());
    lastAsk = Date.now() + wait;
    await new Promise(r => setTimeout(r, wait));
    const r = await fetch('https://nominatim.openstreetmap.org/search?' + new URLSearchParams({ q, format: 'json', limit: '1' }),
      { headers: { 'User-Agent': 'presence-events/1.0 (https://presence.events)' }, timeout: 12000 });
    const [hit] = r.ok ? await r.json() : [];
    res.json({ found: hit ? { lat: Number(hit.lat), lng: Number(hit.lon), label: text(hit.display_name, 120) } : null });
  }));

  // ---------- seeks ----------
  const COOKIE = 'presence';
  const cookieKey = req => (String(req.headers.cookie || '').match(/(?:^|;\s*)presence=([0-9a-f]{64})(?:;|$)/) || [])[1];
  const keyFrom = req => (HEX.test(body(req).key || '') ? body(req).key : cookieKey(req));
  const giveCookie = (res, key) => res.set('Set-Cookie', `${COOKIE}=${key}; Path=/; Max-Age=${400 * 86400}; HttpOnly; Secure; SameSite=Lax`);
  app.post('/keep', guard(async (req, res) => {
    if (slow(keeping, visitor(req), res)) return;
    const { data, app: inApp } = body(req);
    if (!data || typeof data !== 'object' || JSON.stringify(data).length > 250000) return res.status(400).json({ error: 'data' });
    const key = keyFrom(req) || crypto.randomBytes(32).toString('hex');
    await db('presence_keep_put', { p_key: sha(key), p_data: data });
    if (!inApp) giveCookie(res, key);          // renewed on every save
    res.set('Cache-Control', 'no-store').json(inApp ? { key } : { ok: true });
  }));
  app.post('/keep/get', guard(async (req, res) => {
    if (slow(keeping, visitor(req), res)) return;
    const key = keyFrom(req);
    res.set('Cache-Control', 'no-store').json({ data: key ? await db('presence_keep_get', { p_key: sha(key) }) : null });
  }));
  app.post('/keep/drop', guard(async (req, res) => {
    const key = keyFrom(req);
    if (key) await db('presence_keep_drop', { p_key: sha(key) });
    res.set('Set-Cookie', `${COOKIE}=; Path=/; Max-Age=0; HttpOnly; Secure; SameSite=Lax`).json({ ok: true });
  }));

  const tidy = () => db('presence_links_cleanup').catch(e => console.warn('[links] cleanup', e.message));
  setTimeout(tidy, 90000).unref();
  setInterval(tidy, 24 * 3600 * 1000).unref();
};
