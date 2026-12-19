export default async function handler(req, res) {
  const { TELEGRAM_BOT_TOKEN, TELEGRAM_WEBHOOK_SECRET } = process.env;

  if (!TELEGRAM_BOT_TOKEN || !TELEGRAM_WEBHOOK_SECRET) {
    return res.status(500).json({ error: "Не хватает переменных в Vercel" });
  }

  if (req.query.key !== TELEGRAM_WEBHOOK_SECRET) {
    return res.status(401).json({ error: "Неверный ключ" });
  }

  const base = `https://api.telegram.org/bot${TELEGRAM_BOT_TOKEN}`;

  const set = await fetch(`${base}/setWebhook`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      url: "https://ravo-priv.vercel.app/api/telegram-webhook",
      secret_token: TELEGRAM_WEBHOOK_SECRET,
      allowed_updates: ["message", "callback_query"]
    })
  });
  const setResult = await set.json();

  const infoResponse = await fetch(`${base}/getWebhookInfo`);
  const info = await infoResponse.json();

  return res.status(200).json({
    setWebhook: setResult,
    url: info.result?.url,
    last_error_message: info.result?.last_error_message || null,
    pending_update_count: info.result?.pending_update_count
  });
}