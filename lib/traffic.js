'use strict';
// Traffic Sources: where website visitors came from, anonymous ones included.
// The website scripts word each visit like "Video landing page: Opened the page (from Instagram, campaign: profile)",
// so the source is read from that ending, or from utm tags on visits recorded before that wording.
const FROM = /\(from (.+?)(?:, campaign: (.+))?\)$/;
const NAMES = { 'an email': 'Email', email: 'Email', newsletter: 'Email', instagram: 'Instagram', ig: 'Instagram', facebook: 'Facebook', fb: 'Facebook', linkedin: 'LinkedIn', tiktok: 'TikTok', google: 'Google', bing: 'Bing' };
const DIRECT = 'Direct or unknown';
const isTest = name => /^(a )?test( link)?$|^(draft|live)-check$/i.test(name);

function parse(text) {
  const m = String(text || '').match(FROM);
  if (!m) return null;
  return { source: NAMES[m[1].toLowerCase()] || m[1], campaign: m[2] || '' };
}

function fromUrl(url) {
  try {
    const p = new URL(url).searchParams, s = (p.get('utm_source') || '').trim();
    return s ? { source: NAMES[s.toLowerCase()] || s, campaign: (p.get('utm_campaign') || '').replace(/[-_+]+/g, ' ').trim() } : null;
  } catch { return null; }
}

async function report(q, since) {
  // One row per visitor: the first visit that names a source decides where they came from.
  const visitors = (await q(`SELECT visitor_id, max(contact_id) AS contact_id, max(created_at) AS last,
      bool_or(title LIKE '%: Started the video%') AS video,
      (array_agg(title ORDER BY created_at) FILTER (WHERE title LIKE '%(from %)'))[1] AS from_title,
      (array_agg(url ORDER BY created_at) FILTER (WHERE url LIKE '%utm_source=%'))[1] AS from_url
    FROM visits
    WHERE created_at >= $1 AND visitor_id NOT LIKE 'id:%'          -- "id:" rows are SmartPiXL records, not page views
      AND url NOT LIKE '%responsivesiteeditor.com%'                -- previews inside the site editor
      AND url NOT LIKE '%lp_event=diagnostic%'                     -- setup check
    GROUP BY visitor_id`, [since])).rows;
  const leads = (await q("SELECT contact_id, source, created_at FROM leads WHERE kind='form' AND created_at >= $1 ORDER BY created_at", [since])).rows;

  const rows = new Map(), byContact = new Map();
  const row = o => {
    const key = `${o.source}\n${o.campaign}`;
    if (!rows.has(key)) rows.set(key, { source: o.source, campaign: o.campaign, visitors: 0, video: 0, leads: 0, last: null });
    return rows.get(key);
  };
  const touch = (r, at) => { if (!r.last || at > r.last) r.last = at; };
  for (const v of visitors) {
    const o = parse(v.from_title) || fromUrl(v.from_url) || { source: DIRECT, campaign: '' };
    if (v.contact_id && (!byContact.has(v.contact_id) || byContact.get(v.contact_id).source === DIRECT)) byContact.set(v.contact_id, o);
    if (isTest(o.source)) continue;
    const r = row(o); r.visitors++; if (v.video) r.video++; touch(r, v.last);
  }
  const counted = new Set(); // each person is one lead, however many forms they send
  for (const l of leads) {
    if (counted.has(l.contact_id)) continue;
    const o = parse(l.source) || byContact.get(l.contact_id) || { source: DIRECT, campaign: '' };
    if (isTest(o.source) || /\/ test$/i.test(l.source)) continue;
    counted.add(l.contact_id);
    const r = row(o); r.leads++; touch(r, l.created_at);
  }

  const groups = new Map();
  for (const r of rows.values()) {
    if (!groups.has(r.source)) groups.set(r.source, { source: r.source, visitors: 0, video: 0, leads: 0, last: null, campaigns: [] });
    const g = groups.get(r.source);
    g.visitors += r.visitors; g.video += r.video; g.leads += r.leads; touch(g, r.last);
    if (r.campaign) g.campaigns.push({ name: r.campaign, visitors: r.visitors, video: r.video, leads: r.leads, last: r.last });
  }
  const order = (a, b) => b.visitors - a.visitors || b.leads - a.leads;
  const sources = [...groups.values()].sort((a, b) => (a.source === DIRECT) - (b.source === DIRECT) || order(a, b));
  sources.forEach(g => g.campaigns.sort(order));
  const sum = k => sources.reduce((n, g) => n + g[k], 0);
  return { sources, totals: { visitors: sum('visitors'), video: sum('video'), leads: sum('leads') } };
}
module.exports = { report, parse, fromUrl, isTest };
