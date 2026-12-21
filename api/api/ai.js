const crypto = require("crypto");

const SB_URL = process.env.SUPABASE_URL || "https://lgbzdowsplindautytov.supabase.co";
const SB_KEY = process.env.SUPABASE_PUBLISHABLE_KEY || "sb_publishable_lEfYUgsaaSP1zimr0YT9Qg_37UuM6uE";
const MODEL = process.env.AI_MODEL || "claude-haiku-5-5";
const LIMIT = 15, WINDOW = 10 * 60 * 1000;
const hits = new Map();
let cache = { at: 0, list: [] };

function verify(initData, token) {
  const p = new URLSearchParams(initData);
  const hash = p.get("hash");
  if (!hash) return null;
  p.delete("hash");
  const s = [...p.entries()].map(([k, v]) => k + "=" + v).sort().join("\n");
  const key = crypto.createHmac("sha256", "WebAppData").update(token).digest();
  const h = crypto.createHmac("sha256", key).update(s).digest("hex");
  if (h.length !== hash.length || !crypto.timingSafeEqual(Buffer.from(h), Buffer.from(hash))) return null;
  if (Date.now() / 1000 - Number(p.get("auth_date")) > 86400) return null;
  try { return JSON.parse(p.get("user")); } catch (e) { return null; }
}

async function catalog() {
  if (Date.now() - cache.at < 60000 && cache.list.length) return cache.list;
  const r = await fetch(SB_URL + "/rest/v1/products?select=id,name,description,price,old_price,category,image_url&is_active=eq.true&order=created_at.desc&limit=150",
    { headers: { apikey: SB_KEY, Authorization: "Bearer " + SB_KEY } });
  if (!r.ok) throw new Error("catalog " + r.status);
  const list = await r.json();
  if (!Array.isArray(list)) throw new Error("catalog format");
  cache = { at: Date.now(), list };
  return list;
}

function systemPrompt(list) {
  const lines = list.map(p => [p.id, p.name, p.category || "", p.price + " ₽" + (p.old_price ? " (было " + p.old_price + ")" : ""),
    String(p.description || "").replace(/\s+/g, " ").slice(0, 160)].join(" | ")).join("\n");
  return "Ты RAVO AI — персональный консультант премиального магазина RAVO PRIVÉ (парфюмерия, косметика, уход, аксессуары). Говори по-русски, тепло и коротко, без markdown.\n" +
    "Рекомендуй ТОЛЬКО товары из каталога ниже. Не выдумывай товары, цены, ноты и наличие. Если в описании нет нужной информации, так и скажи. О наличии говори только «есть в каталоге».\n" +
    "Если не хватает данных (бюджет, повод, сезон, предпочтения), задай ОДИН уточняющий вопрос. Следуй за контекстом диалога.\n" +
    "Ответ — строго JSON без пояснений: {\"reply\":\"текст до 700 символов\",\"product_ids\":[\"id\",...]} — до 4 id только из каталога, либо пустой массив.\n" +
    "Каталог (id | название | категория | цена | описание):\n" + lines;
}

module.exports = async function handler(req, res) {
  if (req.method !== "POST") return res.status(405).json({ success: false, error: "Method not allowed" });
  const token = process.env.TELEGRAM_BOT_TOKEN, apiKey = process.env.ANTHROPIC_API_KEY;
  if (!token || !apiKey) return res.status(500).json({ success: false, error: "RAVO AI ещё не настроен на сервере." });
  const body = req.body || {};
  const user = verify(String(body.initData || ""), token);
  if (!user || !user.id) return res.status(401).json({ success: false, error: "Открой магазин через Telegram." });

  const now = Date.now(), arr = (hits.get(user.id) || []).filter(t => now - t < WINDOW);
  if (arr.length >= LIMIT) return res.status(429).json({ success: false, error: "Слишком много запросов. Подожди несколько минут." });
  arr.push(now); hits.set(user.id, arr);

  let msgs = (Array.isArray(body.messages) ? body.messages : [])
    .filter(m => m && (m.role === "user" || m.role === "assistant") && typeof m.content === "string" && m.content.trim())
    .slice(-12).map(m => ({ role: m.role, content: m.content.trim().slice(0, 1000) }));
  while (msgs.length && msgs[0].role !== "user") msgs.shift();
  if (!msgs.length || msgs[msgs.length - 1].role !== "user") return res.status(400).json({ success: false, error: "Пустое сообщение." });

  try {
    const list = await catalog();
    if (!list.length) return res.status(200).json({ success: true, reply: "Каталог пока пуст, скоро появятся товары.", products: [] });
    const ctl = new AbortController(), tm = setTimeout(() => ctl.abort(), 25000);
    let r;
    try {
      r = await fetch("https://api.anthropic.com/v1/messages", {
        method: "POST", signal: ctl.signal,
        headers: { "content-type": "application/json", "x-api-key": apiKey, "anthropic-version": "2023-06-01" },
        body: JSON.stringify({ model: MODEL, max_tokens: 600, system: systemPrompt(list), messages: msgs })
      });
    } finally { clearTimeout(tm); }
    if (!r.ok) { console.error("RAVO AI llm", r.status); return res.status(502).json({ success: false, error: "RAVO AI сейчас недоступен. Попробуй позже." }); }
    const data = await r.json();
    const text = (data.content || []).map(c => c.text || "").join("");
    let reply = text.trim(), ids = [];
    try {
      const j = JSON.parse(text.slice(text.indexOf("{"), text.lastIndexOf("}") + 1));
      reply = String(j.reply || "").trim(); ids = Array.isArray(j.product_ids) ? j.product_ids.map(String) : [];
    } catch (e) {}
    const byId = new Map(list.map(p => [String(p.id), p]));
    const products = [...new Set(ids)].filter(id => byId.has(id)).slice(0, 4).map(id => {
      const p = byId.get(id);
      return { id: p.id, name: p.name, price: p.price, old_price: p.old_price, category: p.category, image_url: p.image_url };
    });
    return res.status(200).json({ success: true, reply: reply || "Не получилось сформулировать ответ, попробуй переспросить.", products });
  } catch (e) {
    console.error("RAVO AI", e && e.message);
    return res.status(500).json({ success: false, error: "Ошибка RAVO AI. Попробуй ещё раз." });
  }
};