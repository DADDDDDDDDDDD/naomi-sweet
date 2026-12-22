// Naomi's Sweet admin API (Vercel serverless function).
// Auth: code-only login checked server-side against ADMIN_CODE.
// Storage: catalog.json (+ uploaded images) committed to the site's GitHub repo
// via the Contents API using GITHUB_TOKEN. Vercel redeploys on commit (~1 min).
// Required env vars: ADMIN_CODE, GITHUB_TOKEN. Optional: SESSION_SECRET
// (derived from ADMIN_CODE when missing), GITHUB_OWNER, GITHUB_REPO, GITHUB_BRANCH.
const crypto = require('crypto');

const CATEGORIES = ['עוגות וטארטים', 'עוגות בחושות', 'מארזים ופינוקים'];
const PRICE_UNITS = ['למוצר', 'למארז', 'ליחידה'];
const OWNER = process.env.GITHUB_OWNER || 'DADDDDDDDDDDD';
const REPO = process.env.GITHUB_REPO || 'naomi-sweet';
const BRANCH = process.env.GITHUB_BRANCH || 'main';
const MAX_IMAGE_BYTES = 2.5 * 1024 * 1024;
const SESSION_MS = 12 * 60 * 60 * 1000;

// Best-effort in-memory login throttling (per warm instance).
const attempts = new Map(); // ip -> {fails, until}

function sha256(s) { return crypto.createHash('sha256').update(String(s)).digest(); }
function safeEqual(a, b) { return crypto.timingSafeEqual(sha256(a), sha256(b)); }
function sessionSecret() {
  if (process.env.SESSION_SECRET) return process.env.SESSION_SECRET;
  // Derived deterministically from the admin code so sessions survive
  // restarts even before SESSION_SECRET is configured.
  return sha256('naomi-admin-session:' + (process.env.ADMIN_CODE || '')).toString('hex');
}
function signToken() {
  const payload = Buffer.from(JSON.stringify({ exp: Date.now() + SESSION_MS })).toString('base64url');
  const sig = crypto.createHmac('sha256', sessionSecret()).update(payload).digest('base64url');
  return payload + '.' + sig;
}
function verifyToken(token) {
  if (!token || typeof token !== 'string') return false;
  const [payload, sig] = token.split('.');
  if (!payload || !sig) return false;
  const expected = crypto.createHmac('sha256', sessionSecret()).update(payload).digest('base64url');
  if (!safeEqual(sig, expected)) return false;
  try {
    const data = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
    return typeof data.exp === 'number' && data.exp > Date.now();
  } catch { return false; }
}

function send(res, status, obj) {
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store');
  res.end(JSON.stringify(obj));
}
async function readBody(req) {
  if (req.body && typeof req.body === 'object') return req.body;
  if (typeof req.body === 'string' && req.body) { try { return JSON.parse(req.body); } catch { return {}; } }
  const chunks = [];
  for await (const c of req) chunks.push(c);
  const raw = Buffer.concat(chunks).toString('utf8');
  if (!raw) return {};
  try { return JSON.parse(raw); } catch { return {}; }
}

function ghHeaders() {
  return {
    'Authorization': 'Bearer ' + process.env.GITHUB_TOKEN,
    'Accept': 'application/vnd.github+json',
    'User-Agent': 'naomi-sweet-admin',
    'Content-Type': 'application/json',
  };
}
async function ghGetFile(path) {
  const url = `https://api.github.com/repos/${OWNER}/${REPO}/contents/${path}?ref=${BRANCH}`;
  const r = await fetch(url, { headers: ghHeaders() });
  if (r.status === 404) return null;
  if (!r.ok) throw new Error('github-get-' + r.status);
  const data = await r.json();
  return { sha: data.sha, content: Buffer.from(data.content || '', 'base64').toString('utf8') };
}
async function ghPutFile(path, base64Content, message, sha) {
  const url = `https://api.github.com/repos/${OWNER}/${REPO}/contents/${path}`;
  const body = { message, content: base64Content, branch: BRANCH };
  if (sha) body.sha = sha;
  const r = await fetch(url, { method: 'PUT', headers: ghHeaders(), body: JSON.stringify(body) });
  if (r.status === 409 || r.status === 422) return { conflict: true };
  if (!r.ok) throw new Error('github-put-' + r.status);
  const data = await r.json();
  return { sha: data.content && data.content.sha, commit: data.commit && data.commit.sha };
}
async function rawGet(path) {
  const r = await fetch(`https://raw.githubusercontent.com/${OWNER}/${REPO}/${BRANCH}/${path}`);
  if (!r.ok) return null;
  return await r.text();
}

// Existing product photos are embedded in index.html as __imgs[#img-N].
// Enrich catalog responses with imageData so the panel can preview them,
// without bloating catalog.json.
let imgsCache = null;
async function embeddedImages() {
  if (imgsCache) return imgsCache;
  try {
    const html = await rawGet('index.html');
    if (!html) return null;
    const m = html.match(/var __imgs=(\[[\s\S]*?\]);document\.querySelectorAll/);
    if (!m) return null;
    imgsCache = JSON.parse(m[1]);
    return imgsCache;
  } catch { return null; }
}
async function enrich(catalog) {
  const needs = catalog.products.some(p => /^#img-\d+$/.test(p.image || ''));
  if (!needs) return catalog;
  const imgs = await embeddedImages();
  if (!imgs) return catalog;
  for (const p of catalog.products) {
    const m = /^#img-(\d+)$/.exec(p.image || '');
    if (m && imgs[Number(m[1])]) p.imageData = imgs[Number(m[1])];
  }
  return catalog;
}

function validateCatalog(input) {
  const errors = [];
  if (!input || typeof input !== 'object' || !Array.isArray(input.products)) {
    return { errors: ['מבנה הקטלוג לא תקין'] };
  }
  if (input.products.length < 1 || input.products.length > 200) errors.push('מספר המוצרים לא תקין');
  const ids = new Set();
  const products = [];
  for (const [i, p] of input.products.entries()) {
    const at = `מוצר ${i + 1}`;
    if (!p || typeof p !== 'object') { errors.push(at + ': לא תקין'); continue; }
    for (const forbidden of ['pareve', 'dairy', 'kosher', 'חלבי', 'פרווה']) {
      if (forbidden in p) errors.push(at + ': חלבי/פרווה קבוע ואי אפשר לשנות');
    }
    const id = String(p.id || '').trim();
    if (!id || id.length > 60 || ids.has(id)) errors.push(at + ': מזהה חסר או כפול');
    ids.add(id);
    const name = String(p.name || '').trim();
    if (!name || name.length > 80) errors.push(at + ': שם חסר או ארוך מדי');
    const description = String(p.description || '').trim();
    if (description.length > 180) errors.push(at + ': תיאור ארוך מדי');
    const flavors = String(p.flavors || '').trim();
    if (flavors.length > 240) errors.push(at + ': אפשרויות ארוכות מדי');
    const price = Number(p.price);
    if (!Number.isFinite(price) || price <= 0 || price > 99999) errors.push(at + ': מחיר חייב להיות גדול מאפס');
    if (!CATEGORIES.includes(p.category)) errors.push(at + ': קטגוריה לא מוכרת');
    const priceUnit = PRICE_UNITS.includes(p.priceUnit) ? p.priceUnit : 'למוצר';
    const minOrder = Number(p.minOrder == null ? 1 : p.minOrder);
    if (!Number.isInteger(minOrder) || minOrder < 1 || minOrder > 9999) errors.push(at + ': מינימום הזמנה לא תקין');
    const image = String(p.image || '').trim();
    if (image && !/^(#img-\d+|assets\/products\/[A-Za-z0-9._-]+)$/.test(image)) {
      errors.push(at + ': נתיב תמונה לא תקין');
    }
    products.push({
      id, name, description,
      price: Math.round(price * 100) / 100,
      category: p.category, priceUnit, flavors, minOrder,
      active: p.active !== false, image,
    });
  }
  if (errors.length) return { errors };
  return { catalog: { version: 1, categories: CATEGORIES.slice(), products } };
}

async function handle(req, res) {
  const url = new URL(req.url || '/api/admin', 'http://localhost');
  const action = url.searchParams.get('action');

  if (req.method === 'POST') {
    const body = await readBody(req);
    if (body.action === 'login') {
      if (!process.env.ADMIN_CODE) {
        return send(res, 503, { error: 'הפאנל עדיין לא הוגדר בשרת. חסר קוד כניסה בהגדרות.' });
      }
      const ip = String(req.headers['x-forwarded-for'] || req.socket?.remoteAddress || 'unknown').split(',')[0].trim();
      const rec = attempts.get(ip) || { fails: 0, until: 0 };
      if (rec.until > Date.now()) {
        return send(res, 429, { error: 'יותר מדי ניסיונות. נסי שוב בעוד כמה דקות.' });
      }
      if (!safeEqual(String(body.code || ''), process.env.ADMIN_CODE)) {
        rec.fails += 1;
        if (rec.fails >= 5) { rec.until = Date.now() + 10 * 60 * 1000; rec.fails = 0; }
        attempts.set(ip, rec);
        return send(res, 401, { error: 'הקוד אינו נכון.' });
      }
      attempts.delete(ip);
      return send(res, 200, { token: signToken() });
    }

    // All other POST actions require a valid session.
    const auth = String(req.headers.authorization || '');
    if (!verifyToken(auth.replace(/^Bearer\s+/i, ''))) {
      return send(res, 401, { error: 'הכניסה פגה. היכנסי שוב עם הקוד.' });
    }
    if (body.action === 'image') {
      if (!process.env.GITHUB_TOKEN) {
        return send(res, 503, { error: 'העלאת תמונה עדיין לא הוגדרה בשרת.' });
      }
      const m = /^data:image\/(jpeg|png|webp);base64,([A-Za-z0-9+/=]+)$/.exec(String(body.dataUrl || ''));
      if (!m) return send(res, 400, { error: 'קובץ התמונה לא תקין. אפשר JPG, PNG או WebP.' });
      const bytes = Buffer.from(m[2], 'base64');
      if (bytes.length > MAX_IMAGE_BYTES) return send(res, 413, { error: 'התמונה גדולה מדי.' });
      const ext = m[1] === 'jpeg' ? 'jpg' : m[1];
      const base = String(body.filename || 'product').replace(/\.[^.]*$/, '')
        .toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40) || 'product';
      const path = `assets/products/${base}-${Date.now()}.${ext}`;
      const put = await ghPutFile(path, m[2], `העלאת תמונת מוצר מהפאנל: ${path}`);
      if (put.conflict) return send(res, 409, { error: 'התמונה לא נשמרה, נסי שוב.' });
      return send(res, 200, { path });
    }
    return send(res, 400, { error: 'בקשה לא מוכרת.' });
  }

  const auth = String(req.headers.authorization || '');
  if (!verifyToken(auth.replace(/^Bearer\s+/i, ''))) {
    return send(res, 401, { error: 'הכניסה פגה. היכנסי שוב עם הקוד.' });
  }

  if (req.method === 'GET' && (action === 'catalog' || !action)) {
    let sha = null, text = null;
    if (process.env.GITHUB_TOKEN) {
      const file = await ghGetFile('catalog.json');
      if (file) { sha = file.sha; text = file.content; }
    }
    if (!text) text = await rawGet('catalog.json');
    if (!text) return send(res, 404, { error: 'הקטלוג לא נמצא בשרת.' });
    let catalog;
    try { catalog = JSON.parse(text); } catch { return send(res, 500, { error: 'הקטלוג בשרת פגום.' }); }
    return send(res, 200, { catalog: await enrich(catalog), sha });
  }

  if (req.method === 'PUT') {
    if (!process.env.GITHUB_TOKEN) {
      return send(res, 503, { error: 'השמירה עדיין לא הוגדרה בשרת. חסר מפתח גישה בהגדרות.' });
    }
    const body = await readBody(req);
    const { catalog, errors } = validateCatalog(body.catalog);
    if (errors) return send(res, 400, { error: errors.join(' · ') });
    const current = await ghGetFile('catalog.json');
    if (body.sha && current && body.sha !== current.sha) {
      return send(res, 409, { error: 'הקטלוג השתנה בינתיים. רענני את הפאנל ונסי שוב.' });
    }
    const content = Buffer.from(JSON.stringify(catalog, null, 2) + '\n', 'utf8').toString('base64');
    const put = await ghPutFile('catalog.json', content, 'עדכון קטלוג מהפאנל של נעמי', current && current.sha);
    if (put.conflict) return send(res, 409, { error: 'הקטלוג השתנה בינתיים. רענני את הפאנל ונסי שוב.' });
    return send(res, 200, { ok: true, sha: put.sha });
  }

  return send(res, 405, { error: 'שיטה לא נתמכת.' });
}

module.exports = async (req, res) => {
  try { await handle(req, res); }
  catch (e) {
    console.error('admin api error', e && e.message);
    if (!res.writableEnded) send(res, 500, { error: 'משהו השתבש בשרת. נסי שוב.' });
  }
};
module.exports._test = { validateCatalog, verifyToken, signToken, CATEGORIES };
