'use strict';
/* Twilio click-to-call and two-way SMS. Plain REST — no SDK.
   Env: TWILIO_ACCOUNT_SID, TWILIO_AUTH_TOKEN, TWILIO_NUMBER (E.164, the 27SQ number).
   Optional: TWILIO_MESSAGING_SERVICE_SID (A2P 10DLC campaign) — used for SMS when set. */
const crypto = require('crypto');

let C = null; // { q, logActivity, appUrl, notify }
function init(ctx) { C = ctx; }

const SID = () => process.env.TWILIO_ACCOUNT_SID || '';
const TOKEN = () => process.env.TWILIO_AUTH_TOKEN || '';
const FROM = () => process.env.TWILIO_NUMBER || '';
const MSID = () => process.env.TWILIO_MESSAGING_SERVICE_SID || '';
const configured = () => !!(SID() && TOKEN() && FROM());
const err = (message, status = 400) => Object.assign(new Error(message), { status, expose: true });

function e164(raw, defaultCountry = '1') {
  const s = String(raw || '').trim();
  if (!s) return null;
  if (/^\+\d{8,15}$/.test(s)) return s;
  const digits = s.replace(/\D/g, '').replace(/^(\d+?)\s*x\d+$/, '$1');
  const core = digits.split('x')[0];
  if (core.length === 10) return `+${defaultCountry}${core}`;
  if (core.length === 11 && core.startsWith('1')) return `+${core}`;
  if (core.length >= 8 && core.length <= 15) return `+${core}`;
  return null;
}

async function api(path, params) {
  const res = await fetch(`https://api.twilio.com/2010-04-01/Accounts/${SID()}${path}`, {
    method: 'POST',
    headers: { Authorization: 'Basic ' + Buffer.from(`${SID()}:${TOKEN()}`).toString('base64'), 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams(params),
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw err(`Twilio: ${body.message || res.statusText} (${body.code || res.status})`, 502);
  return body;
}

/* ---- validate inbound webhooks (X-Twilio-Signature) ---- */
function verify(req, rawBodyParams) {
  const sig = req.get('X-Twilio-Signature') || '';
  const url = `${C.appUrl}${req.originalUrl}`;
  const keys = Object.keys(rawBodyParams || {}).sort();
  const data = url + keys.map(k => k + rawBodyParams[k]).join('');
  const expected = crypto.createHmac('sha1', TOKEN()).update(data).digest('base64');
  try { return crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(expected)); } catch (e) { return false; }
}

/* ---- click to call: ring the user's cell, then bridge to the contact ---- */
async function placeCall({ user, contact, dealId = null }) {
  if (!configured()) throw err('Twilio is not configured. Add TWILIO_ACCOUNT_SID, TWILIO_AUTH_TOKEN and TWILIO_NUMBER.');
  const userPhone = e164(user.phone);
  if (!userPhone) throw err(`${user.name} has no mobile number saved. Add it under Settings → My profile.`);
  const to = e164(contact.phone);
  if (!to) throw err('Contact has no valid phone number.');
  const { rows } = await C.q('INSERT INTO calls (contact_id, deal_id, user_id, direction, from_number, to_number, status) VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING id', [contact.id, dealId, user.id, 'outbound', FROM(), to, 'initiated']);
  const callId = rows[0].id;
  const twiml = `${C.appUrl}/api/twilio/bridge/${callId}`;
  const r = await api('/Calls.json', {
    To: userPhone, From: FROM(), Url: twiml, Method: 'POST',
    StatusCallback: `${C.appUrl}/api/twilio/status/${callId}`, StatusCallbackEvent: 'completed', StatusCallbackMethod: 'POST',
    Timeout: '25',
  });
  await C.q('UPDATE calls SET sid=$2 WHERE id=$1', [callId, r.sid]);
  await C.logActivity({ contactId: contact.id, dealId, userId: user.id, type: 'Call', text: `Click-to-call started → ${contact.phone}` });
  return { callId, sid: r.sid, ringing: userPhone, then: to };
}

function bridgeTwiml(toNumber) {
  const safe = String(toNumber).replace(/[^+\d]/g, '');
  return `<?xml version="1.0" encoding="UTF-8"?><Response><Say voice="alice">Connecting your call.</Say><Dial callerId="${FROM()}" timeout="30" record="false">${safe}</Dial></Response>`;
}

async function callStatus(callId, body) {
  const status = body.CallStatus || 'completed';
  const dur = Number(body.CallDuration || 0);
  const { rows } = await C.q('UPDATE calls SET status=$2, duration=$3, ended_at=now() WHERE id=$1 RETURNING *', [callId, status, dur]);
  const c = rows[0]; if (!c) return;
  const mins = dur ? `${Math.floor(dur / 60)}m ${dur % 60}s` : 'not connected';
  await C.logActivity({ contactId: c.contact_id, dealId: c.deal_id, userId: c.user_id, type: 'Call', text: `Call ${status} — ${mins}` });
}

/* ---- SMS ---- */
async function sendSms({ user, contact, body, dealId = null }) {
  if (!configured()) throw err('Twilio is not configured. Add TWILIO_ACCOUNT_SID, TWILIO_AUTH_TOKEN and TWILIO_NUMBER.');
  const to = e164(contact.phone);
  if (!to) throw err('Contact has no valid mobile number.');
  const text = String(body || '').trim(); if (!text) throw err('Message is empty.');
  if (text.length > 1600) throw err('Message is too long (1600 character max).');
  const params = { To: to, Body: text, StatusCallback: `${C.appUrl}/api/twilio/sms-status` };
  if (MSID()) params.MessagingServiceSid = MSID(); else params.From = FROM();
  const r = await api('/Messages.json', params);
  await C.q('INSERT INTO texts (contact_id, deal_id, user_id, direction, from_number, to_number, body, sid, status) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)', [contact.id, dealId, user.id, 'outbound', r.from || FROM(), to, text, r.sid, r.status || 'queued']);
  await C.logActivity({ contactId: contact.id, dealId, userId: user.id, type: 'Text', text: `Sent: ${text.slice(0, 200)}` });
  return { sid: r.sid, status: r.status };
}

async function inboundSms(body) {
  const from = body.From, text = String(body.Body || '').trim();
  if (!from) return null;
  const digits = from.replace(/\D/g, '').slice(-10);
  // Prefer the contact we most recently texted from this number; else the most recently updated match.
  const { rows } = await C.q(`SELECT c.id, c.first_name AS first, c.last_name AS last, c.owner_id,
       (SELECT max(t.created_at) FROM texts t WHERE t.contact_id=c.id AND t.direction='outbound') AS last_out
     FROM contacts c WHERE regexp_replace(coalesce(c.phone,''), '\\D', '', 'g') LIKE '%' || $1
     ORDER BY last_out DESC NULLS LAST, c.updated_at DESC NULLS LAST, c.id DESC LIMIT 1`, [digits]);
  const c = rows[0] || null;
  await C.q('INSERT INTO texts (contact_id, deal_id, user_id, direction, from_number, to_number, body, sid, status) VALUES ($1,NULL,NULL,$2,$3,$4,$5,$6,$7)', [c?.id || null, 'inbound', from, body.To || FROM(), text, body.MessageSid || null, 'received']);
  if (c) {
    await C.logActivity({ contactId: c.id, userId: null, type: 'Text', text: `Received: ${text.slice(0, 200)}` });
    if (c.owner_id && C.notify) C.notify(c.owner_id, `Text from ${c.first} ${c.last}`, `<p><b>${c.first} ${c.last}</b> texted:</p><blockquote>${text.replace(/[&<>]/g, ch => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[ch]))}</blockquote><p><a href="${C.appUrl}/#contact/${c.id}">Open contact</a></p>`).catch(() => {});
  }
  return c;
}

async function smsStatus(body) {
  if (!body.MessageSid) return;
  await C.q('UPDATE texts SET status=$2 WHERE sid=$1', [body.MessageSid, body.MessageStatus || 'unknown']);
}

async function thread(contactId, limit = 100) {
  const { rows } = await C.q('SELECT t.id, t.direction, t.body, t.status, t.created_at, u.name AS user_name FROM texts t LEFT JOIN users u ON u.id=t.user_id WHERE t.contact_id=$1 ORDER BY t.created_at DESC LIMIT $2', [contactId, limit]);
  return rows.reverse().map(r => ({ id: r.id, direction: r.direction, body: r.body, status: r.status, at: r.created_at, by: r.user_name || null }));
}

function status() { return { configured: configured(), number: FROM() || null, messagingService: !!MSID(), webhooks: configured() ? { smsInbound: `${C.appUrl}/api/twilio/sms-inbound`, voiceStatus: 'set automatically per call' } : null }; }

module.exports = { init, configured, status, e164, placeCall, bridgeTwiml, callStatus, sendSms, inboundSms, smsStatus, thread, verify };
