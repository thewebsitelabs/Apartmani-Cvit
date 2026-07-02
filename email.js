'use strict';
/* =============================================================================
   email.js — booking confirmation emails via Resend (https://resend.com).

   HONEST BEHAVIOUR:
     • With a real key set, this sends REAL email through Resend's HTTPS API.
     • With NO key, it does NOT pretend to send. It returns { skipped:true, reason }
       and logs a line — the app keeps working, and the UI shows email as
       "Not configured" (never a fake "sent"). The booking still saves either way.

   Key source (first that exists wins):
     1. RESEND_API_KEY environment variable
     2. ~/.config/secrets/resend.env   (a line "RESEND_API_KEY=re_...")
     3. the app's own Settings (db.settings.resendKey), set in the host UI
   From address:  db.settings.emailFrom  ->  RESEND_EMAIL_FROM  ->  Resend sandbox.
   ============================================================================= */
const https = require('https');
const fs = require('fs'), path = require('path'), os = require('os');

function fileKey(){
  try { const t = fs.readFileSync(path.join(os.homedir(), '.config/secrets/resend.env'), 'utf8');
    const m = t.match(/RESEND_API_KEY\s*=\s*(\S+)/); if (m) return m[1].trim(); } catch(e){}
  return '';
}
// settings = db.settings (may carry a key pasted into the UI)
function emailKey(settings){
  return process.env.RESEND_API_KEY || fileKey() || (settings && settings.resendKey) || '';
}
function isConfigured(settings){ return !!emailKey(settings); }

function sendEmail({ to, subject, html, from }, settings){
  const key = emailKey(settings);
  if (!key) { console.log('[email skipped — no Resend key] to=' + to + ' subject="' + subject + '"'); return Promise.resolve({ skipped:true, reason:'no_key' }); }
  if (!to)  { return Promise.resolve({ skipped:true, reason:'no_recipient' }); }
  const fromAddr = from || (settings && settings.emailFrom) || process.env.RESEND_EMAIL_FROM || 'Apartments <onboarding@resend.dev>';
  const body = JSON.stringify({ from: fromAddr, to: [to], subject, html });
  return new Promise((resolve) => {
    const r = https.request({ hostname:'api.resend.com', path:'/emails', method:'POST',
      headers:{ 'Authorization':'Bearer ' + key, 'Content-Type':'application/json', 'Content-Length': Buffer.byteLength(body) } },
      res => { let b=''; res.on('data',c=>b+=c); res.on('end',()=>{ let j={}; try{ j=JSON.parse(b);}catch(e){ j={raw:b}; }
        resolve(res.statusCode < 300 ? { ok:true, id:j.id } : { ok:false, error:(j.message||('HTTP '+res.statusCode)) }); }); });
    r.on('error', e => resolve({ ok:false, error:e.message }));
    r.write(body); r.end();
  });
}

// ---- shared bits -----------------------------------------------------------
function esc(s){ return String(s==null?'':s).replace(/[&<>"]/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;'}[c])); }
function money(n, cur){ const v = Number(n||0); return (cur||'EUR') + ' ' + v.toFixed(2); }
function niceDate(ymd){ if(!ymd) return '—'; try { return new Date(ymd+'T12:00:00Z').toLocaleDateString('en-GB',{weekday:'short',day:'numeric',month:'short',year:'numeric',timeZone:'UTC'}); } catch(e){ return ymd; } }
const ACCENT = '#6d8bff';

// Price breakdown table shared by both emails.
function breakdown(apt, bk){
  const cur = apt.currency || 'EUR';
  const rows = [];
  rows.push(['' + bk.nights + ' night' + (bk.nights===1?'':'s') + ' × ' + money(apt.basePrice, cur), money((apt.basePrice||0)*bk.nights, cur)]);
  if (Number(apt.cleaningFee) > 0) rows.push(['Cleaning fee', money(apt.cleaningFee, cur)]);
  return `<table style="width:100%;border-collapse:collapse;font-size:14px;margin:6px 0 2px">
    ${rows.map(r=>`<tr><td style="padding:6px 0;color:#444">${esc(r[0])}</td><td style="padding:6px 0;text-align:right;color:#111">${esc(r[1])}</td></tr>`).join('')}
    <tr><td style="padding:10px 0 0;border-top:1px solid #e6e6ef;font-weight:700">Total</td><td style="padding:10px 0 0;border-top:1px solid #e6e6ef;text-align:right;font-weight:700">${esc(money(bk.total, cur))}</td></tr>
  </table>`;
}
function shell(inner){
  return `<div style="font-family:-apple-system,Segoe UI,Roboto,Arial,sans-serif;max-width:560px;margin:auto;color:#1a1a24">
    <div style="background:${ACCENT};height:6px;border-radius:6px 6px 0 0"></div>
    <div style="border:1px solid #e6e6ef;border-top:0;border-radius:0 0 14px 14px;padding:26px 28px">${inner}
      <p style="color:#9aa;font-size:11px;margin-top:26px">Sent by Apartments · direct booking</p>
    </div></div>`;
}
function statusPill(status){
  const map = { pending:['Pending confirmation','#f7b955'], confirmed:['Confirmed','#36d399'], canceled:['Canceled','#f0506e'] };
  const [t,c] = map[status] || map.pending;
  return `<span style="display:inline-block;background:${c}22;color:${c==='#f7b955'?'#8a6400':(c==='#36d399'?'#0d6b4b':'#a11736')};font-weight:700;font-size:12px;padding:4px 12px;border-radius:20px">${t}</span>`;
}

// Guest-facing confirmation.
function guestEmail(apt, bk){
  const inner = `
    <p style="margin:0 0 4px;color:#888;font-size:13px">${esc(apt.name||'Apartment')}</p>
    <h2 style="margin:0 0 6px;font-size:22px">Booking ${bk.status==='pending'?'request received':'confirmed'}</h2>
    <p style="margin:0 0 16px">Hi ${esc(bk.guestName||'there')}, thanks for booking. ${statusPill(bk.status)}</p>
    <table style="width:100%;font-size:14px;border-collapse:collapse;margin-bottom:14px">
      <tr><td style="padding:5px 0;color:#888">Check-in</td><td style="padding:5px 0;text-align:right;font-weight:600">${esc(niceDate(bk.checkIn))} · ${esc(apt.checkIn||'15:00')}</td></tr>
      <tr><td style="padding:5px 0;color:#888">Check-out</td><td style="padding:5px 0;text-align:right;font-weight:600">${esc(niceDate(bk.checkOut))} · ${esc(apt.checkOut||'10:00')}</td></tr>
      <tr><td style="padding:5px 0;color:#888">Guests</td><td style="padding:5px 0;text-align:right;font-weight:600">${esc(String(bk.guests||1))}</td></tr>
      ${apt.address?`<tr><td style="padding:5px 0;color:#888">Address</td><td style="padding:5px 0;text-align:right;font-weight:600">${esc(apt.address)}</td></tr>`:''}
    </table>
    ${breakdown(apt, bk)}
    ${apt.policy?`<p style="color:#777;font-size:12.5px;margin-top:16px;line-height:1.5">${esc(apt.policy)}</p>`:''}
    <p style="font-size:13px;color:#555;margin-top:16px">Questions? Just reply to ${esc(apt.hostName||'your host')} at ${esc(apt.hostEmail||'')}.</p>`;
  return { subject: (bk.status==='pending'?'Booking request — ':'Booking confirmed — ') + (apt.name||'Apartment') + ' · ' + niceDate(bk.checkIn), html: shell(inner) };
}

// Host-facing notification.
function hostEmail(apt, bk){
  const inner = `
    <p style="margin:0 0 4px;color:#888;font-size:13px">${esc(apt.name||'Apartment')}</p>
    <h2 style="margin:0 0 10px;font-size:22px">New ${bk.status==='pending'?'booking request':'direct booking'}</h2>
    <p style="margin:0 0 14px">${statusPill(bk.status)}</p>
    <table style="width:100%;font-size:14px;border-collapse:collapse;margin-bottom:14px">
      <tr><td style="padding:5px 0;color:#888">Guest</td><td style="padding:5px 0;text-align:right;font-weight:600">${esc(bk.guestName||'—')}</td></tr>
      <tr><td style="padding:5px 0;color:#888">Email</td><td style="padding:5px 0;text-align:right;font-weight:600">${esc(bk.guestEmail||'—')}</td></tr>
      <tr><td style="padding:5px 0;color:#888">Phone</td><td style="padding:5px 0;text-align:right;font-weight:600">${esc(bk.guestPhone||'—')}</td></tr>
      <tr><td style="padding:5px 0;color:#888">Check-in</td><td style="padding:5px 0;text-align:right;font-weight:600">${esc(niceDate(bk.checkIn))}</td></tr>
      <tr><td style="padding:5px 0;color:#888">Check-out</td><td style="padding:5px 0;text-align:right;font-weight:600">${esc(niceDate(bk.checkOut))}</td></tr>
      <tr><td style="padding:5px 0;color:#888">Nights</td><td style="padding:5px 0;text-align:right;font-weight:600">${esc(String(bk.nights))}</td></tr>
      <tr><td style="padding:5px 0;color:#888">Guests</td><td style="padding:5px 0;text-align:right;font-weight:600">${esc(String(bk.guests||1))}</td></tr>
    </table>
    ${breakdown(apt, bk)}
    ${bk.message?`<p style="color:#555;font-size:13px;margin-top:14px"><b>Guest note:</b> ${esc(bk.message)}</p>`:''}`;
  return { subject: 'New booking — ' + (bk.guestName||'Guest') + ' · ' + niceDate(bk.checkIn) + ' → ' + niceDate(bk.checkOut), html: shell(inner) };
}

module.exports = { sendEmail, emailKey, isConfigured, guestEmail, hostEmail, niceDate };
