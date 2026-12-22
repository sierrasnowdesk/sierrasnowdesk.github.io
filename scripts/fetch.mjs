// Runs on GitHub Actions every ~10 min. Pulls lift status, resort snow reports and Caltrans data
// server-side (no browser CORS limits) and writes timestamped JSON the dashboard reads.
import { writeFile, mkdir } from 'node:fs/promises';

const UA = { 'User-Agent': 'SierraSnowDesk/1.0 (github.com/sierrasnowdesk)', Accept: 'application/json,text/html' };
const now = new Date().toISOString();

async function get(url, type = 'json') {
  const ctl = new AbortController();
  const t = setTimeout(() => ctl.abort(), 25000);
  try {
    const r = await fetch(url, { headers: UA, signal: ctl.signal });
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    return type === 'json' ? await r.json() : await r.text();
  } finally { clearTimeout(t); }
}

const norm = s => {
  const k = String(s || '').replace(/[\s_-]+/g, '').toLowerCase();
  if (/^(open|opened|yes|y|sold ?out|soldout)$/.test(k)) return 'open';
  if (/anticipated|impact/.test(k)) return 'weather';
  if (/hold|standby|delay|weather|wind|safety/.test(k)) return 'hold';
  if (/expected|scheduled|anticipated|pending|prep/.test(k)) return 'scheduled';
  return 'closed';
};

// ---- MtnPowder (Alterra): Palisades 61, Alpine 62, Mammoth 60, June 59 ----
const MP = { palisades: 61, mammoth: 60, june: 59 };

function pick(o, keys) { for (const k of keys) if (o && o[k] != null && o[k] !== '') return o[k]; return null; }

// Walk the full feed looking for a snow-report-like object, whatever it is called.
function findSnow(feed) {
  let best = null;
  const seen = new Set();
  (function walk(o, depth) {
    if (!o || typeof o !== 'object' || depth > 6 || seen.has(o)) return;
    seen.add(o);
    const keys = Object.keys(o).join('|').toLowerCase();
    if (/base|24hour|last24|newsnow|snowfall|report/.test(keys) && /date|update|time/.test(keys) && !Array.isArray(o)) {
      const score = (keys.match(/base|24|48|report|season|depth|snow/g) || []).length;
      if (!best || score > best.score) best = { score, o };
    }
    for (const v of Object.values(o)) walk(v, depth + 1);
  })(feed, 0);
  if (!best) return null;
  const o = best.o, flat = {};
  for (const [k, v] of Object.entries(o)) if (v == null || typeof v !== 'object') flat[k] = v;
  return flat;
}

async function mtnpowder(id) {
  const out = { source: `mtnpowder.com/feed/${id}`, fetched: now };
  try {
    const lifts = await get(`https://mtnpowder.com/feed/${id}/lifts`);
    const arr = Array.isArray(lifts) ? lifts : (lifts.Lifts || lifts.lifts || []);
    out.lifts = arr.map(l => ({
      name: l.Name, area: l.MountainAreaName || '', type: l.LiftType || '',
      status: norm(l.Status || l.StatusEnglish), raw: l.Status || l.StatusEnglish || '',
      updated: l.UpdateDate || null, wait: l.WaitTimeString || (l.WaitTime ? `${l.WaitTime} min` : null),
      hours: (() => { const d = new Date().toLocaleDateString('en-US', { weekday: 'long', timeZone: 'America/Los_Angeles' }); const h = l.Hours && l.Hours[d]; return h && h.Open ? `${h.Open}–${h.Close}` : null; })()
    }));
  } catch (e) { out.liftsError = e.message; }
  out.snowTried = [];
  for (const path of [`/feed/${id}/snowreport`, `/feed/${id}/snow-report`, `/feed/${id}/snow`, `/feed/${id}/weather`, `/feed?resortId=${id}`, `/feed/v2.json?resortId[]=${id}`]) {
    try {
      const feed = await get(`https://mtnpowder.com${path}`);
      const snow = findSnow(feed);
      out.snowTried.push(path + ' ok ' + (snow ? Object.keys(snow).length : 0));
      if (snow) { out.snow = snow; out.snowSource = path; break; }
    } catch (e) { out.snowTried.push(path + ' ' + e.message); }
  }
  return out;
}

const clean = v => (v == null || v === '--' || v === '') ? null : v;
function htmlText(h) {
  return String(h || '').replace(/<br\s*\/?>/gi, '\n').replace(/<\/(div|p|li)>/gi, '\n').replace(/<li[^>]*>/gi, '• ')
    .replace(/<[^>]+>/g, '').replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&#39;|&rsquo;/g, '’').replace(/&quot;/g, '"')
    .split('\n').map(x => x.trim()).filter(Boolean).filter(x => !/download the|ikon pass app/i.test(x)).join('\n\n');
}
function report(sn) {
  if (!sn) return null;
  return {
    updated: clean(sn.LastUpdate), text: htmlText(sn.Report).slice(0, 2500) || null,
    conditions: clean(sn.BaseConditions), base: clean(sn.SnowBaseRangeIn), season: clean(sn.SeasonTotalIn), storm: clean(sn.StormTotalIn),
    lifts: [sn.TotalOpenLifts, sn.TotalLifts], trails: [sn.TotalOpenTrails, sn.TotalTrails], acres: [clean(sn.OpenTerrainAcres), clean(sn.TotalTerrainAcres)],
    groomed: sn.GroomedTrails ?? null, alert: clean(sn.Alert)
  };
}

// ---- Sierra-at-Tahoe (scrape) ----
async function sierra() {
  const out = { source: 'sierraattahoe.com/lifts-trails-grooming', fetched: now };
  try {
    const html = await get('https://www.sierraattahoe.com/lifts-trails-grooming/', 'text');
    const chunks = html.split(/<li class="wp-block-post/).filter(c => /type-sierra_lift/.test(c.slice(0, 400)));
    const body = chunks.join('\n');
    const re = /class="lift-title[^"]*"[^>]*>([^<]+)<\/h4>[\s\S]*?class="sierra-status-badge[^"]*"[^>]*>([^<]+)</g;
    const seen = new Set(); out.lifts = [];
    let m;
    while ((m = re.exec(body))) {
      const name = m[1].replace(/&#8217;|&#8216;|&rsquo;|&lsquo;/g, '’').replace(/&amp;/g, '&').trim();
      if (seen.has(name)) continue; seen.add(name);
      out.lifts.push({ name, status: norm(m[2]), raw: m[2].trim(), updated: null });
    }
    if (!out.lifts.length) out.liftsError = 'page layout changed';
  } catch (e) { out.liftsError = e.message; }
  return out;
}

// ---- Vail Resorts (Heavenly, Northstar, Kirkwood): lift JSON embedded in the status page ----
function extractObject(src, marker) {
  let i = src.indexOf(marker); if (i < 0) return null;
  i = src.indexOf('{', i); let depth = 0, inStr = false, esc = false;
  for (let j = i; j < src.length; j++) {
    const c = src[j];
    if (inStr) { if (esc) esc = false; else if (c === '\\') esc = true; else if (c === '"') inStr = false; continue; }
    if (c === '"') inStr = true; else if (c === '{') depth++; else if (c === '}') { depth--; if (depth === 0) return JSON.parse(src.slice(i, j + 1)); }
  }
  return null;
}
async function vail(host) {
  const url = `https://www.${host}/the-mountain/mountain-conditions/terrain-and-lift-status.aspx`;
  const out = { source: host, fetched: now };
  try {
    const html = await get(url, 'text');
    const feed = extractObject(html, 'TerrainStatusFeed =');
    if (!feed) throw new Error(/waitingroom|queue-it/i.test(html) ? 'resort site queue page' : 'lift data not found');
    const S = ['closed', 'open', 'hold', 'scheduled'];
    out.lifts = (feed.Lifts || []).map(l => ({
      name: String(l.Name || '').trim(), area: l.Mountain || '', type: l.Type || '',
      status: S[l.Status] || 'closed', raw: (S[l.Status] || 'closed').replace(/^./, c => c.toUpperCase()),
      updated: null, wait: l.WaitTimeInMinutes ? `${l.WaitTimeInMinutes} min wait` : null,
      hours: l.OpenTime && l.CloseTime ? `${l.OpenTime}–${l.CloseTime}` : null
    }));
    const groomed = (feed.GroomingAreas || []).reduce((a, g) => a + (g.Trails || []).filter(t => t.IsGroomed && t.IsOpen).length, 0);
    const trails = (feed.GroomingAreas || []).flatMap(g => g.Trails || []);
    out.report = { updated: null, text: null, conditions: null, base: null, season: null, storm: null,
      lifts: [out.lifts.filter(l => l.status === 'open').length, out.lifts.length],
      trails: [trails.filter(t => t.IsOpen).length, trails.length], groomed, alert: null,
      greens: [trails.filter(t => t.Difficulty === 1 && t.IsOpen).length, trails.filter(t => t.Difficulty === 1).length],
      blues: [trails.filter(t => t.Difficulty === 2 && t.IsOpen).length, trails.filter(t => t.Difficulty === 2).length] };
  } catch (e) { out.liftsError = e.message; }
  return out;
}

// ---- Sugar Bowl (scrape) ----
async function sugarbowl() {
  const out = { source: 'sugarbowl.com/conditions', fetched: now };
  try {
    const html = await get('https://www.sugarbowl.com/conditions', 'text');
    const re = /class="lift_status_top"[\s\S]*?class="fw_semi_bold">([^<]+)<\/div>[\s\S]*?_hours">([^<]*)<\/span>[\s\S]*?_status_text">([^<]*)</g;
    out.lifts = []; const seen = new Set(); let m;
    while ((m = re.exec(html))) {
      const name = m[1].replace(/&amp;/g, '&').trim(); if (seen.has(name)) continue; seen.add(name);
      out.lifts.push({ name, status: norm(m[3]), raw: m[3].trim(), hours: m[2].trim() || null, updated: null });
    }
    if (!out.lifts.length) out.liftsError = 'page layout changed';
  } catch (e) { out.liftsError = e.message; }
  return out;
}

// ---- Caltrans (chain controls), D3 + D9 + D10 ----
async function caltrans() {
  const out = { fetched: now, cc: [], errors: [] };
  for (const d of ['D03', 'D09', 'D10']) {
    try {
      const j = await get(`https://cwwp2.dot.ca.gov/data/d${+d.slice(1)}/cc/ccStatus${d}.json`);
      for (const o of j.data || []) if (o.cc) out.cc.push(o.cc);
    } catch (e) { out.errors.push(`${d}: ${e.message}`); }
  }
  return out;
}

const [pal, mam, jun, sie, ct, hev, nst, kwd, sgb] = await Promise.all([
  mtnpowder(MP.palisades), mtnpowder(MP.mammoth), mtnpowder(MP.june), sierra(), caltrans(),
  vail('skiheavenly.com'), vail('northstarcalifornia.com'), vail('kirkwood.com'), sugarbowl()
]);
// The Palisades feed carries both sides of the mountain; Alpine Meadows is these areas.
const ALPINE = /scott|lakeview|sherwood|summit peak|alpine/i;
const alp = { ...pal, lifts: (pal.lifts || []).filter(l => ALPINE.test(l.area)) };
pal.lifts = (pal.lifts || []).filter(l => !ALPINE.test(l.area));
for (const m of [pal, mam, jun]) { m.report = report(m.snow); delete m.snow; }
delete alp.snow; alp.report = null; alp.sharedReport = 'palisades';

await mkdir('data', { recursive: true });
await writeFile('data/mountains.json', JSON.stringify({ updated: now, palisades: pal, alpine: alp, mammoth: mam, june: jun, sierra: sie, heavenly: hev, northstar: nst, kirkwood: kwd, sugarbowl: sgb }, null, 1));
await writeFile('data/caltrans.json', JSON.stringify(ct));
console.log('lifts:', [pal, alp, mam, jun, sie, hev, nst, kwd, sgb].map(x => (x.lifts || []).length + (x.liftsError ? ' (' + x.liftsError + ')' : '')).join(' | '));
console.log('snow:', [pal, alp, mam, jun].map(x => x.snow ? Object.keys(x.snow).length + ' fields' : (x.snowError || 'none')).join(' | '));
console.log('snowTried:', (pal.snowTried || []).join(' ; '));
console.log('sierra lifts:', (sie.lifts || []).map(l => l.name).join(', '));
console.log('caltrans:', ct.cc.length, ct.errors.join('; '));
