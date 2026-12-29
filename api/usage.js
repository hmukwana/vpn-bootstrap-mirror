const TARGET = 'https://vpn-mirror.flarislabs.com/usage';
const FIRESTORE_PROJECT = 'flaris-vpn';
const FIRESTORE_API_KEY = 'AIzaSyCjpAIbuqBib3AC4-XUeMgCXMmaFZVIb9w';
const DOCS_URL = `https://firestore.googleapis.com/v1/projects/${FIRESTORE_PROJECT}/databases/(default)/documents`;
const GLOBAL_URL = `${DOCS_URL}/usage_stats/global?key=${FIRESTORE_API_KEY}`;
const INSTALL_ID = /^[A-Za-z0-9_-]{8,64}$/;

async function readFirestoreGlobal() {
  const response = await fetch(GLOBAL_URL, { cache: 'no-store' });
  if (!response.ok) throw new Error(`firestore global ${response.status}`);
  const doc = await response.json();
  const fields = doc.fields || {};
  return {
    total_bytes: Number(fields.total_bytes?.integerValue || 0),
    users: Number(fields.users?.integerValue || 0),
    updated_at: Number(fields.updated_at?.integerValue || 0),
  };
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
    signal: AbortSignal.timeout ? AbortSignal.timeout(2500) : undefined,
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

    try {
      const upstream = await proxyVps('POST', `${TARGET}/sync`, body);
      if (upstream.ok) {
        res.status(upstream.status);
        res.setHeader('Content-Type', upstream.contentType);
        res.send(upstream.text);
        return;
      }
    } catch (_) {}

    const firestore = validPayload
      ? await writeFirestoreUsage(
          parsed.install_id,
          parsed.total_bytes,
        ).catch(() => null)
      : null;

    if (validPayload && firestore && firestore.ok) {
      let global = { total_bytes: 0, users: 0, updated_at: 0 };
      try {
        global = await readFirestoreGlobal();
      } catch (_) {}
      res.status(200).json({
        your_total_bytes: parsed.total_bytes,
        total_bytes: Math.max(global.total_bytes, parsed.total_bytes),
        users: Math.max(global.users, 1),
        updated_at: Math.max(global.updated_at, Date.now()),
      });
      return;
    }

    res.status(502).json({ error: 'mirror_unreachable' });
    return;
  }

  res.status(405).json({ error: 'method_not_allowed' });
};
