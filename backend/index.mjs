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
import { createHash, randomUUID, timingSafeEqual } from 'node:crypto';
import webpush from 'web-push';

const db = DynamoDBDocumentClient.from(new DynamoDBClient({}));
const TABLE = process.env.TABLE;
const FEED = ['live', 'cmd', 'prefs'];
const DOCS = ['live', 'cmd', 'prefs', 'scorer', 'library', 'matches', 'ping'];
const PRIVATE = ['scorer', 'library', 'matches'];
const MATCH_RE = /^m-[a-z0-9]{6,16}$/;   // one doc per match, private like scorer
const CODE_RE = /^[a-z0-9]{6,32}$/;
const MAX_BODY = 350_000, MAX_DOC = 390_000;

const res = (statusCode, body) => ({
  statusCode,
  headers: { 'content-type': 'application/json', 'cache-control': 'no-store' },
  body: body === undefined ? '' : JSON.stringify(body),
});
const sha = s => createHash('sha256').update(s).digest('hex');
const same = (a, b) => a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b));
const bodyOf = e => (e.isBase64Encoded ? Buffer.from(e.body || '', 'base64').toString('utf8') : e.body || '');

function setPath(root, parts, data) {
  if (!parts.length) return data;
  root = root && typeof root === 'object' ? root : {};
  let o = root;
  for (const k of parts.slice(0, -1)) { if (!o[k] || typeof o[k] !== 'object') o[k] = {}; o = o[k]; }
  const last = parts[parts.length - 1];
  if (data === null) delete o[last]; else o[last] = data;
  return root;
}
const getPath = (o, parts) => parts.reduce((v, k) => (v == null ? null : v[k] ?? null), o ?? null);

const getItem = async (pk, sk) => (await db.send(new GetCommand({ TableName: TABLE, Key: { pk, sk } }))).Item;
const parseDoc = it => (it && it.doc ? JSON.parse(it.doc) : null);

async function keyOk(pk, key, claim) {
  if (!key || key.length < 16) return false;
  const h = sha(key), meta = await getItem(pk, 'meta');
  if (meta && meta.keyHash) return same(meta.keyHash, h);
  if (!claim) return false;
  try {
    await db.send(new UpdateCommand({
      TableName: TABLE, Key: { pk, sk: 'meta' },
      UpdateExpression: 'SET keyHash = :h, created = if_not_exists(created, :now)',
      ConditionExpression: 'attribute_not_exists(keyHash)',
      ExpressionAttributeValues: { ':h': h, ':now': Date.now() },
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
    if (json.length > MAX_DOC) { const err = new Error('too big'); err.status = 413; throw err; }
    try {
      await db.send(new PutCommand({
        TableName: TABLE, Item: { pk, sk: top, doc: json, v: v + 1, updated: Date.now() },
        ConditionExpression: 'attribute_not_exists(v) OR v = :v', ExpressionAttributeValues: { ':v': v },
      }));
      break;
    } catch (e) { if (e.name !== 'ConditionalCheckFailedException' || attempt === 4) throw e; }
  }
  if (FEED.includes(top)) {
    const setupChanged = top === 'live' && (!sub.length || sub[0] === 'setup');
    await db.send(new UpdateCommand({
      TableName: TABLE, Key: { pk, sk: 'meta' },
      UpdateExpression: `ADD rev :one, r_${top} :one${setupChanged ? ', r_setup :one' : ''}`,
      ExpressionAttributeValues: { ':one': 1 },
    }));
  }
  return doc;
}

/* ── web push alerts ── */
const PUSH_HOSTS = /^(web\.push\.apple\.com|fcm\.googleapis\.com|updates\.push\.services\.mozilla\.com|[a-z0-9.-]+\.notify\.windows\.com|[a-z0-9.-]+\.push\.apple\.com)$/i;
const PUSH_TYPES = ['wkts', 'sixes', 'fours', 'miles', 'result'];
let vapidReady = false;
function vapid() {
  if (!vapidReady && process.env.VAPID_PUBLIC && process.env.VAPID_PRIVATE) {
    webpush.setVapidDetails(process.env.PUSH_SUBJECT || 'https://jamiejermain.github.io/cricket-overlay/', process.env.VAPID_PUBLIC, process.env.VAPID_PRIVATE);
    vapidReady = true;
  }
  return vapidReady;
}
async function subscribe(pk, event) {
  let body; try { body = JSON.parse(bodyOf(event) || '{}'); } catch (e) { return res(400, { error: 'bad JSON' }); }
  const sub = body.sub || {}, endpoint = String(sub.endpoint || body.endpoint || '');
  let host = ''; try { const u = new URL(endpoint); if (u.protocol === 'https:') host = u.hostname; } catch (e) {}
  if (!PUSH_HOSTS.test(host)) return res(400, { error: 'not a push service' });
  const sk = `push#${sha(endpoint).slice(0, 32)}`;
  if (body.off) { await db.send(new DeleteCommand({ TableName: TABLE, Key: { pk, sk } })); return res(200, { ok: true, off: true }); }
  if (!sub.keys || !sub.keys.p256dh || !sub.keys.auth) return res(400, { error: 'missing keys' });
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
  } while (start && subs.length < 2000);
  await Promise.all(subs.map(async it => {
    const want = msgs.filter(m => !it.prefs || it.prefs[m.type] !== false); if (!want.length) return;
    let sub; try { sub = JSON.parse(it.sub); } catch (e) { return; }
    for (const m of want) {
      try { await webpush.sendNotification(sub, JSON.stringify({ ...m, ch: code, tag: `${code}-${key}-${m.type}` }), { TTL: 900, urgency: 'high' }); }
      catch (e) {
        if (e.statusCode === 404 || e.statusCode === 410) { await db.send(new DeleteCommand({ TableName: TABLE, Key: { pk, sk: it.sk } })); return; }
        console.error('push failed', e.statusCode || e.message);
      }
    }
  }));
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
  const raw = bodyOf(event).slice(0, MAX_BODY);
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

export const handler = async event => {
  const route = event.routeKey, p = event.pathParameters || {};
  try {
    if (route === 'GET /health') return res(200, { ok: true });
    if (route === 'POST /playhq/{secret}') return await playhq(event, p.secret);
    if (route === 'GET /push/key') return res(200, { key: process.env.VAPID_PUBLIC || '' });
    const code = String(p.code || '').toLowerCase();
    if (!CODE_RE.test(code)) return res(400, { error: 'bad channel code' });
    const pk = `ch#${code}`;
    if (route === 'GET /ch/{code}/feed') return await feed(pk, event.queryStringParameters || {});
    if (route === 'POST /ch/{code}/push') return await subscribe(pk, event);

    const parts = String(p.path || '').split('/').filter(Boolean), top = parts[0];
    if (!DOCS.includes(top) && !MATCH_RE.test(top)) return res(404, { error: 'unknown document' });
    const key = (event.headers || {})['x-scorer-key'] || '';

    if (route === 'GET /ch/{code}/doc/{path+}') {
      if ((PRIVATE.includes(top) || MATCH_RE.test(top)) && !(await keyOk(pk, key, false))) return res(403, { error: 'scorer key needed' });
      return res(200, getPath(parseDoc(await getItem(pk, top)), parts.slice(1)));
    }
    if (route === 'PUT /ch/{code}/doc/{path+}') {
      if (!key || key.length < 16) return res(401, { error: 'scorer key needed' });
      if (!(await keyOk(pk, key, true))) return res(403, { error: 'this channel belongs to another scorer' });
      const raw = bodyOf(event);
      if (raw.length > MAX_BODY) return res(413, { error: 'too big' });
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
