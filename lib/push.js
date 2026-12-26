'use strict';
// Phone alerts (Web Push, RFC 8291 / 8292) with no extra dependency. Keys are created on first run and kept in the meta table.
const crypto = require('crypto');
let q, subject, keys;
const b64 = b => Buffer.from(b).toString('base64url');
const un64 = s => Buffer.from(String(s || ''), 'base64url');
// Only real browser push services, so a signed-in user cannot point the server at some other address.
const HOSTS = /^(fcm\.googleapis\.com|([a-z0-9-]+\.)*push\.apple\.com|([a-z0-9-]+\.)*push\.services\.mozilla\.com|([a-z0-9-]+\.)*notify\.windows\.com)$/;

async function init(opts) {
  q = opts.q;
  subject = /^https:/.test(opts.appUrl) ? opts.appUrl : 'mailto:info@27squaredmarketing.com';
  const read = async () => (await q("SELECT value FROM meta WHERE key='vapid_keys'")).rows[0];
  let row = await read();
  if (!row) {
    const e = crypto.createECDH('prime256v1'); e.generateKeys();
    const priv = Buffer.concat([Buffer.alloc(32), e.getPrivateKey()]).subarray(-32);
    await q("INSERT INTO meta (key,value) VALUES ('vapid_keys',$1) ON CONFLICT (key) DO NOTHING", [JSON.stringify({ pub: b64(e.getPublicKey()), priv: b64(priv) })]);
    row = await read();
  }
  keys = JSON.parse(row.value);
}

function vapid(endpoint) {
  const pub = un64(keys.pub);
  const key = crypto.createPrivateKey({ format: 'jwk', key: { kty: 'EC', crv: 'P-256', x: b64(pub.subarray(1, 33)), y: b64(pub.subarray(33)), d: keys.priv } });
  const body = `${b64(JSON.stringify({ typ: 'JWT', alg: 'ES256' }))}.${b64(JSON.stringify({ aud: new URL(endpoint).origin, exp: Math.floor(Date.now() / 1000) + 12 * 3600, sub: subject }))}`;
  return `vapid t=${body}.${b64(crypto.sign('sha256', Buffer.from(body), { key, dsaEncoding: 'ieee-p1363' }))}, k=${keys.pub}`;
}

function encrypt(text, p256dh, auth, test = {}) {
  const ecdh = crypto.createECDH('prime256v1');
  if (test.priv) ecdh.setPrivateKey(test.priv); else ecdh.generateKeys();
  const mine = ecdh.getPublicKey(), theirs = un64(p256dh), salt = test.salt || crypto.randomBytes(16);
  const hkdf = (ikm, s, info, n) => Buffer.from(crypto.hkdfSync('sha256', ikm, s, info, n));
  const ikm = hkdf(ecdh.computeSecret(theirs), un64(auth), Buffer.concat([Buffer.from('WebPush: info\0'), theirs, mine]), 32);
  const c = crypto.createCipheriv('aes-128-gcm', hkdf(ikm, salt, 'Content-Encoding: aes128gcm\0', 16), hkdf(ikm, salt, 'Content-Encoding: nonce\0', 12));
  const head = Buffer.alloc(5); head.writeUInt32BE(4096); head[4] = mine.length;
  return Buffer.concat([salt, head, mine, c.update(Buffer.concat([Buffer.from(text), Buffer.from([2])])), c.final(), c.getAuthTag()]);
}

function cleanSub(s) {
  let u; try { u = new URL(s.endpoint); } catch { return null; }
  if (u.protocol !== 'https:' || u.port || !HOSTS.test(u.hostname) || s.endpoint.length > 1000) return null;
  const p = un64(s.keys?.p256dh), a = un64(s.keys?.auth);
  if (p.length !== 65 || p[0] !== 4 || a.length !== 16) return null;
  return { endpoint: s.endpoint, p256dh: b64(p), auth: b64(a) };
}
async function subscribe(userId, input) {
  const s = cleanSub(input || {});
  if (!s) return false;
  await q('INSERT INTO push_subs (user_id, endpoint, p256dh, auth) VALUES ($1,$2,$3,$4) ON CONFLICT (endpoint) DO UPDATE SET user_id=$1, p256dh=$3, auth=$4', [userId, s.endpoint, s.p256dh, s.auth]);
  return true;
}
const unsubscribe = (userId, endpoint) => q('DELETE FROM push_subs WHERE user_id=$1 AND endpoint=$2', [userId, String(endpoint || '')]);

async function deliver(sub, msg) {
  const r = await fetch(sub.endpoint, {
    method: 'POST', redirect: 'error', signal: AbortSignal.timeout(15000),
    headers: { Authorization: vapid(sub.endpoint), 'Content-Encoding': 'aes128gcm', 'Content-Type': 'application/octet-stream', TTL: '86400', Urgency: 'high' },
    body: encrypt(JSON.stringify(msg), sub.p256dh, sub.auth),
  });
  if (r.status === 404 || r.status === 410) await q('DELETE FROM push_subs WHERE id=$1', [sub.id]); // app removed or alerts turned off
  else if (!r.ok) console.error(`Phone alert refused (${r.status}) by ${new URL(sub.endpoint).hostname}`);
  return r.ok;
}
// To every active user's phones, or one user's when userId is given. Resolves to how many were accepted.
async function send(msg, userId = null) {
  const { rows } = await q('SELECT s.* FROM push_subs s JOIN users u ON u.id=s.user_id WHERE u.active AND ($1::int IS NULL OR u.id=$1)', [userId]);
  const done = await Promise.all(rows.map(s => deliver(s, msg).catch(e => { console.error('Phone alert failed:', e.message); return false; })));
  return done.filter(Boolean).length;
}
module.exports = { init, subscribe, unsubscribe, send, publicKey: () => keys.pub, _encrypt: encrypt, _vapid: vapid, _clean: cleanSub };
