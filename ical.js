'use strict';
/* =============================================================================
   ical.js — REAL iCal (ICS / RFC-5545) sync for Apartments.  No dependencies.

   This is genuinely real, NOT mocked:
     • fetchICS()  downloads an Airbnb / Booking.com (or any) .ics URL server-side
       (Node has no CORS restriction, unlike a browser), follows redirects, and
       parses the VEVENTs into blocked date-ranges.
     • parseICS()  unfolds RFC-5545 lines and reads DTSTART / DTEND / SUMMARY / UID
       for every VEVENT.  All-day blocks (VALUE=DATE) use an EXCLUSIVE DTEND — the
       checkout day — which maps 1:1 onto our nightly booking model [checkIn, checkOut).
     • buildICS() exports THIS app's own confirmed bookings as an .ics feed so the
       host can paste our link back into Airbnb / Booking.com and close the dates
       THERE too — that is what makes double-booking prevention two-way.

   What is NOT here: the private Airbnb / Booking.com partner APIs. Those require
   partner agreements we don't have. iCal is the honest, supported first version and
   is exactly how Airbnb <-> Booking.com sync between themselves in the real world.
   ============================================================================= */
const https = require('https');
const http  = require('http');

// ---- date helpers (all dates are handled as plain 'YYYY-MM-DD' strings, no TZ math) ----
function pad(n){ return (n < 10 ? '0' : '') + n; }
// Add N days to a 'YYYY-MM-DD' string (UTC-noon anchor avoids DST edge shifts).
function addDays(ymd, n){
  const [y,m,d] = ymd.split('-').map(Number);
  const t = new Date(Date.UTC(y, m - 1, d, 12, 0, 0));
  t.setUTCDate(t.getUTCDate() + n);
  return t.getUTCFullYear() + '-' + pad(t.getUTCMonth() + 1) + '-' + pad(t.getUTCDate());
}
// Whole nights between two 'YYYY-MM-DD' strings (checkOut exclusive).
function nightsBetween(a, b){
  const da = new Date(a + 'T12:00:00Z'), db = new Date(b + 'T12:00:00Z');
  return Math.round((db - da) / 86400000);
}
// Two half-open night ranges [a1,a2) and [b1,b2) overlap iff a1 < b2 AND b1 < a2.
function rangesOverlap(a1, a2, b1, b2){ return a1 < b2 && b1 < a2; }

// ---- parse an iCal date value into a plain 'YYYY-MM-DD' ---------------------
// Handles VALUE=DATE  (YYYYMMDD)  and  DATE-TIME (YYYYMMDDTHHMMSS[Z]).
function parseICalDate(raw){
  if (!raw) return '';
  const v = String(raw).trim();
  const m = v.match(/^(\d{4})(\d{2})(\d{2})/);
  if (!m) return '';
  return m[1] + '-' + m[2] + '-' + m[3];
}

// ---- RFC-5545 line unfolding -----------------------------------------------
// A CRLF (or LF) immediately followed by a space or TAB continues the prior line.
function unfold(text){
  return String(text || '').replace(/\r\n/g, '\n').replace(/\r/g, '\n').replace(/\n[ \t]/g, '');
}

// ---- parse a full ICS document into blocked date-ranges --------------------
// Returns { calName, events:[{ start, end, summary, uid, kind }], error? }
// `end` is EXCLUSIVE (the checkout day). A booking occupies nights [start, end).
function parseICS(text){
  const raw = String(text || '');
  if (!/BEGIN:VCALENDAR/i.test(raw)){
    return { calName: '', events: [], error: 'This does not look like an iCal (.ics) feed. Check the link — it should point to a calendar export, not a web page.' };
  }
  const lines = unfold(raw).split('\n');
  let calName = '';
  const events = [];
  let cur = null;
  for (const line of lines){
    const l = line.trim();
    if (!l) continue;
    if (/^BEGIN:VEVENT/i.test(l)){ cur = { start:'', end:'', summary:'', uid:'', kind:'' }; continue; }
    if (/^END:VEVENT/i.test(l)){
      if (cur && cur.start){
        // normalise: ensure end is after start (single-day events block that one night)
        if (!cur.end || nightsBetween(cur.start, cur.end) < 1) cur.end = addDays(cur.start, 1);
        cur.kind = classify(cur.summary);
        events.push(cur);
      }
      cur = null; continue;
    }
    if (!cur){
      const cn = l.match(/^X-WR-CALNAME:(.+)$/i);
      if (cn) calName = cn[1].trim();
      continue;
    }
    // property line:  NAME[;params]:value
    const idx = l.indexOf(':');
    if (idx < 0) continue;
    const namePart = l.slice(0, idx);
    const value = l.slice(idx + 1);
    const name = namePart.split(';')[0].toUpperCase();
    if (name === 'DTSTART') cur.start = parseICalDate(value);
    else if (name === 'DTEND') cur.end = parseICalDate(value);
    else if (name === 'SUMMARY') cur.summary = value.replace(/\\,/g, ',').replace(/\\n/gi, ' ').replace(/\\;/g, ';').trim();
    else if (name === 'UID') cur.uid = value.trim();
  }
  return { calName, events };
}

// Best-effort label so the host sees WHY a date is blocked. Airbnb/Booking.com use
// summaries like "Reserved", "CLOSED - Not available", "Airbnb (Not available)".
function classify(summary){
  const s = String(summary || '').toLowerCase();
  if (/airbnb/.test(s)) return 'airbnb';
  if (/booking\.com|booking/.test(s)) return 'booking';
  if (/reserved|not available|closed|blocked|unavailable/.test(s)) return 'reserved';
  return 'blocked';
}

// ---- server-side fetch (no CORS; follows up to 5 redirects) ----------------
function fetchUrl(url, hops){
  hops = hops == null ? 5 : hops;
  return new Promise((resolve, reject) => {
    let u;
    try { u = new URL(url); } catch(e){ return reject(new Error('That is not a valid URL.')); }
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return reject(new Error('The link must start with http:// or https://'));
    // webcal:// is common for calendar feeds — callers should swap it to https first.
    const lib = u.protocol === 'http:' ? http : https;
    let settled = false;
    const ok = v => { if (!settled){ settled = true; resolve(v); } };
    const fail = e => { if (!settled){ settled = true; reject(e); } };
    const req = lib.request(u, { method:'GET', timeout: 12000,
      headers: { 'User-Agent':'Mozilla/5.0 (Apartments/1.0 iCal sync)', 'Accept':'text/calendar, text/plain, */*' } }, res => {
      if ([301,302,303,307,308].includes(res.statusCode) && res.headers.location && hops > 0){
        res.resume();
        let next; try { next = new URL(res.headers.location, u).toString(); } catch(e){ return fail(new Error('Bad redirect from the calendar server.')); }
        return fetchUrl(next, hops - 1).then(ok, fail);
      }
      if (res.statusCode >= 400) { res.resume(); return fail(new Error('The calendar server returned HTTP ' + res.statusCode + '. Double-check the link is still valid.')); }
      let b = ''; const max = 3_000_000; // 3 MB cap
      res.setEncoding('utf8');
      res.on('data', c => { b += c; if (b.length > max){ res.destroy(); ok({ status: res.statusCode, body: b, headers: res.headers }); } });
      res.on('end', () => ok({ status: res.statusCode, body: b, headers: res.headers }));
      res.on('error', () => ok({ status: res.statusCode, body: b, headers: res.headers }));
    });
    req.on('timeout', () => { req.destroy(); fail(new Error('The calendar server took too long to respond (timed out).')); });
    req.on('error', e => fail(new Error('Could not reach the calendar link. ' + (e.code === 'ENOTFOUND' ? 'The address was not found.' : e.message))));
    req.end();
  });
}

// Normalise a user-pasted calendar URL (Airbnb/Booking.com sometimes give webcal://).
function normalizeIcalUrl(url){
  let u = String(url || '').trim();
  if (!u) return '';
  if (/^webcal:\/\//i.test(u)) u = u.replace(/^webcal:\/\//i, 'https://');
  if (!/^https?:\/\//i.test(u)) u = 'https://' + u;
  return u;
}

// ---- the public sync entry point -------------------------------------------
// Resolves { ok, events, count, calName, error }. Never throws.
async function fetchICS(url){
  const clean = normalizeIcalUrl(url);
  if (!clean) return { ok:false, events:[], count:0, error:'No calendar link provided.' };
  try {
    const res = await fetchUrl(clean);
    const body = res.body || '';
    if (!body.trim()) return { ok:false, events:[], count:0, error:'The calendar link returned an empty response.' };
    const parsed = parseICS(body);
    if (parsed.error) return { ok:false, events:[], count:0, error: parsed.error };
    return { ok:true, events: parsed.events, count: parsed.events.length, calName: parsed.calName };
  } catch(e){
    return { ok:false, events:[], count:0, error: e.message || 'Sync failed.' };
  }
}

// ---- export OUR bookings as an .ics feed -----------------------------------
// The host pastes this URL into Airbnb & Booking.com so a direct booking closes
// the dates on those platforms too. VALUE=DATE, DTEND exclusive = checkout day.
function icsDate(ymd){ return String(ymd || '').replace(/-/g, ''); }
function foldLine(line){ // RFC-5545: fold at 75 octets. Simple & safe for our short lines.
  if (line.length <= 73) return line;
  const out = []; let s = line;
  while (s.length > 73){ out.push(s.slice(0, 73)); s = ' ' + s.slice(73); }
  out.push(s); return out.join('\r\n');
}
function buildICS(apt, bookings){
  const name = (apt && apt.name) || 'Apartment';
  const L = [
    'BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//TWL//Apartments//EN', 'CALSCALE:GREGORIAN', 'METHOD:PUBLISH',
    'X-WR-CALNAME:' + name + ' — Direct bookings',
  ];
  (bookings || []).forEach(b => {
    if (b.status === 'canceled') return;
    L.push('BEGIN:VEVENT');
    L.push('UID:' + (b.id || 'bk') + '@apartments.twl');
    L.push('DTSTART;VALUE=DATE:' + icsDate(b.checkIn));
    L.push('DTEND;VALUE=DATE:' + icsDate(b.checkOut)); // exclusive = checkout morning
    L.push(foldLine('SUMMARY:Reserved — ' + name + ' (direct)'));
    L.push('STATUS:CONFIRMED');
    L.push('END:VEVENT');
  });
  L.push('END:VCALENDAR');
  return L.map(foldLine).join('\r\n') + '\r\n';
}

module.exports = {
  addDays, nightsBetween, rangesOverlap, parseICalDate, unfold, parseICS,
  fetchICS, buildICS, normalizeIcalUrl, classify,
};
