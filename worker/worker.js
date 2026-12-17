// Gunball Prono AI — relais vers Gemini (Cloudflare Worker).
// La clé Gemini n'est JAMAIS dans ce fichier : elle est rangée dans le secret GEMINI_KEY du Worker.
const ALLOWED = ['https://enoshouattara-svg.github.io'];
const API = 'https://generativelanguage.googleapis.com/v1beta';
let MODELS = null; // modèles Gemini disponibles pour la clé, du meilleur au plus léger
let BEST = 0;

async function listModels(key) {
  if (MODELS) return MODELS;
  const r = await fetch(`${API}/models?pageSize=200`, { headers: { 'x-goog-api-key': key } });
  const d = await r.json().catch(() => ({}));
  const names = (d.models || [])
    .filter(m => (m.supportedGenerationMethods || []).includes('generateContent'))
    .map(m => String(m.name || '').replace('models/', ''))
    .filter(n => /^gemini/.test(n) && !/image|tts|live|audio|embed|thinking|exp|robotics|computer/.test(n));
  const ver = n => parseFloat((n.match(/gemini-(\d+(?:\.\d+)?)/) || [])[1] || 0);
  const rank = n => (/-flash$/.test(n) ? 0 : /flash-lite$/.test(n) ? 1 : /latest$/.test(n) ? 2 : /flash/.test(n) ? 3 : 4);
  const sorted = names.sort((a, b) => rank(a) - rank(b) || ver(b) - ver(a));
  MODELS = sorted.length ? sorted.slice(0, 6) : ['gemini-flash-latest', 'gemini-flash-lite-latest'];
  return MODELS;
}

function cors(origin) {
  return {
    'Access-Control-Allow-Origin': ALLOWED.includes(origin) ? origin : ALLOWED[0],
    'Access-Control-Allow-Methods': 'POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type',
    'Vary': 'Origin',
  };
}
const json = (obj, status, h) => new Response(JSON.stringify(obj), { status, headers: { ...h, 'Content-Type': 'application/json' } });

export default {
  async fetch(req, env) {
    const origin = req.headers.get('Origin') || '';
    const h = cors(origin);
    if (req.method === 'OPTIONS') return new Response(null, { headers: h });
    if (req.method !== 'POST') return json({ error: 'POST seulement' }, 405, h);
    if (!ALLOWED.includes(origin)) return json({ error: 'origine refusée' }, 403, h);
    if (!env.GEMINI_KEY) return json({ error: 'clé manquante' }, 500, h);

    let body;
    try { body = await req.json(); } catch { return json({ error: 'requête invalide' }, 400, h); }
    const msgs = Array.isArray(body.messages) ? body.messages.slice(-12) : [];
    if (!msgs.length) return json({ error: 'message vide' }, 400, h);
    const images = Array.isArray(body.images) ? body.images.slice(0, 4) : [];

    const contents = msgs.map((m, i) => {
      const parts = [{ text: String(m.content || '').slice(0, 60000) }];
      if (i === msgs.length - 1) for (const im of images) {
        if (im && /^image\/(jpeg|png|webp)$/.test(im.mime) && typeof im.data === 'string' && im.data.length < 4_000_000)
          parts.push({ inline_data: { mime_type: im.mime, data: im.data } });
      }
      return { role: m.role === 'assistant' ? 'model' : 'user', parts };
    });
    const payload = { contents, generationConfig: { temperature: 0.6 } };
    if (body.web) payload.tools = [{ google_search: {} }];

    const call = (model, p) => fetch(`${API}/models/${model}:generateContent`, { method: 'POST', headers: { 'Content-Type': 'application/json', 'x-goog-api-key': env.GEMINI_KEY }, body: JSON.stringify(p) });
    const models = await listModels(env.GEMINI_KEY);
    let r, data, model, tried = [], web = !!payload.tools;
    for (let pass = 0; pass < (web ? 2 : 1); pass++) {
    if (pass === 1) { if (r.ok || r.status !== 429) break; delete payload.tools; web = false; }
    for (let k = 0; k < models.length; k++) {
      model = models[(BEST + k) % models.length];
      tried.push(model);
      r = await call(model, payload);
      if (!r.ok && r.status !== 429 && r.status !== 404 && payload.tools) r = await call(model, { ...payload, tools: undefined });
      if (r.ok) { BEST = (BEST + k) % models.length; break; }
      if (r.status !== 429 && r.status !== 404) break;
    }
    }
    data = await r.json().catch(() => ({}));
    if (!r.ok) return json({ error: r.status === 429 ? 'rate_limited' : 'gemini_error', status: r.status, tried, detail: String(((data.error || {}).message) || '').slice(0, 200) }, r.status === 429 ? 429 : 502, h);

    const cand = (data.candidates || [])[0] || {};
    const text = ((cand.content || {}).parts || []).map(p => p.text || '').join('');
    const chunks = ((cand.groundingMetadata || {}).groundingChunks || []);
    const sources = chunks.map(c => c.web).filter(Boolean).map(w => ({ title: w.title || '', url: w.uri || '' })).slice(0, 6);
    return json({ text, sources, model, web }, 200, h);
  },
};
