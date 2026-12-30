// presence. backend — RA scraper + Supabase manual events
// Run: node server.js

const express = require('express');
const fs = require('fs');
const path = require('path');
const fetch = require('node-fetch');

const places = require('./places');

const app = express();
app.use(express.json({ limit: '300kb' }));
app.use((req, res, next) => {
  res.header('Access-Control-Allow-Origin', '*');
  res.header('Access-Control-Allow-Headers', 'Content-Type');
  next();
});

const PORT = process.env.PORT || 3000;
const CACHE_FILE = path.join(__dirname, 'data', 'events-cache.json');
const REFRESH_MS = 20 * 60 * 1000;

// --- Supabase config ---
const SUPABASE_URL = process.env.SUPABASE_URL || 'https://nidysnffspddrptfqaez.supabase.co';
const SUPABASE_KEY = process.env.SUPABASE_KEY || 'sb_publishable_-GPaui7_Cf4f_F9QAuH1MQ_WcZUTk93';

// RA area IDs — discovered and validated against returned venue addresses.
// Brno, Florence, Milano, Valencia unresolved: outside the scanned ID range.
const CITY_IDS = {
  amsterdam: 29,
  athens: 37,
  barcelona: 20,
  berlin: 34,
  brussels: 62,
  budapest: 78,
  copenhagen: 99,
  helsinki: 87,
  london: 13,
  lyon: 63,
  madrid: 41,
  marseille: 156,
  moscow: 88,
  naples: 85,
  oslo: 57,
  paris: 44,
  prague: 97,
  rome: 25,
  stockholm: 58,
  turin: 171,
  vienna: 450,
  warsaw: 69,
  zagreb: 94,
  brno: 676,
  florence: 348,
  milano: 347,
  valencia: 607,
};

const venuesSeed = JSON.parse(
  fs.readFileSync(path.join(__dirname, 'venues-seed.json'), 'utf8')
).venues;

fs.mkdirSync(path.join(__dirname, 'data'), { recursive: true });

function loadCache() {
  try { return JSON.parse(fs.readFileSync(CACHE_FILE, 'utf8')); }
  catch { return {}; }
}
function saveCache(c) {
  try { fs.writeFileSync(CACHE_FILE, JSON.stringify(c, null, 2)); }
  catch (e) { console.warn('[cache] write failed (read-only fs?):', e.message); }
}

// places.js needs the same project. With SUPABASE_SECRET_KEY set on Render it
// also saves new venues; without it, it can only read them.
places.configure({ SUPABASE_URL, SUPABASE_KEY });

// Login code, anonymous totals and the dashboard at /stats
// findEvent: the event, null if that city has no such event, undefined if we can't tell yet
let known = { at: 0, cities: {} };
function findEvent(id, city, fresh = false) {
  if (fresh || Date.now() - known.at > 60000) {
    const c = loadCache();
    known = { at: Date.now(), cities: Object.fromEntries(Object.entries(c).map(([k, v]) => [k, new Map((v.events || []).map(e => [e.id, e]))])) };
  }
  const list = known.cities[String(city).toLowerCase()];
  return list && list.size ? list.get(id) || null : undefined;
}
require('./insights')(app, {
  SUPABASE_URL, findEvent, loadCity: city => refreshCity(city),
  cityNames: Object.fromEntries(Object.keys(CITY_IDS).map(c => [c, c[0].toUpperCase() + c.slice(1)])),
});

const lastGood = {};

// ---------- SUPABASE: manually added events ----------
async function fetchSupabaseEvents(city) {
  try {
    // Supabase hands out at most 1000 rows per request, so ask in pages.
    const url = `${SUPABASE_URL}/rest/v1/events?city=ilike.${encodeURIComponent(city)}&select=*&order=id&limit=1000`;
    const rows = [];
    for (let offset = 0; ; offset += 1000) {
      const res = await fetch(`${url}&offset=${offset}`, {
        headers: {
          'apikey': SUPABASE_KEY,
          'Authorization': `Bearer ${SUPABASE_KEY}`,
        },
      });
      if (!res.ok) throw new Error(`responded ${res.status}`);
      const page = await res.json();
      rows.push(...page);
      if (page.length < 1000) break;
    }
    const events = rows.map(r => {
      let dayOffset = 0;
      if (r.date) {
        const evDay = new Date(r.date); evDay.setHours(0,0,0,0);
        const today = new Date(); today.setHours(0,0,0,0);
        dayOffset = Math.round((evDay.getTime() - today.getTime()) / 86400000);
      }
      // An exhibition that opened weeks ago is on today, not weeks in the past.
      const ongoing = r.event_kind === 'ongoing';
      if (ongoing && dayOffset < 0) dayOffset = 0;
      return {
        id: r.id,
        name: r.name,
        venue: r.venue || 'TBA',
        address: r.address || city,
        lat: r.lat || 0,
        lng: r.lng || 0,
        date: r.date || new Date().toISOString(),
        timeStart: r.time_start || '20:00',
        genres: r.genres || ['community'],
        tags: r.tags || [],
        source: r.source || 'native',
        sourceLabel: r.source_label || 'presence',
        sourceUrl: r.source_url || '',
        description: r.description || '',
        going: r.going || 0,
        maybe: 0, avoid: 0,
        localScore: r.local_score || 80,
        realScore: r.real_score || 90,
        vibeChecks: [],
        visibility: 'public',
        dayOffset,
        eventKind: ongoing ? 'ongoing' : 'point',
        dateEnd: r.date_end || null,
        openingHours: r.opening_hours || null,
        openFrom: r.open_from || null,
        openTo: r.open_to || null,
        closedDays: r.closed_days || [],
      };
    }).filter(e => !(e.dateEnd && new Date(e.dateEnd) < new Date()));
    lastGood['supabase:' + city.toLowerCase()] = events;
    return events;
  } catch (e) {
    // A hiccup should not empty the city: keep serving what we had.
    console.warn(`[supabase] ${city} fetch failed:`, e.message);
    return lastGood['supabase:' + city.toLowerCase()] || [];
  }
}

// ---------- RESIDENT ADVISOR ----------
// RA gives 100 events a page. Big cities have several pages in two weeks.
const RA_MAX_PAGES = 6;

async function fetchRAPage(city, cityId, page) {
  // from yesterday: at 1 am last night's parties are still on
  const today = new Date(Date.now() - 86400000).toISOString().split('T')[0];
  const twoWeeks = new Date(Date.now() + 14 * 86400000).toISOString().split('T')[0];

    const res = await fetch('https://ra.co/graphql', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
        'Referer': 'https://ra.co/events',
        'Origin': 'https://ra.co',
      },
      body: JSON.stringify({
        operationName: 'GET_EVENT_LISTINGS',
        query: `query GET_EVENT_LISTINGS($filters: FilterInputDtoInput, $filterOptions: FilterOptionsInputDtoInput, $pageSize: Int, $page: Int, $sort: SortInputDtoInput) {
          eventListings(filters: $filters, filterOptions: $filterOptions, pageSize: $pageSize, page: $page, sort: $sort) {
            data { id event { id title date startTime endTime contentUrl
              venue { id name address } genres { id name } images { filename } } }
            totalResults
          }
        }`,
        variables: {
          filters: {
            areas: { eq: cityId },
            listingDate: { gte: today, lte: twoWeeks },
          },
          filterOptions: { genre: true, eventType: true },
          pageSize: 100,
          page,
          sort: { listingDate: { order: 'ASCENDING' } },
        },
      }),
    });
    if (!res.ok) throw new Error(`responded ${res.status}`);
    const data = await res.json();
    if (data.errors) throw new Error(JSON.stringify(data.errors).slice(0, 200));

    return {
      listings: data?.data?.eventListings?.data || [],
      total: data?.data?.eventListings?.totalResults || 0,
    };
}

async function fetchRAByAreaId(city, cityId) {
  if (!cityId) return [];
  try {
    const listings = [];
    let total = 0;
    for (let page = 1; page <= RA_MAX_PAGES; page++) {
      let got;
      try { got = await fetchRAPage(city, cityId, page); }
      catch (e) {
        if (page === 1) throw e;
        console.warn(`[RA] ${city} page ${page}:`, e.message);
        break;
      }
      listings.push(...got.listings);
      total = got.total;
      if (!got.listings.length || listings.length >= total) break;
      await sleep(500);
    }
    console.log(`[RA] ${city}: ${listings.length} returned, totalResults=${total}`);
    const seen = new Set();
    const unique = listings.filter(item => {
      const id = item?.event?.id;
      if (!id || seen.has(id)) return false;
      seen.add(id); return true;
    });

    return unique.map(item => {
      const ev = item.event;
      let timeStart = '22:00';
      if (ev.startTime) {
        const m = String(ev.startTime).match(/T(\d{2}:\d{2})/);
        if (m) timeStart = m[1];
        else if (/^\d{2}:\d{2}/.test(ev.startTime)) timeStart = ev.startTime.slice(0,5);
      }
      let dayOffset = 0;
      if (ev.date) {
        const evDay = new Date(ev.date); evDay.setHours(0,0,0,0);
        const today2 = new Date(); today2.setHours(0,0,0,0);
        dayOffset = Math.round((evDay.getTime() - today2.getTime()) / 86400000);
      }
      return {
        id: `ra-${ev.id}`,
        name: ev.title || 'Untitled',
        venue: ev.venue?.name || 'TBA',
        address: ev.venue?.address || city,
        lat: 0, lng: 0,
        date: ev.date || new Date().toISOString(),
        timeStart,
        genres: mapRaGenres(ev.genres),
        tags: (ev.genres || []).map(g => (g.name || '').toLowerCase()).slice(0, 4),
        source: 'ra', sourceLabel: 'RA',
        sourceUrl: `https://ra.co${ev.contentUrl || ''}`,
        description: '',
        going: 0, maybe: 0, avoid: 0,
        localScore: 85, realScore: 95,
        vibeChecks: [],
        visibility: 'public',
        dayOffset,
      };
    });
  } catch (e) {
    console.warn(`[RA] ${city} fetch failed:`, e.message);
    return null;
  }
}

async function fetchRA(city) {
  const id = CITY_IDS[city.toLowerCase()];
  if (!id) {
    console.warn('[RA] ' + city + ': no area id configured');
    return [];
  }

  // RA listings change slowly. Asking every six hours instead of every twenty
  // minutes covers the extra pages with far fewer requests overall.
  const key = city.toLowerCase();
  const kept = raKept[key];
  if (kept && Date.now() - kept.at < RA_REFRESH_MS) return freshen(kept.events);
  const events = await fetchRAByAreaId(city, id);
  if (events) { raKept[key] = { at: Date.now(), events }; return freshen(events); }
  return kept ? freshen(kept.events) : [];
}

const RA_REFRESH_MS = 6 * 60 * 60 * 1000;
const raKept = {};

// "Today" moves on while the list is kept, so recount the days each time.
function freshen(events) {
  const today = new Date(); today.setHours(0, 0, 0, 0);
  return events.map(e => {
    const d = new Date(e.date); d.setHours(0, 0, 0, 0);
    return { ...e, dayOffset: Math.round((d - today) / 86400000) };
  }).filter(e => !(e.dayOffset < -1));
}

// ---------- SAME EVENT FROM TWO SOURCES ----------
const words = s => new Set(String(s || '').toLowerCase()
  .normalize('NFD').replace(/[\u0300-\u036f]/g, '')
  .split(/[^a-z0-9]+/).filter(w => w.length > 2 && !['the', 'and', 'with', 'berlin', 'budapest', 'club', 'presents', 'live', 'night'].includes(w)));
function alike(a, b) {
  const A = words(a), B = words(b);
  if (!A.size || !B.size) return 0;
  let n = 0;
  for (const w of A) if (B.has(w)) n++;
  return n / Math.max(Math.min(A.size, B.size), 1);
}
// Same day, same venue, similar name: the Supabase copy wins, it has a description.
function dropRepeats(ra, supabase) {
  return ra.filter(e => !supabase.some(s =>
    s.eventKind !== 'ongoing' &&
    String(s.date).slice(0, 10) === String(e.date).slice(0, 10) &&
    alike(s.venue, e.venue) >= 0.6 && alike(s.name, e.name) >= 0.6));
}

// RA's genre taxonomy -> presence categories.
// RA is dance-music-first, so most land in electronic/club, but the
// quieter end (ambient, jazz, experimental) gets its own colour.
function mapRaGenres(raGenres) {
  if (!raGenres || !raGenres.length) return ['electronic', 'club'];
  const names = raGenres.map(g => (g.name || '').toLowerCase());
  const out = new Set();

  const has = (...keys) => keys.some(k => names.some(n => n.includes(k)));

  if (has('ambient', 'drone', 'downtempo', 'balearic')) out.add('ambient');
  if (has('jazz', 'soul', 'funk', 'afro', 'latin', 'reggae', 'dub')) out.add('jazz');
  if (has('experimental', 'noise', 'industrial', 'avant')) out.add('experimental');
  if (has('live', 'band', 'acoustic')) out.add('jazz');

  if (has('techno', 'house', 'disco', 'electro', 'trance', 'garage',
          'dnb', 'drum', 'bass', 'breakbeat', 'hardcore', 'minimal',
          'dubstep', 'grime', 'jungle', 'psy', 'edm', 'bassline')) {
    out.add('electronic'); out.add('club');
  }

  if (!out.size) { out.add('electronic'); out.add('club'); }
  return Array.from(out);
}
// ---------- HAND-CORRECTED COORDINATES ----------
// Some venues geocode badly - a boat gets the bridge, a courtyard gets the
// street. These always win, over the seed file and over Nominatim.
let VENUE_OVERRIDES = [];
try {
  VENUE_OVERRIDES = JSON.parse(
    fs.readFileSync(path.join(__dirname, 'venue-overrides.json'), 'utf8')
  ).overrides || [];
  console.log('[overrides] loaded ' + VENUE_OVERRIDES.length + ' hand-corrected venue(s)');
} catch (e) {
  console.warn('[overrides] none loaded:', e.message);
}

function applyOverrides(events, city) {
  if (!VENUE_OVERRIDES.length) return events;
  let hits = 0;
  for (const ev of events) {
    const name = (ev.venue || '').toLowerCase();
    for (const o of VENUE_OVERRIDES) {
      if (o.city && o.city.toLowerCase() !== city.toLowerCase()) continue;
      if (!name.includes(String(o.match).toLowerCase())) continue;
      ev.lat = o.lat;
      ev.lng = o.lng;
      if (o.address) ev.address = o.address;
      hits++;
      break;
    }
  }
  if (hits) console.log('[overrides] ' + city + ': corrected ' + hits + ' event(s)');
  return events;
}
// ---------- CITY RADIUS ----------
// RA areas cover a region, not a city: the Budapest area returns events in
// Gyor and Szeged. Anything geocoded well outside the city gets dropped.
const CITY_CENTRES = {
  amsterdam:  [52.3676,  4.9041], athens:    [37.9838, 23.7275],
  barcelona:  [41.3851,  2.1734], berlin:    [52.5200, 13.4050],
  brno:       [49.1951, 16.6068], brussels:  [50.8476,  4.3572],
  budapest:   [47.4979, 19.0402], copenhagen:[55.6761, 12.5683],
  florence:   [43.7696, 11.2558], helsinki:  [60.1699, 24.9384],
  london:     [51.5074, -0.1278], lyon:      [45.7640,  4.8357],
  madrid:     [40.4168, -3.7038], marseille: [43.2965,  5.3698],
  milano:     [45.4642,  9.1900], moscow:    [55.7558, 37.6173],
  naples:     [40.8518, 14.2681], oslo:      [59.9139, 10.7522],
  paris:      [48.8566,  2.3522], prague:    [50.0755, 14.4378],
  rome:       [41.9028, 12.4964], stockholm: [59.3293, 18.0686],
  turin:      [45.0703,  7.6869], valencia:  [39.4699, -0.3763],
  vienna:     [48.2082, 16.3738], warsaw:    [52.2297, 21.0122],
  zagreb:     [45.8150, 15.9819],
};

// Generous enough for outer districts and airport-adjacent venues,
// tight enough to exclude a different city.
const CITY_RADIUS_KM = 35;

function kmBetween(lat1, lng1, lat2, lng2) {
  const R = 6371;
  const dLat = (lat2 - lat1) * Math.PI / 180;
  const dLng = (lng2 - lng1) * Math.PI / 180;
  const a = Math.sin(dLat/2) ** 2 +
            Math.cos(lat1 * Math.PI / 180) * Math.cos(lat2 * Math.PI / 180) *
            Math.sin(dLng/2) ** 2;
  return R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

// Events with no coordinates are kept - we cannot judge them, and they still
// belong in the list even if they never reach the map.
function dropOutOfTown(events, city) {
  const centre = CITY_CENTRES[city.toLowerCase()];
  if (!centre) return events;
  const kept = [];
  let dropped = 0;
  for (const ev of events) {
    if (!ev.lat || !ev.lng) { kept.push(ev); continue; }
    const d = kmBetween(centre[0], centre[1], ev.lat, ev.lng);
    if (d > CITY_RADIUS_KM) {
      dropped++;
      continue;
    }
    kept.push(ev);
  }
  if (dropped) console.log(`[radius] ${city}: dropped ${dropped} event(s) outside ${CITY_RADIUS_KM}km`);
  return kept;
}
// Match venue names to seed coordinates for map placement
// ---------- GEOCODING (Nominatim) ----------
const GEO_FILE = path.join(__dirname, 'data', 'geocache.json');

function loadGeo() {
  try { return JSON.parse(fs.readFileSync(GEO_FILE, 'utf8')); }
  catch { return {}; }
}
function saveGeo(g) {
  try { fs.writeFileSync(GEO_FILE, JSON.stringify(g, null, 2)); }
  catch (e) { console.warn('[geo] cache write failed:', e.message); }
}

const geoCache = loadGeo();

const sleep = ms => new Promise(r => setTimeout(r, ms));

// A bare street name with no city or postcode is ambiguous - the same street
// name exists in a dozen towns. Appending the city name makes the geocoder
// confidently return the wrong one, so those are left alone instead.
function looksAmbiguous(a) {
  const hasPostcode = /\b\d{4,6}\b/.test(a);
  const hasComma = a.includes(',');
  return !hasPostcode && !hasComma;
}

function cleanAddress(addr, city) {
  if (!addr) return null;
  let a = String(addr).replace(/;/g, ',').replace(/\s+/g, ' ').trim();
  if (a.length < 4) return null;
  if (a.toLowerCase().includes(city.toLowerCase())) return a;
  // only add the city when the address is specific enough to survive it
  if (looksAmbiguous(a)) return null;
  return a + ', ' + city;
}

function enrichWithCoords(events, city) {
  return events.map(ev => {
    if (ev.lat && ev.lng) return ev; // already has coords
    const match = venuesSeed.find(v =>
      v.city.toLowerCase() === city.toLowerCase() &&
      (v.name.toLowerCase().includes(ev.venue.toLowerCase()) ||
       ev.venue.toLowerCase().includes(v.name.toLowerCase()))
    );
    return match ? { ...ev, lat: match.lat, lng: match.lng } : ev;
  });
}

// handOnly: events from our own table already have a position, so there only a
// correction made by hand may move them.
function applyPlaces(events, city, handOnly = false) {
  for (const ev of events) {
    const p = places.get(ev.venue, city);
    if (!p || (handOnly && ev.lat && ev.lng && p.source !== 'hand')) continue;
    ev.lat = p.lat; ev.lng = p.lng;
  }
  return events;
}

async function refreshCity(city) {
  console.log(`[refresh] ${city}...`);
  const [raEvents, supaEvents] = await Promise.all([
    fetchRA(city),
    fetchSupabaseEvents(city),
  ]);
  // Manual Supabase events take priority — they're curated
  // Seed-file coords are instant. Anything already in the geocache is instant too.
  // Order of trust: places table, then a lookup of RA's own address, then the
  // old seed file for whatever is left. Hand corrections win over everything.
  try { await places.load(city, REFRESH_MS); }
  catch (e) { console.warn('[places]', e.message); }
  const seeded = applyPlaces(raEvents, city);
  applyGeoCache(seeded, city);
  enrichWithCoords(seeded, city).forEach((e, i) => { seeded[i] = e; });
  applyOverrides(seeded, city);
  applyPlaces(supaEvents, city, true);
  const inTown = dropOutOfTown(seeded, city);
  const merged = [...supaEvents, ...dropRepeats(inTown, supaEvents)];
  const cache = loadCache();
  cache[city.toLowerCase()] = { events: merged, updatedAt: Date.now() };
  saveCache(cache);
  console.log(`[refresh] ${city}: ${supaEvents.length} manual + ${raEvents.length} RA = ${merged.length}`);
  return merged;
}

// Fill in coords we already know, and queue anything still missing.
// Never blocks the response.
// Fill in coords we already know; queue only what's worth looking up now.
// Dedupes by address (venues repeat constantly) and ignores distant events.
const GEO_HORIZON_DAYS = 3;

function applyGeoCache(events, city) {
  const seen = new Set();
  const missing = [];
  for (const ev of events) {
    if (ev.lat && ev.lng) continue;
    const key = cleanAddress(ev.address, city);
    if (!key) continue;

    const hit = geoCache[key];
    if (hit) { ev.lat = hit.lat; ev.lng = hit.lng; continue; }
    if (hit === null) continue;              // known-bad, don't retry

    if ((ev.dayOffset ?? 0) > GEO_HORIZON_DAYS) continue;
    if (seen.has(key)) continue;             // same venue, already queued
    seen.add(key);
    missing.push({ ev, key, city });
  }
  if (missing.length) {
    console.log('[geo] queuing ' + missing.length + ' unique for ' + city);
    queueGeocode(missing);
  }
  return events;
}

// Move a city's pending lookups to the front — used when someone opens that city
function prioritiseCity(city) {
  const c = city.toLowerCase();
  geoQueue.sort((a, b) => {
    const av = a.city.toLowerCase() === c ? 0 : 1;
    const bv = b.city.toLowerCase() === c ? 0 : 1;
    return av - bv;
  });
}

// --- background geocode queue, 1 request/sec, never blocks a response ---
const geoQueue = [];
let geoRunning = false;

function queueGeocode(items) {
  for (const it of items) {
    if (!geoQueue.some(q => q.key === it.key)) geoQueue.push(it);
  }
  if (!geoRunning) runGeoQueue();
}

async function runGeoQueue() {
  geoRunning = true;
  while (geoQueue.length) {
    const item = geoQueue.shift();
    if (geoCache[item.key] !== undefined) continue;
    try {
      // Looks up name and address, compares them, and remembers the venue.
      console.log('[geo] lookup: ' + item.ev.venue + ', ' + item.key);
      const hit = await places.find({ name: item.ev.venue, address: item.key, city: item.city });
      const coords = hit ? { lat: hit.lat, lng: hit.lng } : null;
      geoCache[item.key] = coords;
      saveGeo(geoCache);
      if (coords) {
        // write straight into the cached payload so the next request has it
        const entry = loadCache()[item.city.toLowerCase()];
        if (entry) {
          let touched = false;
          for (const e of entry.events) {
            if (!e.lat && cleanAddress(e.address, item.city) === item.key) {
              e.lat = coords.lat; e.lng = coords.lng; touched = true;
            }
          }
          if (touched) {
            const c = loadCache();
            c[item.city.toLowerCase()] = entry;
            saveCache(c);
          }
        }
      }
    } catch (e) {
      console.warn('[geo] failed:', item.key, e.message);
    }
  }
  geoRunning = false;
  console.log('[geo] queue drained');
}

// --- warm every city on boot so the first user never waits ---
let nightlyRanToday = false;

async function warmAllCities() {
  const cities = Object.keys(CITY_IDS);
  console.log('[warm] preloading ' + cities.length + ' cities...');
  for (const c of cities) {
    try { await refreshCity(c); }
    catch (e) { console.warn('[warm] ' + c + ' failed:', e.message); }
  }
  console.log('[warm] done');
}
// ---------- ROUTES ----------
app.get('/events', async (req, res) => {
  const city = (req.query.city || 'budapest').toLowerCase();
  prioritiseCity(city);
  const cache = loadCache();
  const entry = cache[city];
  if (entry && Date.now() - entry.updatedAt < REFRESH_MS) {
    return res.json({ city, events: entry.events, cached: true, updatedAt: entry.updatedAt });
  }
  const events = await refreshCity(city);
  res.json({ city, events, cached: false, updatedAt: Date.now() });
});

app.get('/venues', (req, res) => {
  const city = req.query.city;
  const filtered = city
    ? venuesSeed.filter(v => v.city.toLowerCase() === city.toLowerCase())
    : venuesSeed;
  res.json({ venues: filtered });
});

app.get('/', (req, res) => {
  res.json({
    status: 'presence. backend running',
    endpoints: ['/events?city=budapest', '/venues?city=budapest'],
    supabase: SUPABASE_URL ? 'configured' : 'missing',
  });
});

app.listen(PORT, () => {
  console.log(`presence. backend running on port ${PORT}`);
  console.log(`Supabase: ${SUPABASE_URL}`);
  // Warm all cities immediately so the first request is served from cache
  warmAllCities();

  // Nightly sweep at 04:00 server time — refresh every city and let the
  // queue catch up on anything new while nobody is using the app.
  setInterval(() => {
    const h = new Date().getHours();
    if (h === 4 && !nightlyRanToday) {
      nightlyRanToday = true;
      console.log('[nightly] sweep starting');
      warmAllCities();
    }
    if (h !== 4) nightlyRanToday = false;
  }, 10 * 60 * 1000);
});

setInterval(() => {
  Object.keys(CITY_IDS).forEach(city => refreshCity(city));
}, REFRESH_MS);
