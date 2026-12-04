import { createHmac, timingSafeEqual, randomUUID } from "node:crypto";

// Пишет в логи Vercel, на каком именно этапе остановилась авторизация.
// Секретов (токен бота, ключи Supabase, hash, initData) сюда не попадает.
function reject(res, stage, status, message, details) {
  console.error(`[auth] stage=${stage}`, details || "");
  return res.status(status).json({ error: message });
}

export default async function handler(req, res) {
  if (req.method !== "POST") {
    return res.status(405).json({ error: "Method not allowed" });
  }

  // trim() убирает случайные пробелы и переносы строки, которые часто
  // попадают в переменную окружения при копировании токена.
  const botToken = (process.env.TELEGRAM_BOT_TOKEN || "").trim();
  const supabaseUrl = process.env.SUPABASE_URL;
  const serviceKey = process.env.SUPABASE_SERVICE_ROLE_KEY;

  if (!botToken || !supabaseUrl || !serviceKey) {
    return reject(res, "env_missing", 500, "Server authentication is not configured", {
      TELEGRAM_BOT_TOKEN: Boolean(botToken),
      SUPABASE_URL: Boolean(supabaseUrl),
      SUPABASE_SERVICE_ROLE_KEY: Boolean(serviceKey)
    });
  }

  const headers = {
    apikey: serviceKey,
    Authorization: `Bearer ${serviceKey}`,
    "Content-Type": "application/json"
  };

  try {
    const initData = req.body?.initData;

    if (typeof initData !== "string" || !initData) {
      return reject(res, "no_init_data", 400, "Missing Telegram data");
    }

    const params = new URLSearchParams(initData);
    const receivedHash = params.get("hash");

    if (!receivedHash || !/^[a-f0-9]{64}$/i.test(receivedHash)) {
      return reject(res, "bad_hash_format", 401, "Invalid Telegram signature", {
        fields: [...params.keys()]
      });
    }

    params.delete("hash");

    // Сортировка по алфавиту по кодам символов, как в документации Telegram.
    // Поле signature остаётся в строке проверки: из неё убирается только hash.
    const dataCheckString = [...params.entries()]
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([key, value]) => `${key}=${value}`)
      .join("\n");

    const secretKey = createHmac("sha256", "WebAppData")
      .update(botToken)
      .digest();

    const calculatedHash = createHmac("sha256", secretKey)
      .update(dataCheckString)
      .digest();

    const receivedBuffer = Buffer.from(receivedHash, "hex");

    if (
      receivedBuffer.length !== calculatedHash.length ||
      !timingSafeEqual(receivedBuffer, calculatedHash)
    ) {
      return reject(res, "hash_mismatch", 401, "Telegram verification failed", {
        // Числа до двоеточия в токене — это публичный ID бота. Его можно
        // сравнить с ID бота, через которого открыт магазин.
        botIdFromToken: botToken.split(":")[0],
        fields: [...params.keys()],
        hasSignatureField: params.has("signature"),
        initDataLength: initData.length
      });
    }

    const authDate = Number(params.get("auth_date"));
    const now = Math.floor(Date.now() / 1000);

    if (
      !Number.isFinite(authDate) ||
      authDate > now + 60 ||
      now - authDate > 86400
    ) {
      return reject(res, "auth_date_expired", 401, "Telegram session expired", {
        ageSeconds: Number.isFinite(authDate) ? now - authDate : null
      });
    }

    const userString = params.get("user");

    if (!userString) {
      return reject(res, "user_missing", 400, "Telegram user missing");
    }

    const user = JSON.parse(userString);

    if (!user.id) {
      return reject(res, "user_invalid", 400, "Invalid Telegram user");
    }

    const telegramId = String(user.id);

    // Ищем существующий Telegram-профиль.
    const profileResponse = await fetch(
      `${supabaseUrl}/rest/v1/profiles?telegram_id=eq.${encodeURIComponent(telegramId)}&select=*`,
      { headers }
    );

    const profiles = await profileResponse.json();

    if (!profileResponse.ok) {
      console.error("Profile lookup error:", profiles);
      return reject(res, "profile_lookup", 500, "Could not load profile");
    }

    let profile = profiles[0];

    // Если профиль уже связан с Auth, используем эту связь.
    let authUserId = profile?.auth_user_id || null;

    // Иначе создаём отдельного Auth-пользователя.
    if (!authUserId) {
      const newAuthId = randomUUID();

      const createAuthResponse = await fetch(
        `${supabaseUrl}/auth/v1/admin/users`,
        {
          method: "POST",
          headers,
          body: JSON.stringify({
            id: newAuthId,
            email: `telegram_${telegramId}@users.ravo.invalid`,
            email_confirm: true,
            password: randomUUID() + randomUUID(),
            user_metadata: {
              telegram_id: telegramId
            }
          })
        }
      );

      const authResult = await createAuthResponse.json();

      if (!createAuthResponse.ok) {
        console.error("Auth user creation error:", authResult);
        return reject(res, "auth_user_create", 500, "Could not create auth user");
      }

      authUserId = authResult.id;
    }

    const updatedProfile = {
      telegram_id: telegramId,
      auth_user_id: authUserId,
      first_name: user.first_name || "",
      last_name: user.last_name || "",
      username: user.username || null,
      photo_url: user.photo_url || null,
      updated_at: new Date().toISOString()
    };

    const saveResponse = await fetch(
      `${supabaseUrl}/rest/v1/profiles?on_conflict=telegram_id`,
      {
        method: "POST",
        headers: {
          ...headers,
          Prefer: "resolution=merge-duplicates,return=representation"
        },
        body: JSON.stringify(updatedProfile)
      }
    );

    const savedProfiles = await saveResponse.json();

    if (!saveResponse.ok) {
      console.error("Profile save error:", savedProfiles);
      return reject(res, "profile_save", 500, "Could not save profile");
    }

    return res.status(200).json({
      success: true,
      profile: savedProfiles[0]
    });

  } catch (error) {
    console.error("Telegram auth error:", error);
    return reject(res, "unexpected", 500, "Authentication failed");
  }
}
