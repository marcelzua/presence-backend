// places.js - every venue's position, looked up once and then known by name.
//
// The same file sits in presence-scraper and in the backend; both share the
// "places" table in Supabase.
//
//   node places.js --import harvest-candidates.json   add everything OSM listed
//   node places.js --set "A38" Budapest 47.476659 19.062750   correct by hand
//   node places.js --find "Berghain" Berlin           look one up
//   node places.js --unsure                           list the doubtful ones
//
// Positions come from OpenStreetMap, which allows keeping them (credit
// "(c) OpenStreetMap contributors" on the map). Hand-set ones are never overwritten.

const fs = require('fs');
const path = require('path');

const CENTRES = {
  amsterdam: [52.3676, 4.9041], athens: [37.9838, 23.7275], barcelona: [41.3851, 2.1734],
  berlin: [52.52, 13.405], brno: [49.1951, 16.6068], brussels: [50.8476, 4.3572],
  budapest: [47.4979, 19.0402], copenhagen: [55.6761, 12.5683], florence: [43.7696, 11.2558],
  helsinki: [60.1699, 24.9384], london: [51.5074, -0.1278], lyon: [45.764, 4.8357],
  madrid: [40.4168, -3.7038], marseille: [43.2965, 5.3698], milano: [45.4642, 9.19],
  moscow: [55.7558, 37.6173], naples: [40.8518, 14.2681], oslo: [59.9139, 10.7522],
  paris: [48.8566, 2.3522], prague: [50.0755, 14.4378], rome: [41.9028, 12.4964],
  stockholm: [59.3293, 18.0686], turin: [45.0703, 7.6869], valencia: [39.4699, -0.3763],
  vienna: [48.2082, 16.3738], warsaw: [52.2297, 21.0122], zagreb: [45.815, 15.9819],
};
const RADIUS_KM = 35;
// OpenStreetMap's free lookup allows one request a second for a one-off job,
// and four a minute for anything that runs on a schedule.
const SCHEDULED = !!(process.env.GITHUB_ACTIONS || process.env.RENDER);
const PACE = SCHEDULED ? 15000 : 1100;
const sleep = ms => new Promise(r => setTimeout(r, ms));

function km(a, b) {
  const rad = x => x * Math.PI / 180;
  const h = Math.sin(rad(b[0] - a[0]) / 2) ** 2 +
    Math.cos(rad(a[0])) * Math.cos(rad(b[0])) * Math.sin(rad(b[1] - a[1]) / 2) ** 2;
  return 12742 * Math.asin(Math.sqrt(h));
}

const norm = s => String(s || '').toLowerCase()
  .replace(/\u00df/g, 'ss').replace(/\u0142/g, 'l').replace(/\u00f8/g, 'o')
  .normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[^\p{L}\p{N}]+/gu, '');
const cityOf = c => (norm(c) === 'milan' ? 'milano' : norm(c));
const keyOf = (name, city) => cityOf(city) + '|' + norm(name);

// Names that are not places. Remembering one would pin every later event to it.
const VAGUE = /^(tba|tbc|tbd|secret|various|multiple|online|unknown|private|location|venue|more info)|\b(tba|secret location|various venues|multiple venues)\b/i;

function env(name) {
  if (process.env[name]) return process.env[name];
  try {
    const m = fs.readFileSync(path.join(__dirname, '.env'), 'utf8').match(new RegExp('^\\s*' + name + '\\s*=\\s*(.+?)\\s*$', 'm'));
    return m ? m[1] : '';
  } catch { return ''; }
}

const known = new Map();       // key -> row
const loadedAt = new Map();    // city -> time
const missed = new Map();      // key -> time of a lookup that found nothing
let lastLookup = 0;

const conf = () => ({
  url: env('SUPABASE_URL'),
  read: env('SUPABASE_SECRET_KEY') || env('SUPABASE_KEY'),
  write: env('SUPABASE_SECRET_KEY'),
});
const configure = o => { for (const [k, v] of Object.entries(o)) if (v && !process.env[k]) process.env[k] = v; };
const auth = k => ({ apikey: k, Authorization: `Bearer ${k}`, 'Content-Type': 'application/json' });

// Read a city's places, at most once an hour.
async function load(city, maxAgeMs = 3600e3) {
  const c = cityOf(city);
  if (loadedAt.has(c) && Date.now() - loadedAt.get(c) < maxAgeMs) return;
  const { url, read } = conf();
  for (let offset = 0; ; offset += 1000) {
    const res = await globalThis.fetch(`${url}/rest/v1/places?city=eq.${c}&select=*&order=key&limit=1000&offset=${offset}`, { headers: auth(read) });
    if (!res.ok) throw new Error(`places table: HTTP ${res.status}` + (res.status === 404 ? ' - run places.sql in Supabase first' : ''));
    const rows = await res.json();
    for (const r of rows) known.set(r.key, r);
    if (rows.length < 1000) break;
  }
  loadedAt.set(c, Date.now());
}

// "Berghain | Panorama Bar" also answers to "Berghain".
function get(name, city) {
  if (!name || VAGUE.test(name)) return null;
  const whole = known.get(keyOf(name, city));
  if (whole) return whole;
  const first = String(name).split(/\s*[|/(\u2013]\s*|\s+-\s+/)[0];
  return norm(first).length >= 4 ? known.get(keyOf(first, city)) || null : null;
}

async function save(rows, overwrite = false) {
  const { url, write } = conf();
  const list = [...new Map(rows.map(r => [r.key, r])).values()];
  for (const r of list) if (overwrite || !known.has(r.key)) known.set(r.key, r);
  if (!write) return 0;                         // read-only here: kept in memory
  for (let i = 0; i < list.length; i += 500) {
    const res = await globalThis.fetch(`${url}/rest/v1/places?on_conflict=key`, {
      method: 'POST',
      headers: { ...auth(write), Prefer: `resolution=${overwrite ? 'merge' : 'ignore'}-duplicates,return=minimal` },
      body: JSON.stringify(list.slice(i, i + 500)),
    });
    if (!res.ok) throw new Error(`places table: HTTP ${res.status} ${(await res.text()).slice(0, 120)}`);
  }
  return list.length;
}

const row = (name, city, lat, lng, more = {}) => ({
  key: keyOf(name, city), name: String(name).slice(0, 200), city: cityOf(city),
  address: '', source: 'osm', sure: true, ...more,
  lat: +Number(lat).toFixed(6), lng: +Number(lng).toFixed(6),
});

async function ask(q) {
  const wait = lastLookup + PACE - Date.now();
  lastLookup = Math.max(Date.now(), lastLookup + PACE);     // holds even in parallel
  if (wait > 0) await sleep(wait);
  const res = await globalThis.fetch('https://nominatim.openstreetmap.org/search?' +
    new URLSearchParams({ q, format: 'json', limit: '5' }), {
    headers: { 'User-Agent': 'presence-events/1.0 (https://presence.events)' }, signal: AbortSignal.timeout(20000),
  });
  if (!res.ok) throw new Error(`OpenStreetMap: HTTP ${res.status}`);
  return res.json();
}

// Known already, or looked up by name AND by address, compared, and saved.
// Returns { lat, lng, sure } or null.
async function find({ name, address = '', city }) {
  const have = get(name, city);
  if (have) return have;
  const centre = CENTRES[cityOf(city)];
  const vague = !name || VAGUE.test(name);
  const missKey = keyOf(name, city) + '|' + norm(address);
  if (missed.has(missKey) && Date.now() - missed.get(missKey) < 7 * 864e5) return null;
  const near = h => !centre || km(centre, [+h.lat, +h.lon]) <= RADIUS_KM;

  let byName = null, byAddress = null;
  if (!vague) {
    const n = norm(name);
    byName = (await ask(`${name}, ${city}`)).find(h => {
      const got = norm(h.name || String(h.display_name).split(',')[0]);
      return near(h) && !['highway', 'place', 'boundary', 'railway', 'natural', 'waterway'].includes(h.class || h.category) &&
        got.length >= 3 && (got.includes(n) || (got.length >= 5 && n.includes(got)));
    }) || null;
  }
  const street = String(address).replace(/;/g, ',').replace(/\s+/g, ' ').trim();
  // A bare street name exists in a dozen towns; it needs a number.
  if (/\d/.test(street) && /\p{L}{3}/u.test(street)) {
    const q = norm(street).includes(norm(city)) ? street : `${street}, ${city}`;
    byAddress = (await ask(q)).find(h => near(h) && !['place', 'boundary'].includes(h.class || h.category)) ||
      null;
  }

  const at = h => [+h.lat, +h.lon];
  let best = null, sure = false;
  if (byName && byAddress) {
    const close = km(at(byName), at(byAddress)) <= 0.4;
    best = close ? byName : byAddress;          // disagreement: the printed address wins
    sure = close;
  } else if (byName || byAddress) {
    best = byName || byAddress;
    sure = !!byName && !street;
  }
  if (!best) { missed.set(missKey, Date.now()); return null; }
  const r = row(name || street, city, best.lat, best.lon, { address: street, sure });
  if (!vague) await save([r]);
  return r;
}

module.exports = { load, get, find, save, row, configure, km, VAGUE, SCHEDULED };

if (require.main === module) (async () => {
  const [cmd, ...a] = process.argv.slice(2);
  if (cmd === '--import') {
    const list = JSON.parse(fs.readFileSync(path.join(__dirname, a[0]), 'utf8')).venues.filter(v => v.lat && v.lng);
    const by = new Map();
    for (const v of list) {
      const r = row(v.name, v.city, v.lat, v.lng, { address: v.address || '' });
      if (norm(v.name).length < 3) continue;
      if (!by.has(r.key)) by.set(r.key, []);
      by.get(r.key).push(r);
    }
    // One name at two spots (cinema chains, "Galerie"): cannot tell them apart.
    const good = [...by.values()].filter(g => g.every(r => km([r.lat, r.lng], [g[0].lat, g[0].lng]) < 0.3)).map(g => g[0]);
    await save(good);
    console.log(`${list.length} read, ${good.length} places offered to the table, ${by.size - good.length} names skipped as ambiguous`);
    if (!conf().write) console.log('NOT saved: SUPABASE_SECRET_KEY is missing');
  } else if (cmd === '--set') {
    const [name, city, lat, lng] = a;
    if (!(Math.abs(lat) <= 90 && Math.abs(lng) <= 180)) throw new Error('usage: --set "Name" City lat lng');
    if (!conf().write) throw new Error('SUPABASE_SECRET_KEY is missing');
    await save([row(name, city, lat, lng, { source: 'hand' })], true);
    console.log(`${name} (${city}) set by hand`);
  } else if (cmd === '--find') {
    await load(a[1]);
    console.log(await find({ name: a[0], city: a[1], address: a[2] || '' }) || 'not found');
  } else if (cmd === '--unsure') {
    const { url, read } = conf();
    const res = await globalThis.fetch(`${url}/rest/v1/places?sure=is.false&source=neq.hand&select=*&order=city`, { headers: auth(read) });
    for (const r of await res.json()) console.log(`${r.city}  ${r.name}  ${r.lat},${r.lng}  ${r.address}`);
  } else console.log('see the top of places.js for commands');
})().catch(e => { console.error(e.message); process.exitCode = 1; });
