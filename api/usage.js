const TARGET = 'https://vpn-mirror.flarislabs.com/usage';
const FIRESTORE_PROJECT = 'flaris-vpn';
const FIRESTORE_API_KEY = 'AIzaSyCjpAIbuqBib3AC4-XUeMgCXMmaFZVIb9w';
const DOCS_URL = `https://firestore.googleapis.com/v1/projects/${FIRESTORE_PROJECT}/databases/(default)/documents`;
const GLOBAL_URL = `${DOCS_URL}/usage_stats/global?key=${FIRESTORE_API_KEY}`;
const INSTALL_ID = /^[A-Za-z0-9_-]{8,64}$/;

function parseFirestoreGlobal(doc) {
  const fields = doc.fields || {};
  return {
    total_bytes: Number(fields.total_bytes?.integerValue || 0),
    users: Number(fields.users?.integerValue || 0),
    updated_at: Number(fields.updated_at?.integerValue || 0),
  };
}

async function readFirestoreAggregate() {
  let total = 0;
  let users = 0;
  let updated = 0;
  let token = null;
  for (let page = 0; page < 100; page++) {
    const url =
      `${DOCS_URL}/usage?key=${FIRESTORE_API_KEY}&pageSize=300` +
      (token ? `&pageToken=${encodeURIComponent(token)}` : '');
    const response = await fetch(url, { cache: 'no-store' });
    if (!response.ok) throw new Error(`firestore list ${response.status}`);
    const data = await response.json();
    for (const doc of data.documents || []) {
      const fields = doc.fields || {};
      const bytes = Number(fields.total_bytes?.integerValue || 0);
      const when = Number(fields.updated_at?.integerValue || 0);
      if (Number.isFinite(bytes) && bytes >= 0) total += bytes;
      if (Number.isFinite(when) && when > updated) updated = when;
      users += 1;
    }
    token = data.nextPageToken;
    if (!token) break;
  }
  return { total_bytes: total, users, updated_at: updated };
}

async function readFirestoreGlobal() {
  try {
    const aggregate = await readFirestoreAggregate();
    if (aggregate.users > 0) return aggregate;
  } catch (_) {}
  const response = await fetch(GLOBAL_URL, { cache: 'no-store' });
  if (!response.ok) throw new Error(`firestore global ${response.status}`);
  return parseFirestoreGlobal(await response.json());
}

async function writeFirestoreUsage(installId, totalBytes) {
  if (typeof installId !== 'string' || !INSTALL_ID.test(installId)) return null;
  if (!Number.isInteger(totalBytes) || totalBytes < 0 || totalBytes > 1e15) {
    return null;
  }
  const url = `${DOCS_URL}/usage/${encodeURIComponent(installId)}?key=${FIRESTORE_API_KEY}`;
  const response = await fetch(url, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    cache: 'no-store',
    body: JSON.stringify({
      fields: {
        total_bytes: { integerValue: String(totalBytes) },
        updated_at: { integerValue: String(Date.now()) },
      },
    }),
  });
  const text = await response.text();
  if (response.ok) return { ok: true, status: response.status, text };
  if (response.status === 403) {
    try {
      const check = await fetch(url, { cache: 'no-store' });
      if (check.ok) {
        const doc = await check.json();
        const stored = Number(doc.fields?.total_bytes?.integerValue || 0);
        if (stored >= totalBytes) {
          return { ok: true, status: 200, text: '{"already_stored":true}' };
        }
      }
    } catch (_) {}
  }
  return { ok: false, status: response.status, text };
}

function requestBody(req) {
  if (typeof req.body === 'string') return req.body;
  if (Buffer.isBuffer(req.body)) return req.body.toString('utf8');
  return JSON.stringify(req.body ?? {});
}

async function proxyVps(method, url, body) {
  const init = {
    method,
    headers: { 'Content-Type': 'application/json' },
    cache: 'no-store',
  };
  if (method === 'POST') init.body = body;
  const upstream = await fetch(url, init);
  return {
    ok: upstream.ok,
    status: upstream.status,
    contentType:
      upstream.headers.get('content-type') || 'application/json',
    text: await upstream.text(),
  };
}

function cors(res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
  res.setHeader('Cache-Control', 'no-store');
}

module.exports = async (req, res) => {
  cors(res);
  if (req.method === 'OPTIONS') {
    res.status(204).end();
    return;
  }

  const sync = req.query.action === 'sync';

  if (req.method === 'GET') {
    try {
      const upstream = await proxyVps('GET', TARGET);
      if (upstream.ok) {
        res.status(upstream.status);
        res.setHeader('Content-Type', upstream.contentType);
        res.send(upstream.text);
        return;
      }
    } catch (_) {}
    try {
      res.status(200).json(await readFirestoreGlobal());
    } catch (_) {
      res.status(502).json({ error: 'mirror_unreachable' });
    }
    return;
  }

  if (req.method === 'POST' && sync) {
    const body = requestBody(req);
    let parsed = null;
    try {
      parsed = JSON.parse(body);
    } catch (_) {}
    const validPayload =
      parsed &&
      typeof parsed === 'object' &&
      typeof parsed.install_id === 'string' &&
      INSTALL_ID.test(parsed.install_id) &&
      Number.isInteger(parsed.total_bytes) &&
      parsed.total_bytes >= 0 &&
      parsed.total_bytes <= 1e15;

    const [upstream, firestore] = await Promise.all([
      proxyVps('POST', `${TARGET}/sync`, body).catch(() => null),
      writeFirestoreUsage(
        parsed?.install_id,
        parsed?.total_bytes,
      ).catch(() => null),
    ]);

    if (upstream && upstream.ok) {
      res.status(upstream.status);
      res.setHeader('Content-Type', upstream.contentType);
      res.send(upstream.text);
      return;
    }

    if (validPayload && firestore && firestore.ok) {
      let global = { total_bytes: 0, users: 0, updated_at: 0 };
      try {
        global = await readFirestoreGlobal();
      } catch (_) {}
      res.status(200).json({
        your_total_bytes: parsed.total_bytes,
        total_bytes: global.total_bytes,
        users: global.users,
        updated_at: Math.max(global.updated_at, Date.now()),
      });
      return;
    }

    if (upstream) {
      res.status(upstream.status);
      res.setHeader('Content-Type', upstream.contentType);
      res.send(upstream.text);
      return;
    }
    res.status(502).json({ error: 'mirror_unreachable' });
    return;
  }

  res.status(405).json({ error: 'method_not_allowed' });
};
