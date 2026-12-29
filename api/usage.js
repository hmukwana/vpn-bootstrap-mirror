const TARGET = 'https://vpn-mirror.flarislabs.com/usage';

module.exports = async (req, res) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
  res.setHeader('Cache-Control', 'no-store');
  if (req.method === 'OPTIONS') {
    res.status(204).end();
    return;
  }
  const sync = req.query.action === 'sync';
  const url = sync ? `${TARGET}/sync` : TARGET;
  const init = {
    method: req.method,
    headers: { 'Content-Type': 'application/json' },
    cache: 'no-store',
  };
  if (req.method === 'POST') {
    if (typeof req.body === 'string') init.body = req.body;
    else if (Buffer.isBuffer(req.body)) init.body = req.body.toString('utf8');
    else init.body = JSON.stringify(req.body ?? {});
  }
  try {
    const upstream = await fetch(url, init);
    const text = await upstream.text();
    res.status(upstream.status);
    res.setHeader('Content-Type', upstream.headers.get('content-type') || 'application/json');
    res.send(text);
  } catch (e) {
    res.status(502).json({ error: 'mirror_unreachable' });
  }
};
