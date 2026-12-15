// Gunball Prono AI — relais vers Gemini (Cloudflare Worker).
// La clé Gemini n'est JAMAIS dans ce fichier : elle est rangée dans le secret GEMINI_KEY du Worker.
const ALLOWED = ['https://enoshouattara-svg.github.io'];
const MODEL = 'gemini-2.5-flash';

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

    const url = `https://generativelanguage.googleapis.com/v1beta/models/${MODEL}:generateContent`;
    const r = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json', 'x-goog-api-key': env.GEMINI_KEY }, body: JSON.stringify(payload) });
    const data = await r.json().catch(() => ({}));
    if (!r.ok) return json({ error: r.status === 429 ? 'rate_limited' : 'gemini_error', status: r.status }, r.status === 429 ? 429 : 502, h);

    const cand = (data.candidates || [])[0] || {};
    const text = ((cand.content || {}).parts || []).map(p => p.text || '').join('');
    const chunks = ((cand.groundingMetadata || {}).groundingChunks || []);
    const sources = chunks.map(c => c.web).filter(Boolean).map(w => ({ title: w.title || '', url: w.uri || '' })).slice(0, 6);
    return json({ text, sources }, 200, h);
  },
};
