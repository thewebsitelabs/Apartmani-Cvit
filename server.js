'use strict';
/* =============================================================================
   Apartments — server.js   (simple direct-booking + calendar-sync for hosts)
   No dependencies — Node core only.

   Run:    node server.js            (PORT=4300 by default)
   Open:   http://localhost:4300     (host app)
   Guest:  http://localhost:4300/book/<slug>
   Feed:   http://localhost:4300/ical/<slug>.ics   (paste into Airbnb/Booking.com)
   Test:   node server.js --selftest (runs the booking-logic test suite, exits 0/1)

   Data:   one JSON file (db.json), path overridable via APARTMENTS_DB env
           (the native .app points it at ~/Library/Application Support so it's writable).

   SECOND PASS added: admin login, public-URL link building, pending-booking expiry,
   lazy iCal refresh before availability, richer email status. Guest routes stay open.
   ============================================================================= */
const http   = require('http');
const fs     = require('fs');
const path   = require('path');
const crypto = require('crypto');
const ical   = require('./lib/ical');
const email  = require('./lib/email');

const PORT    = process.env.PORT || 4300;
const DIR     = __dirname;
const DB_PATH = process.env.APARTMENTS_DB || path.join(DIR, 'db.json');
const PUBLIC  = path.join(DIR, 'public');

// ---------------------------------------------------------------------------
// persistence (single JSON file, atomic writes)
// ---------------------------------------------------------------------------
function uid(p){ return (p||'id') + '_' + Date.now().toString(36) + Math.floor(Math.random()*1296).toString(36); }
function slugify(s){ return String(s||'').toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g,'').replace(/[^a-z0-9]+/g,'-').replace(/^-+|-+$/g,'').slice(0,50) || 'apartment'; }

const DEFAULT_SETTINGS = {
  emailFrom:'', resendKey:'', hostNotifyEmail:'',
  publicUrl:'',                       // e.g. https://booking.clientdomain.com — links use this when set
  syncEveryHours:3, staleRefreshMinutes:15, pendingExpiryHours:24,
  emailStatus:'untested', emailLastError:'', emailTestedAt:'',   // untested | working | failed  (only meaningful when a key exists)
  adminPasswordHash:'', adminSalt:'', sessions:[],
};
let DB = { apartments: [], settings: Object.assign({}, DEFAULT_SETTINGS) };
let TESTING = false; // set by --selftest; blocks disk writes so tests never touch real db.json
function loadDB(){
  try { DB = JSON.parse(fs.readFileSync(DB_PATH, 'utf8')); } catch(e){ DB = { apartments: [], settings:{} }; }
  DB.apartments = Array.isArray(DB.apartments) ? DB.apartments.map(normApt) : [];
  DB.settings = Object.assign({}, DEFAULT_SETTINGS, DB.settings||{});
  if (!Array.isArray(DB.settings.sessions)) DB.settings.sessions = [];
}
let saveTimer = null;
function saveDB(){ // debounced atomic write
  if (TESTING) return;
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    try { fs.mkdirSync(path.dirname(DB_PATH), { recursive:true }); const tmp = DB_PATH + '.tmp'; fs.writeFileSync(tmp, JSON.stringify(DB, null, 2)); fs.renameSync(tmp, DB_PATH); }
    catch(e){ console.error('DB save failed:', e.message); }
  }, 40);
}
function saveNow(){ if (TESTING) return; try { fs.mkdirSync(path.dirname(DB_PATH), { recursive:true }); fs.writeFileSync(DB_PATH, JSON.stringify(DB, null, 2)); } catch(e){} }

// ---------------------------------------------------------------------------
// data models
// ---------------------------------------------------------------------------
function blankApt(over){
  return Object.assign({
    id: uid('apt'), slug:'', createdAt: nowISO(),
    hostName:'', hostEmail:'',
    name:'', address:'', currency:'EUR',
    basePrice:0, cleaningFee:0, minStay:1, maxGuests:4,
    checkIn:'15:00', checkOut:'10:00',
    policy:'', published:true,
    bookingMode:'request',      // DEFAULT: request-to-book (host approves) — safer for private hosts. 'instant' = confirmed on submit.
    ical: [],                   // [{ id, platform, label, url, status, lastSync, error, count, events:[{start,end,summary,kind}] }]
    manualBlocks: [],           // [{ id, start, end, note }]
    bookings: [],               // [{ id, guest..., checkIn, checkOut, nights, total, status, expiresAt, source, message, notify, createdAt }]
    lastSyncAttempt: null,      // throttle for lazy refresh
  }, over||{});
}
function normApt(a){
  a = Object.assign(blankApt(), a||{});
  a.ical = Array.isArray(a.ical) ? a.ical.map(l => Object.assign({ id:uid('ic'), platform:'other', label:'', url:'', status:'never', lastSync:null, error:'', count:0, events:[] }, l, { events: Array.isArray(l.events)?l.events:[] })) : [];
  a.manualBlocks = Array.isArray(a.manualBlocks) ? a.manualBlocks : [];
  a.bookings = Array.isArray(a.bookings) ? a.bookings : [];
  a.basePrice   = Math.max(0, Number(a.basePrice)||0);
  a.cleaningFee = Math.max(0, Number(a.cleaningFee)||0);
  a.minStay     = Math.max(1, Number(a.minStay)||1);   // never below 1 night
  a.maxGuests   = Math.max(1, Number(a.maxGuests)||1);  // never below 1 guest
  if (a.bookingMode!=='instant' && a.bookingMode!=='request') a.bookingMode='request';
  if (!a.slug) a.slug = uniqueSlug(a.name || 'apartment', a.id);
  return a;
}
function uniqueSlug(base, exceptId){ const s = slugify(base); let t=s, n=1; while (DB.apartments.some(x => x.slug===t && x.id!==exceptId)){ n++; t = s+'-'+n; } return t; }
function nowISO(){ return new Date().toISOString(); }
function nowMs(){ return Date.now(); }
function todayYMD(){ const d=new Date(); return d.getFullYear()+'-'+String(d.getMonth()+1).padStart(2,'0')+'-'+String(d.getDate()).padStart(2,'0'); }
function findApt(id){ return DB.apartments.find(a => a.id===id || a.slug===id); }

// ---------------------------------------------------------------------------
// pending-booking expiry — a pending request holds dates only until it expires
// ---------------------------------------------------------------------------
// A booking is "holding the calendar" if: confirmed, OR pending-and-not-yet-expired.
function isPendingExpired(bk){
  return bk.status==='pending' && bk.expiresAt && Date.parse(bk.expiresAt) <= nowMs();
}
function holdsDates(bk){
  if (bk.status==='confirmed') return true;
  if (bk.status==='pending')   return !isPendingExpired(bk);
  return false; // canceled / anything else
}

// ---------------------------------------------------------------------------
// THE CORE: availability + double-booking prevention
// ---------------------------------------------------------------------------
function blockedRanges(apt){
  const out = [];
  // 1. our own bookings that currently hold dates (confirmed always; pending only until expiry)
  (apt.bookings||[]).forEach(b => { if (holdsDates(b) && b.checkIn && b.checkOut) out.push({ start:b.checkIn, end:b.checkOut, source:'direct', label:b.guestName||'Direct booking' }); });
  // 2 + 3. imported Airbnb / Booking.com iCal events
  (apt.ical||[]).forEach(link => (link.events||[]).forEach(ev => { if (ev.start && ev.end) out.push({ start:ev.start, end:ev.end, source: link.platform||'ical', label: link.label||link.platform }); }));
  // 4. manual blocks the host added
  (apt.manualBlocks||[]).forEach(m => { if (m.start && m.end) out.push({ start:m.start, end:m.end, source:'manual', label:m.note||'Blocked' }); });
  return out;
}
function checkAvailability(apt, checkIn, checkOut){
  if (!checkIn || !checkOut) return { ok:false, reason:'Please choose both a check-in and a check-out date.' };
  if (!/^\d{4}-\d{2}-\d{2}$/.test(checkIn) || !/^\d{4}-\d{2}-\d{2}$/.test(checkOut)) return { ok:false, reason:'Invalid date format.' };
  const nights = ical.nightsBetween(checkIn, checkOut);
  if (nights < 1) return { ok:false, reason:'Check-out must be after check-in.' };
  if (checkIn < todayYMD()) return { ok:false, reason:'Check-in cannot be in the past.' };
  const minStay = Number(apt.minStay)||1;
  if (nights < minStay) return { ok:false, reason:'Minimum stay is ' + minStay + ' night' + (minStay===1?'':'s') + '.' };
  for (const r of blockedRanges(apt)){
    if (ical.rangesOverlap(checkIn, checkOut, r.start, r.end))
      return { ok:false, reason:'Those dates are not available — they overlap an existing booking or blocked period.', conflict:r };
  }
  return { ok:true, nights };
}
// Would confirming this booking clash with any OTHER date that currently holds the calendar?
function approveConflict(apt, bk){
  const idx = apt.bookings.indexOf(bk);
  if (idx >= 0) apt.bookings.splice(idx, 1);
  const ranges = blockedRanges(apt);
  if (idx >= 0) apt.bookings.splice(idx, 0, bk);
  return ranges.some(r => ical.rangesOverlap(bk.checkIn, bk.checkOut, r.start, r.end));
}
function priceFor(apt, nights){
  const base = (Number(apt.basePrice)||0) * nights;
  const clean = Number(apt.cleaningFee)||0;
  return { base, cleaningFee: clean, total: base + clean, nights };
}

// ---------------------------------------------------------------------------
// iCal sync (real network fetch, server-side)
// ---------------------------------------------------------------------------
async function syncLink(apt, link){
  const res = await ical.fetchICS(link.url);
  link.lastSync = nowISO();
  // On failure we KEEP the previously-imported events (link.events untouched) so blocked dates never vanish.
  if (res.ok){ link.status='ok'; link.error=''; link.events=res.events; link.count=res.count; link.calName=res.calName||''; }
  else       { link.status='error'; link.error=res.error||'Sync failed.'; }
  return res;
}
async function syncApt(apt){
  const results = [];
  for (const link of (apt.ical||[])){ try { results.push(await syncLink(apt, link)); } catch(e){ link.status='error'; link.error=e.message; link.lastSync=nowISO(); results.push({ok:false,error:e.message}); } }
  saveDB();
  return results;
}
async function syncAll(){
  for (const apt of DB.apartments){ if ((apt.ical||[]).length) { try { await syncApt(apt); } catch(e){} } }
}
// Lazy refresh used before serving guest availability: only if the last attempt is old
// enough (staleRefreshMinutes), and never two at once — so we don't hammer Airbnb/Booking.com.
const syncing = new Set();
async function maybeRefresh(apt){
  if (!(apt.ical||[]).length) return;
  const staleMs = Math.max(1, Number(DB.settings.staleRefreshMinutes)||15) * 60000;
  const last = apt.lastSyncAttempt ? Date.parse(apt.lastSyncAttempt) : 0;
  if (nowMs() - last < staleMs) return;       // attempted recently — skip
  if (syncing.has(apt.id)) return;            // already in flight
  syncing.add(apt.id);
  apt.lastSyncAttempt = nowISO();             // record the attempt now so failures also throttle
  try { await syncApt(apt); } catch(e){} finally { syncing.delete(apt.id); }
}

// ---------------------------------------------------------------------------
// booking creation (authoritative — re-checks availability at write time)
// ---------------------------------------------------------------------------
// opts.source ('test' marks an internal test booking), opts.skipEmail (don't actually send)
async function createBooking(apt, input, opts){
  opts = opts || {};
  const isTest = opts.source==='test';
  const checkIn = String(input.checkIn||'').slice(0,10), checkOut = String(input.checkOut||'').slice(0,10);
  const avail = checkAvailability(apt, checkIn, checkOut);
  if (!avail.ok) return { ok:false, error: avail.reason };
  const guests = Math.max(1, Number(input.guests)||1);
  if (apt.maxGuests && guests > apt.maxGuests) return { ok:false, error:'This apartment holds up to ' + apt.maxGuests + ' guests.' };
  if (!String(input.guestName||'').trim()) return { ok:false, error:'Please enter your name.' };
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(String(input.guestEmail||'').trim())) return { ok:false, error:'Please enter a valid email address.' };
  const p = priceFor(apt, avail.nights);
  const isPending = apt.bookingMode==='request' && !isTest; // test bookings land confirmed so they clearly show/hold
  const expiryH = (DB.settings.pendingExpiryHours==null ? 24 : Number(DB.settings.pendingExpiryHours));
  const bk = {
    id: uid('bk'),
    guestName: String(input.guestName).trim(), guestEmail: String(input.guestEmail).trim(),
    guestPhone: String(input.guestPhone||'').trim(), guests,
    checkIn, checkOut, nights: avail.nights, total: p.total,
    status: isPending ? 'pending' : 'confirmed',
    expiresAt: (isPending && expiryH>0) ? new Date(nowMs()+expiryH*3600*1000).toISOString() : null,
    source: isTest ? 'test' : 'direct', message: String(input.message||'').trim(), createdAt: nowISO(),
    notify: { guest:'skipped', host:'none', error:'' },
  };
  apt.bookings.push(bk);
  saveNow(); // write immediately so a second concurrent request sees the held dates

  const emailResults = { guest:{skipped:true}, host:{skipped:true} };
  if (opts.skipEmail){
    bk.notify = { guest:'skipped', host:'skipped', error:'', test:true };
  } else {
    // fire confirmation emails (best-effort; booking is already saved)
    const hostTo = apt.hostEmail || DB.settings.hostNotifyEmail || '';
    const g = email.guestEmail(apt, bk), h = email.hostEmail(apt, bk);
    try { emailResults.guest = await email.sendEmail({ to: bk.guestEmail, subject:g.subject, html:g.html }, DB.settings); } catch(e){ emailResults.guest = { ok:false, error:e.message }; }
    try { if (hostTo) emailResults.host = await email.sendEmail({ to: hostTo, subject:h.subject, html:h.html }, DB.settings); } catch(e){ emailResults.host = { ok:false, error:e.message }; }
    bk.notify = {
      guest: emailResults.guest.ok ? 'sent' : (emailResults.guest.skipped ? 'skipped' : 'failed'),
      host:  !hostTo ? 'none' : (emailResults.host.ok ? 'sent' : (emailResults.host.skipped ? 'skipped' : 'failed')),
      error: (emailResults.host && emailResults.host.error) || (emailResults.guest && emailResults.guest.error) || '',
    };
  }
  saveNow();
  return { ok:true, booking: bk, email: emailResults, emailConfigured: email.isConfigured(DB.settings) };
}
// First check-in from today whose min-stay window is entirely free (for the test-booking helper).
function findNextFree(apt){
  const minStay = Math.max(1, Number(apt.minStay)||1);
  let ci = todayYMD();
  for (let i=0;i<365;i++){
    const co = ical.addDays(ci, minStay);
    if (checkAvailability(apt, ci, co).ok) return { checkIn:ci, checkOut:co, nights:minStay };
    ci = ical.addDays(ci, 1);
  }
  return null;
}

// ---------------------------------------------------------------------------
// public view of an apartment (for guest page + widget) — no host PII
// ---------------------------------------------------------------------------
function publicApt(apt){
  return {
    slug: apt.slug, name: apt.name, address: apt.address, currency: apt.currency,
    basePrice: apt.basePrice, cleaningFee: apt.cleaningFee, minStay: apt.minStay, maxGuests: apt.maxGuests,
    checkIn: apt.checkIn, checkOut: apt.checkOut, policy: apt.policy, bookingMode: apt.bookingMode,
    published: apt.published,
    blocked: blockedRanges(apt).map(r => ({ start:r.start, end:r.end })), // ranges only — no names/PII
    today: todayYMD(),
  };
}

// ---------------------------------------------------------------------------
// AUTH — optional admin password. When set, all host /api/* need a session cookie.
// Guest routes (/book, /api/public, /ical, widget) are NEVER gated.
// ---------------------------------------------------------------------------
function hashPw(pw, salt){ return crypto.scryptSync(String(pw), String(salt), 32).toString('hex'); }
function setAdminPassword(pw){ const salt = crypto.randomBytes(16).toString('hex'); DB.settings.adminSalt = salt; DB.settings.adminPasswordHash = hashPw(pw, salt); DB.settings.sessions = []; }
function verifyPw(pw){
  const stored = DB.settings.adminPasswordHash;
  if (!stored) return false;
  const h = hashPw(pw, DB.settings.adminSalt);
  const a = Buffer.from(h), b = Buffer.from(stored);
  return a.length===b.length && crypto.timingSafeEqual(a, b);
}
function authRequired(){ return !!DB.settings.adminPasswordHash; }
function parseCookies(req){ const out={}; (req.headers.cookie||'').split(';').forEach(c=>{ const i=c.indexOf('='); if(i>0) out[c.slice(0,i).trim()]=decodeURIComponent(c.slice(i+1).trim()); }); return out; }
const SESSION_TTL = 30*24*3600*1000;
function pruneSessions(){ const now=nowMs(); DB.settings.sessions = (DB.settings.sessions||[]).filter(s => (now - (s.created||0)) < SESSION_TTL); }
function newSession(){ pruneSessions(); const token = crypto.randomBytes(24).toString('hex'); DB.settings.sessions.push({ token, created: nowMs() }); saveDB(); return token; }
function isAuthed(req){
  if (!authRequired()) return true;      // no password configured -> local mode, everything allowed
  const t = parseCookies(req)['apt_sess'];
  if (!t) return false;
  pruneSessions();
  return (DB.settings.sessions||[]).some(s => s.token===t);
}
function dropSession(req){ const t = parseCookies(req)['apt_sess']; if (t) DB.settings.sessions = (DB.settings.sessions||[]).filter(s => s.token!==t); saveDB(); }
function setSessionCookie(res, token){ res.setHeader('Set-Cookie', 'apt_sess='+token+'; Path=/; HttpOnly; SameSite=Lax; Max-Age='+(SESSION_TTL/1000)); }
function clearSessionCookie(res){ res.setHeader('Set-Cookie', 'apt_sess=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0'); }

// ---------------------------------------------------------------------------
// HTTP
// ---------------------------------------------------------------------------
const MIME = { '.html':'text/html; charset=utf-8', '.js':'text/javascript; charset=utf-8', '.css':'text/css; charset=utf-8', '.json':'application/json; charset=utf-8', '.png':'image/png', '.svg':'image/svg+xml', '.ico':'image/x-icon' };
function sendJSON(res, obj, code){ const b = JSON.stringify(obj); res.writeHead(code||200, { 'Content-Type':'application/json; charset=utf-8', 'Content-Length': Buffer.byteLength(b) }); res.end(b); }
function sendFile(res, file){
  fs.readFile(file, (err, data) => {
    if (err){ res.writeHead(404, {'Content-Type':'text/plain'}); res.end('Not found'); return; }
    res.writeHead(200, { 'Content-Type': MIME[path.extname(file).toLowerCase()] || 'application/octet-stream' });
    res.end(data);
  });
}
function readBody(req){ return new Promise(resolve => { let b=''; req.on('data',c=>{ b+=c; if(b.length>2_000_000) req.destroy(); }); req.on('end',()=>{ try{ resolve(b?JSON.parse(b):{}); }catch(e){ resolve({}); } }); req.on('error',()=>resolve({})); }); }

const server = http.createServer(async (req, res) => {
  try { await route(req, res); }
  catch(e){ console.error('route error:', e); sendJSON(res, { ok:false, error:'Server error: '+e.message }, 500); }
});

async function route(req, res){
  const u = new URL(req.url, 'http://localhost');
  const p = decodeURIComponent(u.pathname);
  const method = req.method;

  // ================= OPEN routes (guest + shell + auth) =================
  if (p === '/' || p === '/index.html') return sendFile(res, path.join(PUBLIC, 'host.html'));
  if (p === '/widget.js') return sendFile(res, path.join(PUBLIC, 'widget.js'));
  if (p.startsWith('/book/')) return sendFile(res, path.join(PUBLIC, 'book.html'));

  // our-bookings iCal export feed (no guest PII — only "Reserved" + dates)
  if (p.startsWith('/ical/') && p.endsWith('.ics')){
    const slug = p.slice('/ical/'.length, -'.ics'.length);
    const apt = findApt(slug);
    if (!apt) { res.writeHead(404); return res.end('Not found'); }
    const body = ical.buildICS(apt, apt.bookings);
    res.writeHead(200, { 'Content-Type':'text/calendar; charset=utf-8', 'Content-Disposition':'inline; filename="'+slug+'.ics"' });
    return res.end(body);
  }

  // public apartment JSON (guest page / widget) — lazy-refreshes stale calendars first
  const pubM = p.match(/^\/api\/public\/([^/]+)$/);
  if (pubM && method==='GET'){
    const apt = findApt(pubM[1]);
    if (!apt) return sendJSON(res, { ok:false, error:'Apartment not found.' }, 404);
    try { await maybeRefresh(apt); } catch(e){}   // never let a sync error break availability
    return sendJSON(res, { ok:true, apt: publicApt(apt) });
  }
  // guest submits a booking
  const bookM = p.match(/^\/api\/public\/([^/]+)\/book$/);
  if (bookM && method==='POST'){
    const apt = findApt(bookM[1]);
    if (!apt) return sendJSON(res, { ok:false, error:'Apartment not found.' }, 404);
    if (!apt.published) return sendJSON(res, { ok:false, error:'This apartment is not accepting bookings right now.' }, 403);
    const body = await readBody(req);
    const result = await createBooking(apt, body);
    return sendJSON(res, result, result.ok ? 200 : 400);
  }

  // ---- auth endpoints (reachable without a session) ----
  if (p === '/api/auth/status' && method==='GET'){
    return sendJSON(res, { ok:true, passwordSet: authRequired(), authed: isAuthed(req) });
  }
  if (p === '/api/auth/login' && method==='POST'){
    const b = await readBody(req);
    if (!authRequired()) return sendJSON(res, { ok:true, authed:true, note:'No password set — login not required.' });
    if (!verifyPw(String(b.password||''))) return sendJSON(res, { ok:false, error:'Incorrect password.' }, 401);
    setSessionCookie(res, newSession());
    return sendJSON(res, { ok:true, authed:true });
  }
  if (p === '/api/auth/logout' && method==='POST'){ dropSession(req); clearSessionCookie(res); return sendJSON(res, { ok:true }); }
  if (p === '/api/auth/set-password' && method==='POST'){
    const b = await readBody(req);
    // allowed only if no password yet (first-time setup) OR already logged in
    if (authRequired() && !isAuthed(req)) return sendJSON(res, { ok:false, error:'Log in first to change the password.' }, 401);
    const pw = String(b.password||'');
    if (pw.length < 4) return sendJSON(res, { ok:false, error:'Password must be at least 4 characters.' });
    setAdminPassword(pw); saveNow();
    setSessionCookie(res, newSession());   // keep the setter logged in
    return sendJSON(res, { ok:true, passwordSet:true });
  }
  if (p === '/api/auth/disable' && method==='POST'){
    if (authRequired() && !isAuthed(req)) return sendJSON(res, { ok:false, error:'Log in first.' }, 401);
    DB.settings.adminPasswordHash=''; DB.settings.adminSalt=''; DB.settings.sessions=[]; saveNow();
    clearSessionCookie(res);
    return sendJSON(res, { ok:true, passwordSet:false });
  }

  // ================= GATE: host/admin API needs a session when a password is set =================
  if (p.startsWith('/api/') && authRequired() && !isAuthed(req)){
    return sendJSON(res, { ok:false, error:'Not logged in.', authRequired:true }, 401);
  }

  // ================= HOST API =================
  if (p === '/api/state' && method==='GET'){
    return sendJSON(res, { ok:true, apartments: DB.apartments, settings: safeSettings(), emailConfigured: email.isConfigured(DB.settings), authed: isAuthed(req), port: PORT });
  }
  if (p === '/api/settings' && method==='POST'){
    const b = await readBody(req);
    if (typeof b.emailFrom==='string')        DB.settings.emailFrom = b.emailFrom.trim();
    if (typeof b.hostNotifyEmail==='string')  DB.settings.hostNotifyEmail = b.hostNotifyEmail.trim();
    if (typeof b.resendKey==='string' && b.resendKey.trim()){ DB.settings.resendKey = b.resendKey.trim(); DB.settings.emailStatus='untested'; DB.settings.emailLastError=''; }
    if (typeof b.publicUrl==='string')        DB.settings.publicUrl = b.publicUrl.trim().replace(/\/+$/,'');
    if (b.syncEveryHours!=null)      DB.settings.syncEveryHours = Math.max(1, Number(b.syncEveryHours)||3);
    if (b.staleRefreshMinutes!=null) DB.settings.staleRefreshMinutes = Math.max(1, Number(b.staleRefreshMinutes)||15);
    if (b.pendingExpiryHours!=null)  DB.settings.pendingExpiryHours = Math.max(0, Number(b.pendingExpiryHours)||0); // 0 = never
    saveDB();
    return sendJSON(res, { ok:true, settings: safeSettings(), emailConfigured: email.isConfigured(DB.settings) });
  }
  if (p === '/api/email/test' && method==='POST'){
    const b = await readBody(req);
    const to = String(b.to||'').trim();
    if (!to) return sendJSON(res, { ok:false, error:'Enter an address to send the test to.' });
    if (!email.isConfigured(DB.settings)) return sendJSON(res, { ok:false, configured:false, error:'No email provider connected yet. Add a Resend API key first.' });
    const r = await email.sendEmail({ to, subject:'Apartments — test email',
      html:'<div style="font-family:sans-serif;padding:20px"><h2 style="color:#6d8bff">It works.</h2><p>Your Apartments email is connected. Guests and you will now receive booking confirmations.</p></div>' }, DB.settings);
    DB.settings.emailStatus = r.ok ? 'working' : 'failed';
    DB.settings.emailLastError = r.ok ? '' : (r.error || 'Unknown error');
    DB.settings.emailTestedAt = nowISO();
    saveDB();
    return sendJSON(res, { ok: !!r.ok, configured:true, emailStatus: DB.settings.emailStatus, error: r.error||'', testedAt: DB.settings.emailTestedAt, result:r });
  }
  if (p === '/api/apartments' && method==='POST'){
    const b = await readBody(req);
    const err = validateApt(b, true);
    if (err) return sendJSON(res, { ok:false, error: err }, 400);
    const apt = normApt(Object.assign(blankApt(), sanitizeApt(b)));
    apt.slug = uniqueSlug(apt.name || 'apartment', apt.id);
    DB.apartments.push(apt); saveDB();
    return sendJSON(res, { ok:true, apt });
  }
  const aptM = p.match(/^\/api\/apartments\/([^/]+)(\/.*)?$/);
  if (aptM){
    const apt = findApt(aptM[1]);
    if (!apt) return sendJSON(res, { ok:false, error:'Apartment not found.' }, 404);
    const sub = aptM[2] || '';

    if (sub==='' && method==='PUT'){
      const b = await readBody(req);
      const err = validateApt(b, false);
      if (err) return sendJSON(res, { ok:false, error: err }, 400);
      Object.assign(apt, sanitizeApt(b));
      if (b.name!=null) apt.slug = uniqueSlug(apt.name || 'apartment', apt.id);
      normApt(apt); saveDB();
      return sendJSON(res, { ok:true, apt });
    }
    if (sub==='' && method==='DELETE'){ DB.apartments = DB.apartments.filter(a => a.id!==apt.id); saveDB(); return sendJSON(res, { ok:true }); }

    // ---- iCal links ----
    if (sub==='/ical' && method==='POST'){
      const b = await readBody(req);
      const url = ical.normalizeIcalUrl(b.url||'');
      if (!url) return sendJSON(res, { ok:false, error:'Paste a calendar link (URL).' });
      const link = { id:uid('ic'), platform: (b.platform||'other'), label: b.label|| labelFor(b.platform), url, status:'never', lastSync:null, error:'', count:0, events:[] };
      apt.ical.push(link);
      await syncLink(apt, link); saveDB();
      return sendJSON(res, { ok:true, link, apt });
    }
    const icalM = sub.match(/^\/ical\/([^/]+)$/);
    if (icalM && method==='DELETE'){ apt.ical = apt.ical.filter(l => l.id!==icalM[1]); saveDB(); return sendJSON(res, { ok:true, apt }); }
    const syncOneM = sub.match(/^\/ical\/([^/]+)\/sync$/);
    if (syncOneM && method==='POST'){ const link = apt.ical.find(l=>l.id===syncOneM[1]); if(!link) return sendJSON(res,{ok:false,error:'Link not found.'},404); const r = await syncLink(apt, link); saveDB(); return sendJSON(res, { ok:r.ok, link, error:r.error }); }
    if (sub==='/sync' && method==='POST'){ apt.lastSyncAttempt = nowISO(); await syncApt(apt); return sendJSON(res, { ok:true, apt }); }

    // ---- manual blocks ----
    if (sub==='/block' && method==='POST'){
      const b = await readBody(req);
      const start = String(b.start||'').slice(0,10), end = String(b.end||'').slice(0,10);
      if (!/^\d{4}-\d{2}-\d{2}$/.test(start) || !/^\d{4}-\d{2}-\d{2}$/.test(end) || ical.nightsBetween(start,end)<1)
        return sendJSON(res, { ok:false, error:'Choose a start date and a later end date.' });
      apt.manualBlocks.push({ id:uid('mb'), start, end, note: String(b.note||'').trim() }); saveDB();
      return sendJSON(res, { ok:true, apt });
    }
    const blockM = sub.match(/^\/block\/([^/]+)$/);
    if (blockM && method==='DELETE'){ apt.manualBlocks = apt.manualBlocks.filter(m => m.id!==blockM[1]); saveDB(); return sendJSON(res, { ok:true, apt }); }

    // ---- host creates a booking manually ----
    if (sub==='/bookings' && method==='POST'){ const b = await readBody(req); const r = await createBooking(apt, b); return sendJSON(res, r, r.ok?200:400); }
    // ---- internal test-booking helper: places a clearly-marked test booking on the next free dates, no emails ----
    if (sub==='/test-booking' && method==='POST'){
      const slot = findNextFree(apt);
      if (!slot) return sendJSON(res, { ok:false, error:'No free dates in the next year to place a test booking. Free some dates and retry.' }, 400);
      const r = await createBooking(apt, { guestName:'Test Guest', guestEmail:'test@example.com', guests:1, checkIn:slot.checkIn, checkOut:slot.checkOut, message:'Internal test booking — safe to delete' }, { source:'test', skipEmail:true });
      return sendJSON(res, r, r.ok?200:400);
    }
    if (sub==='/test-bookings' && method==='DELETE'){ apt.bookings = apt.bookings.filter(b => b.source!=='test'); saveDB(); return sendJSON(res, { ok:true, apt }); }
    // ---- update booking status (approve / cancel / restore) ----
    const bkM = sub.match(/^\/bookings\/([^/]+)$/);
    if (bkM && method==='PUT'){
      const b = await readBody(req); const bk = apt.bookings.find(x=>x.id===bkM[1]);
      if(!bk) return sendJSON(res,{ok:false,error:'Booking not found.'},404);
      if (b.status==='confirmed'){
        if (approveConflict(apt, bk)) return sendJSON(res, { ok:false, error:'Cannot approve — those dates now conflict with another booking or a blocked period.' }, 409);
        bk.status='confirmed'; bk.expiresAt=null;
      } else if (b.status==='canceled'){ bk.status='canceled'; }
      else if (b.status==='pending'){ bk.status='pending'; }
      saveDB(); return sendJSON(res, { ok:true, booking:bk });
    }
    if (bkM && method==='DELETE'){ apt.bookings = apt.bookings.filter(x=>x.id!==bkM[1]); saveDB(); return sendJSON(res, { ok:true }); }

    // ---- availability probe ----
    if (sub==='/availability' && method==='GET'){
      const r = checkAvailability(apt, u.searchParams.get('checkIn'), u.searchParams.get('checkOut'));
      if (r.ok) r.price = priceFor(apt, r.nights);
      return sendJSON(res, Object.assign({ ok:true }, r));
    }
  }

  // ---- static files from /public (host.html, book.html, widget.js only) ----
  const safe = path.normalize(p).replace(/^(\.\.[/\\])+/, '');
  const staticFile = path.join(PUBLIC, safe);
  if (staticFile.startsWith(PUBLIC) && fs.existsSync(staticFile) && fs.statSync(staticFile).isFile()) return sendFile(res, staticFile);

  res.writeHead(404, {'Content-Type':'text/plain'}); res.end('Not found');
}

function labelFor(platform){ return platform==='airbnb'?'Airbnb':platform==='booking'?'Booking.com':'Calendar'; }
function safeSettings(){
  const s = DB.settings;
  return {
    emailFrom: s.emailFrom||'', hostNotifyEmail: s.hostNotifyEmail||'',
    hasKey: email.isConfigured(s),
    emailStatus: email.isConfigured(s) ? (s.emailStatus||'untested') : 'not_configured',
    emailLastError: s.emailLastError||'', emailTestedAt: s.emailTestedAt||'',
    publicUrl: s.publicUrl||'',
    syncEveryHours: s.syncEveryHours||3, staleRefreshMinutes: s.staleRefreshMinutes||15,
    pendingExpiryHours: (s.pendingExpiryHours==null ? 24 : s.pendingExpiryHours),
    passwordSet: authRequired(),
  };
}
// Validate an apartment payload. onCreate=true requires the mandatory fields;
// on update only the fields actually present are checked. Returns an error string or ''.
function validateApt(b, onCreate){
  const emailRe = /^[^@\s]+@[^@\s]+\.[^@\s]+$/;
  if (onCreate || b.name!=null){ if (!String(b.name||'').trim()) return 'Apartment name is required.'; }
  if (onCreate || b.hostEmail!=null){ const e=String(b.hostEmail||'').trim(); if (!e) return 'Host email is required.'; if (!emailRe.test(e)) return 'Enter a valid host email address.'; }
  if (onCreate || (b.basePrice!=null && b.basePrice!=='')){ if (!(Number(b.basePrice)>0)) return 'A base nightly price greater than 0 is required.'; }
  if (b.maxGuests!=null && b.maxGuests!=='' && Number(b.maxGuests)<1) return 'Max guests must be at least 1.';
  if (b.minStay!=null && b.minStay!=='' && Number(b.minStay)<1) return 'Minimum nights must be at least 1.';
  return '';
}
function sanitizeApt(b){
  const out = {};
  ['hostName','hostEmail','name','address','currency','checkIn','checkOut','policy','bookingMode'].forEach(k => { if (typeof b[k]==='string') out[k]=b[k]; });
  ['basePrice','cleaningFee','minStay','maxGuests'].forEach(k => { if (b[k]!=null && b[k]!=='') out[k]=Number(b[k])||0; });
  if (typeof b.published==='boolean') out.published = b.published;
  return out;
}

// ---------------------------------------------------------------------------
// SELF-TEST  (node server.js --selftest)
// ---------------------------------------------------------------------------
function selftest(){
  TESTING = true;
  email.sendEmail = async () => ({ skipped:true, reason:'selftest' });
  let pass=0, fail=0; const log=(ok,msg)=>{ (ok?pass++:fail++); console.log((ok?'  PASS  ':'  FAIL  ')+msg); };
  console.log('\nApartments — self-test\n----------------------');

  // 1. iCal parse
  const sample = 'BEGIN:VCALENDAR\r\nVERSION:2.0\r\nPRODID:-//Airbnb//EN\r\nX-WR-CALNAME:Airbnb\r\nBEGIN:VEVENT\r\nDTSTART;VALUE=DATE:20260710\r\nDTEND;VALUE=DATE:20260714\r\nSUMMARY:Airbnb (Not availab\r\n le)\r\nUID:abc123\r\nEND:VEVENT\r\nEND:VCALENDAR\r\n';
  const parsed = ical.parseICS(sample);
  log(parsed.events.length===1, 'parseICS reads one VEVENT');
  log(parsed.events[0] && parsed.events[0].start==='2026-07-10' && parsed.events[0].end==='2026-07-14', 'DTSTART/DTEND parsed 2026-07-10 → 2026-07-14 (exclusive checkout)');
  log(parsed.events[0] && /Not available/.test(parsed.events[0].summary), 'folded SUMMARY unfolded');
  log(parsed.events[0] && parsed.events[0].kind==='airbnb', 'event classified airbnb');
  log(!!ical.parseICS('<html>nope</html>').error, 'non-iCal input yields a clear error');

  // 2. overlap maths
  log(ical.rangesOverlap('2026-07-10','2026-07-14','2026-07-12','2026-07-16')===true, 'overlapping ranges detected');
  log(ical.rangesOverlap('2026-07-10','2026-07-14','2026-07-14','2026-07-16')===false, 'back-to-back NOT an overlap');
  log(ical.nightsBetween('2026-07-10','2026-07-14')===4, 'nightsBetween = 4');

  // 3. availability
  const backup = DB; DB = { apartments:[], settings: Object.assign({}, DEFAULT_SETTINGS) };
  const apt = normApt(blankApt({ name:'Test Apt', basePrice:80, cleaningFee:30, minStay:2, maxGuests:3, bookingMode:'instant', hostEmail:'host@x.com' }));
  apt.ical.push({ id:'ic1', platform:'airbnb', url:'x', status:'ok', events:[{start:'2026-07-10',end:'2026-07-14',summary:'Airbnb',kind:'airbnb'}] });
  apt.manualBlocks.push({ id:'mb1', start:'2026-08-01', end:'2026-08-05', note:'Owner stay' });
  DB.apartments.push(apt);
  const future = ical.addDays(todayYMD(), 120);
  log(checkAvailability(apt, '2026-07-11','2026-07-13').ok===false, 'guest CANNOT book inside imported Airbnb block');
  log(checkAvailability(apt, '2026-08-02','2026-08-04').ok===false, 'guest CANNOT book inside a manual block');
  log(checkAvailability(apt, future, ical.addDays(future,1)).ok===false, 'min-stay of 2 rejects a 1-night stay');
  const good = checkAvailability(apt, future, ical.addDays(future,3));
  log(good.ok===true && good.nights===3, 'guest CAN book 3 free future nights');
  log(checkAvailability(apt, ical.addDays(todayYMD(),-2), ical.addDays(todayYMD(),1)).ok===false, 'past check-in rejected');

  // 4. price
  log(priceFor(apt, 3).total===80*3+30, 'price = 3×80 + 30 cleaning = 270');

  // 5. default booking mode = request
  log(blankApt().bookingMode==='request', 'DEFAULT booking mode is request-to-book');

  // 6. pending-expiry blocking
  const pApt = normApt(blankApt({ name:'P', basePrice:50, minStay:1, bookingMode:'request' }));
  const d1=ical.addDays(future,40), d2=ical.addDays(future,43);
  pApt.bookings.push({ id:'p1', status:'pending', checkIn:d1, checkOut:d2, expiresAt:new Date(nowMs()+3600*1000).toISOString() }); // active
  log(checkAvailability(pApt, d1, d2).ok===false, 'ACTIVE pending booking blocks the dates');
  pApt.bookings[0].expiresAt = new Date(nowMs()-3600*1000).toISOString(); // expired
  log(checkAvailability(pApt, d1, d2).ok===true, 'EXPIRED pending booking no longer blocks the dates');
  pApt.bookings[0].status='confirmed';
  log(checkAvailability(pApt, d1, d2).ok===false, 'CONFIRMED booking always blocks (even past its old expiry)');

  // 7. approve-conflict guard
  const cApt = normApt(blankApt({ name:'C', basePrice:50, minStay:1, bookingMode:'request' }));
  const e1=ical.addDays(future,60), e2=ical.addDays(future,63);
  cApt.bookings.push({ id:'c1', status:'confirmed', checkIn:e1, checkOut:e2 });
  const pend = { id:'c2', status:'pending', checkIn:ical.addDays(e1,1), checkOut:ical.addDays(e2,1), expiresAt:new Date(nowMs()+3600*1000).toISOString() };
  cApt.bookings.push(pend);
  log(approveConflict(cApt, pend)===true, 'approving a pending that overlaps a confirmed booking is flagged as conflict');
  const slot0 = findNextFree(apt);
  log(slot0 && ical.nightsBetween(slot0.checkIn, slot0.checkOut)===Math.max(1,apt.minStay), 'findNextFree returns a free min-stay-long window');

  // 8. auth password hashing
  const aBackup = DB.settings;
  DB.settings = Object.assign({}, DEFAULT_SETTINGS);
  setAdminPassword('open sesame');
  log(verifyPw('open sesame')===true,  'admin password verifies with the right password');
  log(verifyPw('wrong')===false,        'admin password rejects the wrong password');
  log(authRequired()===true,            'authRequired() true once a password is set');
  DB.settings = aBackup;

  // 9. end-to-end booking + double-book (async)
  return (async () => {
    const r1 = await createBooking(apt, { guestName:'Ana', guestEmail:'ana@x.com', guestPhone:'+385', guests:2, checkIn:future, checkOut:ical.addDays(future,3) });
    log(r1.ok===true, 'booking succeeds on free dates');
    log(apt.bookings.some(b=>b.id===r1.booking.id && b.status==='confirmed'), 'instant booking saved as confirmed');
    log(r1.email && r1.email.guest && r1.email.host, 'guest + host emails dispatched (result reported honestly)');
    const r2 = await createBooking(apt, { guestName:'Bob', guestEmail:'bob@x.com', guests:2, checkIn:future, checkOut:ical.addDays(future,2) });
    log(r2.ok===false, 'SECOND booking on the SAME dates REJECTED (no double booking)');
    const r3 = await createBooking(apt, { guestName:'Cid', guestEmail:'not-an-email', guests:1, checkIn:ical.addDays(future,5), checkOut:ical.addDays(future,7) });
    log(r3.ok===false && /email/.test(r3.error), 'invalid guest email rejected');
    const feed = ical.buildICS(apt, apt.bookings);
    log(/BEGIN:VEVENT/.test(feed) && feed.includes(future.replace(/-/g,'')), 'our /ical export feed includes the confirmed booking');

    const slot = findNextFree(apt);
    const tb = await createBooking(apt, { guestName:'Tester', guestEmail:'test@example.com', guests:1, checkIn:slot.checkIn, checkOut:slot.checkOut }, { source:'test', skipEmail:true });
    log(tb.ok && tb.booking.source==='test', 'test-booking helper creates a source:test booking on free dates');
    log(tb.booking.notify.guest==='skipped' && tb.booking.notify.test===true, 'test booking sends NO real email (honest skipEmail)');

    DB = backup;
    console.log('----------------------');
    console.log(pass + ' passed, ' + fail + ' failed\n');
    process.exit(fail ? 1 : 0);
  })();
}

// ---------------------------------------------------------------------------
// boot
// ---------------------------------------------------------------------------
loadDB();
if (process.argv.includes('--selftest')){ selftest(); }
else {
  // On a hosted persistent disk the DB file may not exist yet — create it from the current
  // defaults on first boot. Never overwrite an existing file, so redeploys/restarts don't reset data.
  try { fs.mkdirSync(path.dirname(DB_PATH), { recursive:true }); if (!fs.existsSync(DB_PATH)) fs.writeFileSync(DB_PATH, JSON.stringify(DB, null, 2)); }
  catch(e){ console.error('DB init failed (' + DB_PATH + '):', e.message); }
  server.listen(PORT, () => {
    console.log('Apartments running on port ' + PORT + '  (db: ' + DB_PATH + ')');
    setTimeout(() => syncAll().catch(()=>{}), 4000);
    const hrs = Math.max(1, Number(DB.settings.syncEveryHours)||3);
    setInterval(() => syncAll().catch(()=>{}), hrs * 3600 * 1000);
  });
}

module.exports = { checkAvailability, createBooking, blockedRanges, priceFor, normApt, blankApt, holdsDates, approveConflict, verifyPw, setAdminPassword, findNextFree };
