// Local end-to-end check for click-to-call + SMS. Fakes api.twilio.com by overriding global fetch inside this process.
process.env.DATABASE_URL = 'postgres://claude@127.0.0.1:5499/crmtest';
process.env.PORT = '5611'; process.env.APP_URL = 'http://127.0.0.1:5611'; process.env.SESSION_SECRET = 'test';
process.env.TWILIO_ACCOUNT_SID = 'ACtest'; process.env.TWILIO_AUTH_TOKEN = 'tok'; process.env.TWILIO_NUMBER = '+19545550100';
const crypto = require('crypto');
const seen = [];
const realFetch = global.fetch;
global.fetch = async (url, opts) => {
  if (String(url).startsWith('https://api.twilio.com')) {
    const body = Object.fromEntries(new URLSearchParams(opts.body));
    seen.push({ url: String(url), body });
    const sid = (url.includes('/Calls') ? 'CA' : 'SM') + crypto.randomBytes(8).toString('hex');
    return { ok: true, status: 201, json: async () => ({ sid, status: 'queued', from: body.From || '+19545550100' }) };
  }
  return realFetch(url, opts);
};
require('../server.js');

const base = 'http://127.0.0.1:5611';
const sign = (path, params) => { const keys = Object.keys(params).sort(); return crypto.createHmac('sha1', 'tok').update(base + path + keys.map(k => k + params[k]).join('')).digest('base64'); };
const post = (path, params) => realFetch(base + path, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'X-Twilio-Signature': sign(path, params) }, body: new URLSearchParams(params) });
let cookie = '';
const api = async (p, o = {}) => { const r = await realFetch(base + p, { method: o.method || 'GET', headers: { 'Content-Type': 'application/json', cookie }, body: o.body ? JSON.stringify(o.body) : undefined }); const sc = r.headers.get('set-cookie'); if (sc) cookie = sc.split(';')[0]; const j = await r.json().catch(() => ({})); if (!r.ok) throw new Error(p + ' → ' + (j.error || r.status)); return j; };
let pass = 0; const ok = (c, m) => { if (!c) { console.error('FAIL', m); process.exit(1); } pass++; console.log('ok', m); };

(async () => {
  await new Promise(r => setTimeout(r, 4000));
  const me = await api('/api/auth/setup', { method: 'POST', body: { name: 'Russell', email: 'r@x.com', password: 'changeme123' } }).catch(() => api('/api/auth/login', { method: 'POST', body: { email: 'r@x.com', password: 'changeme123' } }));
  // profile phone
  const prof = await api('/api/me', { method: 'PUT', body: { phone: '(954) 555-0199' } }); ok(prof.phone === '(954) 555-0199', 'profile saves mobile number');
  await api('/api/me', { method: 'PUT', body: { phone: 'nope' } }).then(() => ok(false, 'rejects bad phone')).catch(e => ok(/valid phone/.test(e.message), 'rejects bad phone'));
  const st = await api('/api/twilio/status'); ok(st.configured && st.number === '+19545550100', 'status reports configured');
  const c = (await api('/api/contacts', { method: 'POST', body: { first: 'Chip', last: 'Poli', phone: '(781) 801-1411', email: 'chip@example.com', company: 'Poli Mortgage' } })).contact;
  // call
  const call = await api(`/api/contacts/${c.id}/call`, { method: 'POST', body: {} });
  ok(call.sid.startsWith('CA') && call.then === '+17818011411' && call.ringing === '+19545550199', 'call rings user then bridges to contact');
  const callReq = seen.find(x => x.url.includes('/Calls.json')); ok(callReq.body.To === '+19545550199' && callReq.body.Url === `${base}/api/twilio/bridge/${call.callId}`, 'Twilio call request shaped correctly');
  // bridge TwiML (signed) + unsigned refusal
  let r = await post(`/api/twilio/bridge/${call.callId}`, { CallSid: call.sid }); const xml = await r.text(); ok(r.status === 200 && /<Dial callerId="\+19545550100"[^>]*>\+17818011411<\/Dial>/.test(xml), 'bridge TwiML dials contact with 27SQ caller ID');
  r = await realFetch(`${base}/api/twilio/bridge/${call.callId}`, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: 'x=1' }); ok(r.status === 403, 'unsigned webhook refused');
  r = await post(`/api/twilio/status/${call.callId}`, { CallStatus: 'completed', CallDuration: '137' }); ok(r.status === 200, 'status callback accepted');
  let acts = await api(`/api/activities?contactId=${c.id}`); ok(acts.some(a => a.type === 'Call' && /2m 17s/.test(a.text)), 'call duration logged on contact');
  // sms out
  const sms = await api(`/api/contacts/${c.id}/sms`, { method: 'POST', body: { body: 'Hi Chip — Russell from 27 Squared. Good time to talk Thursday?' } }); ok(sms.sid.startsWith('SM'), 'sms sent');
  r = await post('/api/twilio/sms-status', { MessageSid: sms.sid, MessageStatus: 'delivered' }); ok(r.status === 200, 'sms status callback');
  // sms in
  r = await post('/api/twilio/sms-inbound', { From: '+17818011411', To: '+19545550100', Body: 'Thursday 2pm works', MessageSid: 'SMin1' }); ok(r.status === 200 && /<Response><\/Response>/.test(await r.text()), 'inbound sms accepted');
  const th = await api(`/api/contacts/${c.id}/texts`); ok(th.length === 2 && th[0].direction === 'outbound' && th[0].status === 'delivered' && th[1].direction === 'inbound' && th[1].body === 'Thursday 2pm works', 'thread shows both directions with status');
  acts = await api(`/api/activities?contactId=${c.id}`); ok(acts.some(a => a.type === 'Text' && /Received: Thursday/.test(a.text)), 'inbound text logged on timeline');
  // MCP tools
  const key = await api('/api/keys', { method: 'POST', body: { name: 't' } });
  const { Client } = require('@modelcontextprotocol/sdk/client/index.js'); const { StreamableHTTPClientTransport } = require('@modelcontextprotocol/sdk/client/streamableHttp.js');
  const client = new Client({ name: 't', version: '1' }); await client.connect(new StreamableHTTPClientTransport(new URL(`${base}/mcp/${key.key}`)));
  const tools = (await client.listTools()).tools.map(t => t.name); ok(['place_call', 'send_sms', 'text_thread', 'delete_deals', 'update_companies'].every(t => tools.includes(t)), `MCP lists new tools (${tools.length} total)`);
  const t1 = await client.callTool({ name: 'send_sms', arguments: { contact: 'Chip Poli', body: 'Confirmed, see you Thursday.' } }); ok(/SM/.test(t1.content[0].text), 'MCP send_sms works');
  const t2 = await client.callTool({ name: 'text_thread', arguments: { contact: 'chip@example.com' } }); ok(JSON.parse(t2.content[0].text).messages.length === 3, 'MCP text_thread returns 3 messages');
  const t3 = await client.callTool({ name: 'place_call', arguments: { contact: 'Chip Poli' } }); ok(/CA/.test(t3.content[0].text), 'MCP place_call works');
  console.log(`\n${pass} checks passed`); process.exit(0);
})().catch(e => { console.error('ERROR', e); process.exit(1); });
