// Gunball Prono AI — relais vers Gemini (Cloudflare Worker).
// La clé Gemini n'est JAMAIS dans ce fichier : elle est rangée dans le secret GEMINI_KEY du Worker.
const ALLOWED = ['https://enoshouattara-svg.github.io'];
const API = 'https://generativelanguage.googleapis.com/v1beta';
let MODEL = null; // choisi automatiquement parmi les modèles Gemini disponibles pour la clé

async function pickModel(key, fresh) {
  if (MODEL && !fresh) return MODEL;
  const r = await fetch(`${API}/models?pageSize=200`, { headers: { 'x-goog-api-key': key } });
  const d = await r.json().catch(() => ({}));
  const names = (d.models || [])
    .filter(m => (m.supportedGenerationMethods || []).includes('generateContent'))
    .map(m => String(m.name || '').replace('models/', ''));
  const ver = n => parseFloat((n.match(/gemini-(\d+(?:\.\d+)?)/) || [])[1] || 0);
  const plain = names.filter(n => /^gemini-[\d.]+-flash$/.test(n)).sort((a, b) => ver(b) - ver(a));
  const anyFlash = names.filter(n => /flash/.test(n) && !/image|tts|live|audio|embed|thinking|exp/.test(n)).sort((a, b) => ver(b) - ver(a));
  MODEL = (names.includes('gemini-flash-latest') && 'gemini-flash-latest') || plain[0] || anyFlash[0] || names.find(n => /^gemini/.test(n)) || 'gemini-flash-latest';
  return MODEL;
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

    const call = async (model, p) => fetch(`${API}/models/${model}:generateContent`, { method: 'POST', headers: { 'Content-Type': 'application/json', 'x-goog-api-key': env.GEMINI_KEY }, body: JSON.stringify(p) });
    let model = await pickModel(env.GEMINI_KEY);
    let r = await call(model, payload);
    if (r.status === 404) { model = await pickModel(env.GEMINI_KEY, true); r = await call(model, payload); }
    if (!r.ok && r.status !== 429 && payload.tools) { delete payload.tools; r = await call(model, payload); }
    const data = await r.json().catch(() => ({}));
    if (!r.ok) return json({ error: r.status === 429 ? 'rate_limited' : 'gemini_error', status: r.status, model, detail: String(((data.error || {}).message) || '').slice(0, 200) }, r.status === 429 ? 429 : 502, h);

    const cand = (data.candidates || [])[0] || {};
    const text = ((cand.content || {}).parts || []).map(p => p.text || '').join('');
    const chunks = ((cand.groundingMetadata || {}).groundingChunks || []);
    const sources = chunks.map(c => c.web).filter(Boolean).map(w => ({ title: w.title || '', url: w.uri || '' })).slice(0, 6);
    return json({ text, sources, model }, 200, h);
  },
};
