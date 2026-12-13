// ─────────────────────────────────────────────────────────────
//  cricket-live API (AWS Lambda, Node 20)
//
//  GET  /health
//  GET  /ch/{code}/feed?rev=N&srev=M   what the overlay polls: live + cmd + prefs
//                                      (204 if nothing changed since rev N;
//                                       setup only included when it changed since M)
//  GET  /ch/{code}/doc/{path+}         read a doc (scorer/library/matches/m-* need the scorer key)
//  PUT  /ch/{code}/doc/{path+}         write a doc or a path inside it (needs the scorer key)
//  POST /playhq/{secret}               PlayHQ webhook receiver (stores raw events for now)
//  GET  /push/key                      the public key browsers need to subscribe to alerts
//  POST /ch/{code}/push                { sub, prefs } subscribe to alerts for a channel ({ endpoint, off:true } stops them)
//                                      Alerts go out when /live gets a ball that's a wicket, boundary or milestone,
//                                      or the end of an innings. Stored as sk = push#<hash of endpoint>.
//
//  POST /auth/start   { email }                 email a sign-in link + 6-digit code (always answers ok)
//  POST /auth/finish  { token } | { email, code } → { session, email, ch, key }
//  GET  /me                                       (x-session) → { email, ch, key }
//  POST /me/link      { ch, key, replace? }       make this channel the account's (needs its scorer key)
//  POST /me/signout                               end this device's session
//  POST /me/delete                                delete the account, its sessions, and its channel's data
//
//  Accounts: a person signs in with their email and gets their channel – matches, saved teams and players –
//  on any device, without ever handling the channel code or scorer key. The account holds the channel's key,
//  encrypted with AUTH_SECRET, and hands it to the person's signed-in devices.
//    pk = "user#<uid>" (uid = hash of the email): sk = acct | signin | sess#<hash of session secret>
//    session token = "<uid>.<secret>"; sign-in link token = "<uid>.<secret>" too (single use, 15 minutes)
//
//  A channel is claimed by the first scorer key that writes to it;
//  after that only that key can write. Everything on the stream is public to read.
//
//  DynamoDB (single table): pk = "ch#<code>", sk = live | cmd | prefs | scorer | library | matches | m-<matchId> | ping | meta
//    m-<matchId> = one saved match (setup + every ball), matches = { <matchId>: summary } – so old matches are kept
//    meta = { keyHash, rev, r_live, r_cmd, r_prefs, r_setup }
//  PlayHQ raw events: pk = "playhq#raw", sk = "<iso time>#<uuid>", ttl = 30 days
// ─────────────────────────────────────────────────────────────
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient, GetCommand, PutCommand, UpdateCommand, BatchGetCommand, QueryCommand, DeleteCommand } from '@aws-sdk/lib-dynamodb';
import { createHash, randomUUID, timingSafeEqual, randomInt, randomBytes, createCipheriv, createDecipheriv } from 'node:crypto';
import { SESv2Client, SendEmailCommand } from '@aws-sdk/client-sesv2';
import webpush from 'web-push';
import { gunzipSync } from 'node:zlib';

const db = DynamoDBDocumentClient.from(new DynamoDBClient({}));
const TABLE = process.env.TABLE;
const FEED = ['live', 'cmd', 'prefs'];
const DOCS = ['live', 'cmd', 'prefs', 'scorer', 'library', 'matches', 'ping'];
const PRIVATE = ['scorer', 'library', 'matches'];
const MATCH_RE = /^m-[a-z0-9]{6,16}$/;   // one doc per match, private like scorer
const CODE_RE = /^[a-z0-9]{6,32}$/;
const MAX_BODY = 350_000, MAX_DOC = 380_000;   // bytes, not characters: DynamoDB's 400 KB item limit is in bytes
// A scorer key as the scorer app makes them (rid(24)). Anything shorter or odder is refused, not claimed.
const KEY_RE = /^[a-z0-9]{24,64}$/;
// Document sub-paths (live/tick, scorer/actions, matches/<id>): plain names only. "__proto__", "constructor"
// and "prototype" would walk into JavaScript's shared object template and change every channel this Lambda
// serves; "length" on an array can make JSON.stringify run to the timeout. Never let any of them through.
const SEG_RE = /^[A-Za-z0-9_-]{1,40}$/, BAD_SEG = new Set(['__proto__', 'constructor', 'prototype', 'length']);
const okPath = sub => sub.length <= 6 && sub.every(k => SEG_RE.test(k) && !BAD_SEG.has(k));
// Channel data is kept for a season, then expires (DynamoDB TTL). Every write pushes it out again, so a
// channel in use never expires; meta outlives its docs so an expired channel can't be re-claimed with old data in it.
const KEEP_DAYS = 400, ttlAt = (extraDays = 0) => Math.floor(Date.now() / 1000) + (KEEP_DAYS + extraDays) * 86400;
const MAX_SUBS = 500;   // alert subscriptions per channel

const res = (statusCode, body) => ({
  statusCode,
  headers: { 'content-type': 'application/json', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' },
  body: body === undefined ? '' : JSON.stringify(body),
});
const sha = s => createHash('sha256').update(s).digest('hex');
const same = (a, b) => a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b));
const bodyOf = e => (e.isBase64Encoded ? Buffer.from(e.body || '', 'base64').toString('utf8') : e.body || '');

function setPath(root, parts, data) {
  if (!parts.length) return data;
  root = root && typeof root === 'object' ? root : {};
  let o = root;
  for (const k of parts.slice(0, -1)) { if (!Object.hasOwn(o, k) || !o[k] || typeof o[k] !== 'object') o[k] = {}; o = o[k]; }
  const last = parts[parts.length - 1];
  if (data === null) delete o[last]; else o[last] = data;
  return root;
}
const getPath = (o, parts) => parts.reduce((v, k) => (v == null || typeof v !== 'object' || !Object.hasOwn(v, k) ? null : v[k] ?? null), o ?? null);

const getItem = async (pk, sk) => (await db.send(new GetCommand({ TableName: TABLE, Key: { pk, sk } }))).Item;
const parseDoc = it => (it && it.doc ? JSON.parse(it.doc) : null);

async function keyOk(pk, key, claim) {
  if (!KEY_RE.test(key || '')) return false;
  const h = sha(key), meta = await getItem(pk, 'meta');
  if (meta && meta.keyHash) return same(meta.keyHash, h);
  if (!claim) return false;
  try {
    await db.send(new UpdateCommand({
      TableName: TABLE, Key: { pk, sk: 'meta' },
      UpdateExpression: 'SET keyHash = :h, created = if_not_exists(created, :now), #t = :ttl',
      ConditionExpression: 'attribute_not_exists(keyHash)',
      ExpressionAttributeNames: { '#t': 'ttl' },
      ExpressionAttributeValues: { ':h': h, ':now': Date.now(), ':ttl': ttlAt(30) },
    }));
    return true;
  } catch (e) {
    if (e.name !== 'ConditionalCheckFailedException') throw e;
    const again = await getItem(pk, 'meta');
    return !!(again && again.keyHash && same(again.keyHash, h));
  }
}

async function writePath(pk, top, sub, data) {
  let doc = null;
  for (let attempt = 0; attempt < 5; attempt++) {
    const it = await getItem(pk, top), v = (it && it.v) || 0;
    doc = sub.length ? setPath(parseDoc(it), sub, data) : data;
    const json = JSON.stringify(doc);
    if (Buffer.byteLength(json) > MAX_DOC) { const err = new Error('too big'); err.status = 413; throw err; }
    try {
      await db.send(new PutCommand({
        TableName: TABLE, Item: { pk, sk: top, doc: json, v: v + 1, updated: Date.now(), ttl: ttlAt() },
        ConditionExpression: 'attribute_not_exists(v) OR v = :v', ExpressionAttributeValues: { ':v': v },
      }));
      break;
    } catch (e) { if (e.name !== 'ConditionalCheckFailedException' || attempt === 4) throw e; }
  }
  const feedDoc = FEED.includes(top), setupChanged = top === 'live' && (!sub.length || sub[0] === 'setup');
  await db.send(new UpdateCommand({   // every write keeps the channel's meta alive at least as long as its docs
    TableName: TABLE, Key: { pk, sk: 'meta' },
    UpdateExpression: `SET #t = :ttl${feedDoc ? ` ADD rev :one, r_${top} :one${setupChanged ? ', r_setup :one' : ''}` : ''}`,
    ExpressionAttributeNames: { '#t': 'ttl' },
    ExpressionAttributeValues: { ':ttl': ttlAt(30), ...(feedDoc ? { ':one': 1 } : {}) },
  }));
  return doc;
}

/* ── web push alerts ── */
const PUSH_HOSTS = /^(web\.push\.apple\.com|fcm\.googleapis\.com|updates\.push\.services\.mozilla\.com|[a-z0-9.-]+\.notify\.windows\.com|[a-z0-9.-]+\.push\.apple\.com)$/i;
const PUSH_TYPES = ['wkts', 'sixes', 'fours', 'miles', 'result'];
let vapidReady = false;
function vapid() {
  if (!vapidReady && process.env.VAPID_PUBLIC && process.env.VAPID_PRIVATE) {
    webpush.setVapidDetails(process.env.PUSH_SUBJECT || 'https://cricketscores.co/', process.env.VAPID_PUBLIC, process.env.VAPID_PRIVATE);
    vapidReady = true;
  }
  return vapidReady;
}
// A browser push key as the Web Push spec makes them: base64url, p256dh a 65-byte P-256 point, auth 16 bytes.
const b64len = (s, n) => typeof s === 'string' && /^[A-Za-z0-9_-]+={0,2}$/.test(s) && Buffer.from(s, 'base64url').length === n;
async function subscribe(pk, event) {
  const rawBody = bodyOf(event); if (Buffer.byteLength(rawBody) > 4000) return res(413, { error: 'too big' });
  let body; try { body = JSON.parse(rawBody || '{}'); } catch (e) { return res(400, { error: 'bad JSON' }); }
  const sub = body.sub || {}, endpoint = String(sub.endpoint || body.endpoint || '');
  let host = ''; try { const u = new URL(endpoint); if (u.protocol === 'https:' && u.port === '' && endpoint.length <= 1024) host = u.hostname; } catch (e) {}
  if (!PUSH_HOSTS.test(host)) return res(400, { error: 'not a push service' });
  const sk = `push#${sha(endpoint).slice(0, 32)}`;
  if (body.off) { await db.send(new DeleteCommand({ TableName: TABLE, Key: { pk, sk } })); return res(200, { ok: true, off: true }); }
  if (!sub.keys || !b64len(sub.keys.p256dh, 65) || !b64len(sub.keys.auth, 16)) return res(400, { error: 'bad keys' });
  if (!(await getItem(pk, 'meta'))) return res(404, { error: 'no such channel' });   // only channels someone actually scores
  const n = await db.send(new QueryCommand({ TableName: TABLE, Select: 'COUNT', KeyConditionExpression: 'pk = :pk AND begins_with(sk, :p)',
    ExpressionAttributeValues: { ':pk': pk, ':p': 'push#' } }));
  if ((n.Count || 0) >= MAX_SUBS && !(await getItem(pk, sk))) return res(429, { error: 'too many alert subscriptions on this channel' });
  const prefs = Object.fromEntries(PUSH_TYPES.map(k => [k, !body.prefs || body.prefs[k] !== false]));
  await db.send(new PutCommand({ TableName: TABLE, Item: { pk, sk, sub: JSON.stringify({ endpoint, keys: { p256dh: String(sub.keys.p256dh), auth: String(sub.keys.auth) } }),
    prefs, created: Date.now(), ttl: Math.floor(Date.now() / 1000) + 180 * 86400 } }));
  return res(200, { ok: true, prefs });
}
const ovs = b => `${Math.floor(b / 6)}.${b % 6}`;
// What's worth an alert in this ball (from the tick's event, which the scorer and the relay both send).
function alertsFor(doc) {
  const tick = doc && doc.tick, ev = tick && tick.event, setup = doc && doc.setup, st = tick && tick.state;
  if (!ev || ev.kind !== 'ball' || !setup || !st || !Array.isArray(st.innings)) return [];
  if (Date.now() - (tick.at || 0) > 120000) return [];   // old news (e.g. a backup being loaded)
  const T = setup.teams || {}, inn = st.innings[Math.min(st.current || 0, st.innings.length - 1)] || {}, bat = T[inn.bat] || {}, bowl = T[inn.bowl] || {};
  const nm = t => t.short || t.name || '';
  const score = `${nm(bat)} ${inn.runs}-${inn.wkts} (${ovs(inn.legal || 0)})`, b = ev.batter || {}, out = [];
  if (ev.wicket) { const w = ev.wicket.batter || {};
    out.push({ type: 'wkts', title: `WICKET! · ${score}`, body: `${w.name || ''} ${ev.wicket.text || ''}${w.runs != null ? ` · ${w.runs} (${w.balls})` : ''}`.trim() }); }
  else if (ev.boundary === 6) out.push({ type: 'sixes', title: `SIX! · ${score}`, body: `${b.name || ''} ${b.runs}* (${b.balls})` });
  else if (ev.boundary === 4) out.push({ type: 'fours', title: `FOUR · ${score}`, body: `${b.name || ''} ${b.runs}* (${b.balls})` });
  const before = (b.runs || 0) - (ev.credited || 0);
  for (const ms of [100, 50]) if (b.name && before < ms && b.runs >= ms) { out.push({ type: 'miles', title: `${ms === 100 ? 'CENTURY' : 'FIFTY'}! · ${b.name}`, body: `${b.runs}${ev.wicket ? '' : '*'} (${b.balls}) · ${score}` }); break; }
  if (ev.inningsComplete) {
    if (st.status === 'complete') out.push({ type: 'result', title: `RESULT · ${nm(T.home)} v ${nm(T.away)}`, body: st.result || st.innings.map(i => `${nm(T[i.bat] || {})} ${i.runs}-${i.wkts}`).join(' · ') });
    else out.push({ type: 'result', title: `INNINGS BREAK · ${bat.name || ''} ${inn.runs}-${inn.wkts}`, body: `${bowl.name || ''} need ${(inn.runs || 0) + 1} to win` });
  }
  return out;
}
async function notify(code, pk, doc) {
  const msgs = alertsFor(doc); if (!msgs.length || !vapid()) return;
  const key = `${doc.setup.id}:${doc.tick.event.seq}`;
  try {   // once per ball, even if it's written twice
    await db.send(new UpdateCommand({ TableName: TABLE, Key: { pk, sk: 'meta' }, UpdateExpression: 'SET push_last = :k',
      ConditionExpression: 'attribute_not_exists(push_last) OR push_last <> :k', ExpressionAttributeValues: { ':k': key } }));
  } catch (e) { if (e.name === 'ConditionalCheckFailedException') return; throw e; }
  const subs = [];
  let start;
  do {
    const r = await db.send(new QueryCommand({ TableName: TABLE, KeyConditionExpression: 'pk = :pk AND begins_with(sk, :p)',
      ExpressionAttributeValues: { ':pk': pk, ':p': 'push#' }, ExclusiveStartKey: start }));
    subs.push(...(r.Items || [])); start = r.LastEvaluatedKey;
  } while (start && subs.length < MAX_SUBS);
  // A few at a time, not all at once: this runs inside the scorer's write, which must stay quick.
  const queue = subs.slice(0, MAX_SUBS);
  const one = async it => {
    const want = msgs.filter(m => !it.prefs || it.prefs[m.type] !== false); if (!want.length) return;
    let sub; try { sub = JSON.parse(it.sub); } catch (e) { return; }
    for (const m of want) {
      try { await webpush.sendNotification(sub, JSON.stringify({ ...m, ch: code, tag: `${code}-${key}-${m.type}` }), { TTL: 900, urgency: 'high' }); }
      catch (e) {
        // Gone (404/410) or refused for good (other 4xx, or a malformed subscription): stop sending to it.
        if (!e.statusCode || (e.statusCode >= 400 && e.statusCode < 500 && e.statusCode !== 429)) { await db.send(new DeleteCommand({ TableName: TABLE, Key: { pk, sk: it.sk } })).catch(() => {}); return; }
        console.error('push failed', e.statusCode);
      }
    }
  };
  await Promise.all(Array.from({ length: 20 }, async () => { while (queue.length) await one(queue.shift()); }));
}

/* Reset the scorer key: for when a private link has been shared too widely or a device is lost. Only the
   current key can do it, and the swap is one conditional write, so two resets at once can't both win.
   The new key is made here, in the same form as the app's (so KEY_RE accepts it). Old links stop working. */
const KEY_ABC = 'abcdefghjkmnpqrstuvwxyz23456789';
async function rotateKey(pk, cur) {
  if (!KEY_RE.test(cur)) return res(401, { error: 'scorer key needed' });
  const { randomInt } = await import('node:crypto');
  const next = Array.from({ length: 32 }, () => KEY_ABC[randomInt(KEY_ABC.length)]).join('');
  try {
    await db.send(new UpdateCommand({ TableName: TABLE, Key: { pk, sk: 'meta' },
      UpdateExpression: 'SET keyHash = :n, keyRotated = :now', ConditionExpression: 'keyHash = :o',
      ExpressionAttributeValues: { ':n': sha(next), ':o': sha(cur), ':now': Date.now() } }));
  } catch (e) { if (e.name === 'ConditionalCheckFailedException') return res(403, { error: 'wrong key' }); throw e; }
  // The account that owns this channel gets the new key too, so its other devices pick it up when they next sign in.
  const meta = await getItem(pk, 'meta');
  if (meta && meta.owner) await db.send(new UpdateCommand({ TableName: TABLE, Key: { pk: `user#${meta.owner}`, sk: 'acct' },
    UpdateExpression: 'SET keyBox = :k', ConditionExpression: 'ch = :c', ExpressionAttributeValues: { ':k': seal(next), ':c': pk.slice(3) } })).catch(() => {});
  return res(200, { key: next });
}

/* ── accounts: email sign-in ── */
const ses = new SESv2Client({});
const SITE = process.env.SITE || 'https://cricketscores.co';
const EMAIL_RE = /^[^\s@<>"',;]{1,64}@[a-z0-9.-]{1,180}\.[a-z]{2,24}$/;
const TOKEN_RE = /^[0-9a-f]{32}\.[a-z0-9]{32}$/;
const SIGNIN_MS = 15 * 60_000, SENDS_PER_HOUR = 5, CODE_TRIES = 5, SESSION_DAYS = 400;
const secret = n => Array.from({ length: n }, () => KEY_ABC[randomInt(KEY_ABC.length)]).join('');
const uidOf = email => sha('uid:' + email).slice(0, 32);
const normEmail = e => String(e || '').trim().toLowerCase();
const epoch = days => Math.floor(Date.now() / 1000) + days * 86400;
// The channel key is kept encrypted, so a copy of the table alone doesn't hand out anyone's scorer key.
const encKey = () => createHash('sha256').update('acct-key:' + process.env.AUTH_SECRET).digest();
function seal(text) {
  const iv = randomBytes(12), c = createCipheriv('aes-256-gcm', encKey(), iv), ct = Buffer.concat([c.update(text, 'utf8'), c.final()]);
  return [iv, c.getAuthTag(), ct].map(b => b.toString('base64url')).join('.');
}
function unseal(box) {
  try { const [iv, tag, ct] = String(box).split('.').map(x => Buffer.from(x, 'base64url'));
    const d = createDecipheriv('aes-256-gcm', encKey(), iv); d.setAuthTag(tag); return Buffer.concat([d.update(ct), d.final()]).toString('utf8'); }
  catch (e) { return ''; }
}
const jsonBody = e => { const raw = bodyOf(e); if (Buffer.byteLength(raw) > 4000) { const err = new Error('too big'); err.status = 413; throw err; } return JSON.parse(raw || '{}') || {}; };
const account = acct => ({ email: acct.email, ch: acct.ch || null, key: acct.keyBox ? unseal(acct.keyBox) || null : null });

function signinEmail(link, code) {
  const text = `Sign in to cricketscores.co\n\nOpen this link on the device you're scoring on:\n${link}\n\nOr type this code: ${code}\n\n` +
    `The link and code work once, for 15 minutes. If you didn't ask to sign in, ignore this email – nothing happens.`;
  const html = `<div style="font-family:-apple-system,Segoe UI,Roboto,sans-serif;max-width:460px;margin:0 auto;padding:24px;color:#040C1B">
    <p style="font-size:20px;font-weight:800;margin:0 0 16px">cricketscores<span style="color:#809E08">.co</span></p>
    <p style="font-size:16px;margin:0 0 20px">Tap the button on the device you're scoring on, and your matches, teams and players are there.</p>
    <p style="margin:0 0 24px"><a href="${link}" style="display:inline-block;background:#040C1B;color:#D7F953;font-weight:700;font-size:16px;padding:14px 22px;border-radius:10px;text-decoration:none">Sign in to cricketscores.co</a></p>
    <p style="font-size:14px;color:#545F70;margin:0 0 6px">Or type this code:</p>
    <p style="font-size:30px;font-weight:800;letter-spacing:6px;margin:0 0 24px">${code}</p>
    <p style="font-size:13px;color:#545F70;margin:0">The link and code work once, for 15 minutes. If you didn't ask to sign in, ignore this email – nothing happens.</p></div>`;
  return { text, html };
}

// Always the same answer, whether or not the email has an account, so nobody can use this to check who's signed up.
async function signinStart(event) {
  if (!process.env.AUTH_SECRET) return res(503, { error: 'sign-in is not set up yet' });
  const email = normEmail(jsonBody(event).email);
  if (email.length > 254 || !EMAIL_RE.test(email)) return res(400, { error: 'that email address doesn\'t look right' });
  const uid = uidOf(email), pk = `user#${uid}`, now = Date.now();
  const prev = (await getItem(pk, 'signin')) || {};
  const recent = (prev.sends || []).filter(t => now - t < 3600_000);
  if (recent.length >= SENDS_PER_HOUR) return res(200, { ok: true });   // quietly: no mail bombing someone's inbox
  const tok = secret(32), code = String(randomInt(1_000_000)).padStart(6, '0');
  await db.send(new PutCommand({ TableName: TABLE, Item: { pk, sk: 'signin', email, tokHash: sha(tok), codeHash: sha(uid + code), tries: 0,
    exp: now + SIGNIN_MS, sends: [...recent, now], ttl: epoch(1) } }));
  const link = `${SITE}/score.html#signin=${uid}.${tok}`, m = signinEmail(link, code);
  await ses.send(new SendEmailCommand({
    FromEmailAddress: process.env.MAIL_FROM || 'cricketscores.co <signin@cricketscores.co>',
    Destination: { ToAddresses: [email] },
    Content: { Simple: { Subject: { Data: `Your cricketscores.co sign-in code: ${code}` }, Body: { Text: { Data: m.text }, Html: { Data: m.html } } } },
  }));
  return res(200, { ok: true });
}

async function signinFinish(event) {
  if (!process.env.AUTH_SECRET) return res(503, { error: 'sign-in is not set up yet' });
  const b = jsonBody(event), now = Date.now();
  let uid, check;
  if (b.token) {
    if (!TOKEN_RE.test(String(b.token))) return res(400, { error: 'expired' });
    const [u, tok] = String(b.token).split('.'); uid = u; check = it => same(it.tokHash, sha(tok));
  } else {
    const email = normEmail(b.email), code = String(b.code || '').replace(/\D/g, '');
    if (!EMAIL_RE.test(email) || code.length !== 6) return res(400, { error: 'wrong code' });
    uid = uidOf(email); check = it => same(it.codeHash, sha(uid + code));
  }
  const pk = `user#${uid}`, it = await getItem(pk, 'signin');
  if (!it || !it.tokHash || it.exp < now) return res(400, { error: 'expired' });
  if (!check(it)) {
    if (b.token) return res(400, { error: 'expired' });
    // Wrong code: count it, and after five the code is used up (a 6-digit code can't be guessed in five goes).
    const tries = (it.tries || 0) + 1;
    await db.send(new UpdateCommand({ TableName: TABLE, Key: { pk, sk: 'signin' },
      UpdateExpression: tries >= CODE_TRIES ? 'REMOVE tokHash, codeHash' : 'SET tries = :t', ...(tries >= CODE_TRIES ? {} : { ExpressionAttributeValues: { ':t': tries } }) }));
    return res(400, { error: tries >= CODE_TRIES ? 'expired' : 'wrong code' });
  }
  // Used once: whoever removes it first wins, so a link and its code can't both sign in.
  try {
    await db.send(new UpdateCommand({ TableName: TABLE, Key: { pk, sk: 'signin' }, UpdateExpression: 'REMOVE tokHash, codeHash',
      ConditionExpression: 'tokHash = :h', ExpressionAttributeValues: { ':h': it.tokHash } }));
  } catch (e) { if (e.name === 'ConditionalCheckFailedException') return res(400, { error: 'expired' }); throw e; }
  let acct = await getItem(pk, 'acct');
  if (!acct) { acct = { pk, sk: 'acct', email: it.email, created: now }; }
  acct.lastSignin = now; acct.ttl = epoch(SESSION_DAYS);
  await db.send(new PutCommand({ TableName: TABLE, Item: acct }));
  const sess = secret(32);
  await db.send(new PutCommand({ TableName: TABLE, Item: { pk, sk: `sess#${sha(sess)}`, created: now, ttl: epoch(SESSION_DAYS) } }));
  return res(200, { session: `${uid}.${sess}`, ...account(acct) });
}

async function sessionOf(event) {
  const t = String((event.headers || {})['x-session'] || '');
  if (!TOKEN_RE.test(t)) return null;
  const [uid, s] = t.split('.'), pk = `user#${uid}`, sk = `sess#${sha(s)}`;
  const it = await getItem(pk, sk); if (!it) return null;
  const acct = await getItem(pk, 'acct'); if (!acct) return null;
  return { pk, sk, acct };
}

async function me(event, action) {
  if (!process.env.AUTH_SECRET) return res(503, { error: 'sign-in is not set up yet' });
  const s = await sessionOf(event);
  if (!s) return res(401, { error: 'signed out' });
  const { pk, acct } = s;
  if (action === 'get') return res(200, account(acct));
  if (action === 'signout') { await db.send(new DeleteCommand({ TableName: TABLE, Key: { pk, sk: s.sk } })); return res(200, { ok: true }); }
  if (action === 'link') {
    const b = jsonBody(event), ch = String(b.ch || '').toLowerCase(), key = String(b.key || '');
    if (!CODE_RE.test(ch) || !KEY_RE.test(key)) return res(400, { error: 'bad channel' });
    if (acct.ch && acct.ch !== ch && !b.replace) return res(409, { error: 'account has a channel', ch: acct.ch });
    if (!(await keyOk(`ch#${ch}`, key, true))) return res(403, { error: 'wrong key' });
    await db.send(new UpdateCommand({ TableName: TABLE, Key: { pk, sk: 'acct' }, UpdateExpression: 'SET ch = :c, keyBox = :k',
      ExpressionAttributeValues: { ':c': ch, ':k': seal(key) } }));
    await db.send(new UpdateCommand({ TableName: TABLE, Key: { pk: `ch#${ch}`, sk: 'meta' }, UpdateExpression: 'SET #o = :u',
      ExpressionAttributeNames: { '#o': 'owner' }, ExpressionAttributeValues: { ':u': pk.slice(5) } }));
    return res(200, { ok: true, ch });
  }
  if (action === 'delete') {
    // Everything: the channel's matches, teams, players and alert sign-ups, then the account and its sessions.
    for (const p of [acct.ch ? `ch#${acct.ch}` : null, pk].filter(Boolean)) {
      let start;
      do {
        const r = await db.send(new QueryCommand({ TableName: TABLE, KeyConditionExpression: 'pk = :p', ExpressionAttributeValues: { ':p': p },
          ProjectionExpression: 'pk, sk', ExclusiveStartKey: start }));
        for (const it of r.Items || []) await db.send(new DeleteCommand({ TableName: TABLE, Key: { pk: it.pk, sk: it.sk } }));
        start = r.LastEvaluatedKey;
      } while (start);
    }
    return res(200, { ok: true });
  }
  return res(404, { error: 'not found' });
}

async function feed(pk, q) {
  const meta = (await getItem(pk, 'meta')) || {};
  const rev = meta.rev || 0;
  if (q.rev !== undefined && +q.rev === rev) return { statusCode: 204, headers: { 'cache-control': 'no-store' }, body: '' };
  const out = { rev, revs: { live: meta.r_live || 0, cmd: meta.r_cmd || 0, prefs: meta.r_prefs || 0, setup: meta.r_setup || 0 }, live: null, cmd: null, prefs: null };
  if (rev) {
    const r = await db.send(new BatchGetCommand({ RequestItems: { [TABLE]: { Keys: FEED.map(sk => ({ pk, sk })) } } }));
    for (const it of r.Responses[TABLE] || []) out[it.sk] = parseDoc(it);
    if (out.live && q.srev !== undefined && +q.srev === out.revs.setup) delete out.live.setup;   // client already has it
  }
  return res(200, out);
}

async function playhq(event, secret) {
  const expected = process.env.PLAYHQ_SECRET || '';
  if (!expected || !secret || !same(sha(secret), sha(expected))) return res(404, { error: 'not found' });
  const raw = Buffer.from(bodyOf(event)).subarray(0, MAX_BODY).toString('utf8');
  const h = event.headers || {};
  await db.send(new PutCommand({
    TableName: TABLE,
    Item: {
      pk: 'playhq#raw', sk: `${new Date().toISOString()}#${randomUUID()}`, body: raw,
      headers: JSON.stringify(Object.fromEntries(Object.entries(h).filter(([k]) => !/^(x-amzn|x-forwarded|cookie|authorization)/i.test(k)))),
      ttl: Math.floor(Date.now() / 1000) + 30 * 86400,
    },
  }));
  // TODO when PlayHQ access arrives: look up the channel linked to this game
  // (pk "playhq#game#<gameId>"), convert to { setup, tick: { state, event } } and write ch#<code>/live.
  return res(200, { ok: true });
}

// Player career pages (players.html). The stats name children, so they never go in the public repo:
// each group is stored here as one gzipped item per player under a long random code that only the
// people given the link know. Read-only: groups are written from the build script with the AWS CLI.
const PLAYERS_RE = /^[a-z0-9]{24,48}$/;
async function players(code) {
  if (!PLAYERS_RE.test(code)) return res(404, { error: 'not found' });
  const r = await db.send(new QueryCommand({ TableName: TABLE, KeyConditionExpression: 'pk = :p', ExpressionAttributeValues: { ':p': `players#${code}` } }));
  if (!(r.Items || []).length) return res(404, { error: 'not found' });
  const out = { players: {}, built: null };
  for (const it of r.Items) {
    const doc = JSON.parse(gunzipSync(Buffer.from(it.gz)).toString('utf8'));
    if (it.sk === 'meta') Object.assign(out, doc); else out.players[it.sk] = doc;
  }
  return res(200, out);
}

export const handler = async event => {
  const route = event.routeKey, p = event.pathParameters || {};
  try {
    if (route === 'GET /health') return res(200, { ok: true });
    if (route === 'POST /playhq/{secret}') return await playhq(event, p.secret);
    if (route === 'GET /push/key') return res(200, { key: process.env.VAPID_PUBLIC || '' });
    if (route === 'POST /auth/{action}') return p.action === 'start' ? await signinStart(event) : p.action === 'finish' ? await signinFinish(event) : res(404, { error: 'not found' });
    if (route === 'GET /me') return await me(event, 'get');
    if (route === 'GET /players/{code}') return await players(String(p.code || '').toLowerCase());
    if (route === 'POST /me/{action}') return ['link', 'signout', 'delete'].includes(p.action) ? await me(event, p.action) : res(404, { error: 'not found' });
    const code = String(p.code || '').toLowerCase();
    if (!CODE_RE.test(code)) return res(400, { error: 'bad channel code' });
    const pk = `ch#${code}`;
    if (route === 'GET /ch/{code}/feed') return await feed(pk, event.queryStringParameters || {});
    if (route === 'POST /ch/{code}/push') return await subscribe(pk, event);
    if (route === 'POST /ch/{code}/key') return await rotateKey(pk, (event.headers || {})['x-scorer-key'] || '');

    const parts = String(p.path || '').split('/').filter(Boolean), top = parts[0];
    if (!DOCS.includes(top) && !MATCH_RE.test(top)) return res(404, { error: 'unknown document' });
    if (!okPath(parts.slice(1))) return res(400, { error: 'bad path' });
    const key = (event.headers || {})['x-scorer-key'] || '';

    if (route === 'GET /ch/{code}/doc/{path+}') {
      if ((PRIVATE.includes(top) || MATCH_RE.test(top)) && !(await keyOk(pk, key, false))) return res(403, { error: 'scorer key needed' });
      return res(200, getPath(parseDoc(await getItem(pk, top)), parts.slice(1)));
    }
    if (route === 'PUT /ch/{code}/doc/{path+}') {
      if (!KEY_RE.test(key)) return res(401, { error: 'scorer key needed' });
      if (!(await keyOk(pk, key, true))) return res(403, { error: 'this channel belongs to another scorer' });
      const raw = bodyOf(event);
      if (Buffer.byteLength(raw) > MAX_BODY) return res(413, { error: 'too big' });
      const doc = await writePath(pk, top, parts.slice(1), JSON.parse(raw || 'null'));
      if (top === 'live' && (parts.length === 1 || parts[1] === 'tick')) {
        const full = parts.length === 1 ? doc : await getItem(pk, 'live').then(parseDoc);
        await notify(code, pk, full).catch(e => console.error('alerts', e));
      }
      return res(200, { ok: true });
    }
    return res(404, { error: 'not found' });
  } catch (e) {
    if (e.status) return res(e.status, { error: e.message });
    if (e instanceof SyntaxError) return res(400, { error: 'bad JSON' });
    console.error(e);
    return res(500, { error: 'server error' });
  }
};
