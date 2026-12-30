// presence. - login code, anonymous totals, dashboard
//
// Nothing here knows who anybody is. The app sends no phone number and no ID.
// The phone itself remembers when it was last here and only says "someone came back".
//
// Settings (Render > Environment). None of them is ever written in the code:
//   SUPABASE_SECRET_KEY  the backend's own key to the database
//   JOKER_CODE           the code that opens the app without an SMS
//   STATS_PASSWORD       opens the dashboard at /stats
//   CONTACT_EMAIL        shown on the privacy and terms pages
//   OPERATOR_NAME        the person or company behind presence, shown there too (optional)
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const fetch = require('node-fetch');

const E = process.env;
const DETAILS = new Set(['venue_open', 'venue_seek', 'venue_shun', 'genre_open', 'genre_seek',
  'genre_shun', 'genre_filter', 'search_none', 'vibe_far']);
// Counted per week of joining: the detail is the Monday of that week, nothing finer
const WEEKS = new Set(['joined', 'ret_day', 'ret_week', 'ret_month', 'w1', 'w2', 'w3', 'w4', 'w5', 'w6',
  'days2', 'days4', 'days8', 'days20']);
const isWeek = s => /^\d{4}-\d\d-\d\d$/.test(s) && new Date(s + 'T00:00Z').getUTCDay() === 1
  && Math.abs(Date.now() - new Date(s + 'T00:00Z')) < 400 * 86400000;
const COUNTS = new Set(['new', 'back', 'month', 'app_open', 'login_open', 'login_ok', 'login_wrong',
  'screen_map', 'screen_events', 'screen_route',
  'event_open', 'event_dtl', 'seek', 'seek_off', 'shun', 'undo',
  'vibe_open', 'vibe_send', 'vibe_close', 'vibe_fix', 'vibe_early', 'vibe_away', 'vibe_lost', 'gps_yes', 'gps_no',
  'kids_on', 'kids_off', 'city_change', 'time_hot', 'time_tonight', 'time_tomorrow', 'time_soon',
  'map_now', 'map_tonight', 'map_card', 'search', 'pass_on',
  'private_new', 'invite_yes', 'invite_no', 'link_open', 'link_seek', 'link_new', 'kept_back']);

const same = (a, b) => {
  const h = s => crypto.createHash('sha256').update(String(s)).digest();
  return crypto.timingSafeEqual(h(a), h(b));
};
const cityOf = c => {
  const s = String(c || '').trim().slice(0, 40);
  return /^[\p{L} .'-]+$/u.test(s) ? s : '';
};

function missing() {
  const m = ['SUPABASE_SECRET_KEY', 'JOKER_CODE', 'STATS_PASSWORD', 'CONTACT_EMAIL'].filter(k => !E[k]);
  if (E.STATS_PASSWORD && E.STATS_PASSWORD.length < 10) m.push('STATS_PASSWORD is too short');
  return m;
}
const ready = () => !!E.JOKER_CODE;

// n tries per address within a time window; nothing is stored
function limiter(max, minutes) {
  const seen = new Map();
  setInterval(() => { const t = Date.now(); for (const [k, v] of seen) if (v.until < t) seen.delete(k); }, 60000).unref();
  return {
    full: ip => { const v = seen.get(ip); return !!v && v.until > Date.now() && v.n >= max; },
    add: ip => {
      const v = seen.get(ip);
      if (!v || v.until < Date.now()) seen.set(ip, { n: 1, until: Date.now() + minutes * 60000 });
      else v.n++;
    },
  };
}

module.exports = function insights(app, { SUPABASE_URL, findEvent, loadCity, cityNames }) {
  app.set('trust proxy', 1);          // Render sits in front of us

  async function db(fn, args) {
    const res = await fetch(`${SUPABASE_URL}/rest/v1/rpc/${fn}`, {
      method: 'POST',
      headers: {
        apikey: E.SUPABASE_SECRET_KEY,
        Authorization: `Bearer ${E.SUPABASE_SECRET_KEY}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(args || {}),
      timeout: 15000,
    });
    const text = await res.text();
    if (!res.ok) throw new Error(`${fn} ${res.status} ${text.slice(0, 160)}`);
    return text ? JSON.parse(text) : null;
  }

  const wrongCodes = limiter(10, 15);
  const wrongPasswords = limiter(8, 15);
  const counts = limiter(120, 10);
  const guard = handler => async (req, res) => {
    try { await handler(req, res); }
    catch (e) { console.warn('[insights]', e.message); res.status(502).json({ error: 'database' }); }
  };

  // ---------- login: is this code right? The number never leaves the phone ----------
  app.post('/auth/login', (req, res) => {
    if (!ready()) return res.status(503).json({ error: 'not set up' });
    if (wrongCodes.full(req.ip)) return res.status(429).json({ error: 'too many tries' });
    if (!same((req.body || {}).code || '', E.JOKER_CODE)) {
      wrongCodes.add(req.ip);
      return res.status(401).json({ error: 'code' });
    }
    res.json({ ok: true });
  });

  // ---------- totals: no number, no ID, nothing about who ----------
  app.post('/usage', guard(async (req, res) => {
    if (!E.SUPABASE_SECRET_KEY) return res.status(503).json({ error: 'not set up' });
    if (counts.full(req.ip)) return res.status(429).json({ error: 'slow down' });
    counts.add(req.ip);
    const rows = [];
    for (const r of (Array.isArray((req.body || {}).rows) ? req.body.rows : []).slice(0, 200)) {
      if (!r) continue;
      const n = Math.min(50, Math.floor(Number(r.n)));
      const d = String(r.d || '').trim().slice(0, 80);
      if (!(n > 0)) continue;
      if (WEEKS.has(r.w) ? !isWeek(d) : d ? !DETAILS.has(r.w) : !COUNTS.has(r.w)) continue;
      // a "word" that looks like a phone number or an address is not ours to keep
      if (r.w === 'search_none' && /@|\d{4,}/.test(d)) continue;
      rows.push({ c: cityOf(r.c), w: r.w, d, n });
    }
    if (rows.length) await db('presence_count', { p_rows: rows });
    res.json({ ok: true });
  }));

  // ---------- shared vibe checks ----------
  // The phone checks that its owner is at the venue. Neither the place nor the
  // person is sent here: only which event, and how good it is.
  const votes = limiter(300, 10);             // a whole party may share one address
  const perEvent = limiter(60, 20);
  let vibes = { at: 0, data: {} };
  async function currentVibes() {
    if (Date.now() - vibes.at > 10000) {
      vibes.at = Date.now();                  // one question to the database at a time
      try { vibes.data = await db('presence_vibes'); }
      catch (e) { console.warn('[vibes]', e.message); }
    }
    return vibes.data;
  }
  app.get('/vibes', async (req, res) => {
    if (!E.SUPABASE_SECRET_KEY) return res.json({ vibes: {} });
    res.set('Cache-Control', 'no-store').json({ vibes: await currentVibes() });
  });
  app.post('/vibe', guard(async (req, res) => {
    if (!E.SUPABASE_SECRET_KEY) return res.status(503).json({ error: 'not set up' });
    const { event, value, city } = req.body || {};
    const id = String(event || '');
    const n = Math.round(Number(value));
    if (!/^[\w:.-]{1,200}$/.test(id) || !(n >= 0 && n <= 100) || value === null) return res.status(400).json({ error: 'vote' });
    if (votes.full(req.ip) || perEvent.full(req.ip + id)) return res.status(429).json({ error: 'slow down' });
    const ev = findEvent(id, cityOf(city));
    if (ev === null) return res.status(404).json({ error: 'no such event' });
    if (ev && ev.eventKind !== 'ongoing' && Math.abs(Date.parse(String(ev.date).slice(0, 10)) + 432e5 - Date.now()) > 48 * 36e5) {
      return res.status(409).json({ error: 'not on now' });
    }
    votes.add(req.ip); perEvent.add(req.ip + id);
    await db('presence_vote', { p_event: id, p_value: n });
    vibes.at = 0;
    res.json({ ok: true, vibes: await currentVibes() });
  }));

  // ---------- invitation links and saved seeks ----------
  require('./links')(app, { db, limiter, guard, findEvent, loadCity, fetch, cityNames });

  // ---------- dashboard ----------
  const page = f => fs.readFileSync(path.join(__dirname, f), 'utf8');
  app.get('/stats', (req, res) => {
    res.set({ 'Cache-Control': 'no-store', 'X-Robots-Tag': 'noindex', 'X-Frame-Options': 'DENY' });
    res.type('html').send(page('stats.html'));
  });
  app.post('/stats/data', guard(async (req, res) => {
    if (!E.STATS_PASSWORD || E.STATS_PASSWORD.length < 10 || !E.SUPABASE_SECRET_KEY) {
      return res.status(503).json({ error: 'not set up', missing: missing() });
    }
    if (wrongPasswords.full(req.ip)) return res.status(429).json({ error: 'too many tries' });
    const { password, days, city } = req.body || {};
    if (!same(password || '', E.STATS_PASSWORD)) {
      wrongPasswords.add(req.ip);
      return res.status(401).json({ error: 'password' });
    }
    res.set('Cache-Control', 'no-store').json(await db('presence_stats', {
      p_days: [7, 30, 90].includes(Number(days)) ? Number(days) : 30,
      p_city: cityOf(city),
    }));
  }));

  app.get(['/privacy', '/terms'], (req, res) => {
    const esc = s => String(s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
    res.type('html').send(page(req.path.slice(1).replace(/\W/g, '') === 'terms' ? 'terms.html' : 'privacy.html')
      .replace(/\{\{CONTACT\}\}/g, () => esc([E.OPERATOR_NAME, E.CONTACT_EMAIL].filter(Boolean).join(', ') || '(contact address follows)')));
  });

  // Names of missing settings only, never their values.
  let checked = { at: 0 };
  app.get('/health', async (req, res) => {
    if (Date.now() - checked.at > 60000) {
      checked = { at: Date.now(), database: 'no key' };
      if (E.SUPABASE_SECRET_KEY) {
        try { await db('presence_stats', { p_days: 7, p_city: '' }); checked.database = 'ok'; }
        catch (e) { checked.database = / 40[13] /.test(e.message) ? 'key refused' : / 404 /.test(e.message) ? 'insights.sql has not been run' : 'not reachable'; }
        try { await db('presence_vibes'); checked.votes = 'ok'; } catch { checked.votes = 'vibes.sql has not been run'; }
        try { await db('presence_link_look', { p_id: 'none' }); checked.links = 'ok'; } catch { checked.links = 'links.sql has not been run'; }
      }
    }
    res.json({ links: checked.links, votes: checked.votes, login: ready() && checked.database === 'ok' ? 'ready' : 'not ready', database: checked.database, missing: missing() });
  });
};
