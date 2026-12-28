
// NEXORA Telegram Bot - Cloudflare Worker
// Required: DB (D1), BOT_TOKEN, WEBHOOK_SECRET, ADMIN_IDS
// Optional: CONTROL_BASE_URL

const json = (v, s = 200) =>
  Response.json(v, {
    status: s,
    headers: { "cache-control": "no-store" }
  });

const enc = new TextEncoder();

async function sha(s) {
  const b = await crypto.subtle.digest("SHA-256", enc.encode(s));
  return [...new Uint8Array(b)]
    .map(x => x.toString(16).padStart(2, "0"))
    .join("");
}

function admins(env) {
  return new Set(
    (env.ADMIN_IDS || "")
      .split(",")
      .map(x => x.trim())
      .filter(Boolean)
  );
}

async function tg(env, method, payload) {
  const r = await fetch(
    `https://api.telegram.org/bot${env.BOT_TOKEN}/${method}`,
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(payload)
    }
  );

  const j = await r.json();

  if (!r.ok || !j.ok) {
    throw new Error(j.description || "Telegram API error");
  }

  return j.result;
}

const kb = rows => ({ inline_keyboard: rows });

async function send(env, chat_id, text, rows) {
  return tg(env, "sendMessage", {
    chat_id,
    text,
    ...(rows ? { reply_markup: kb(rows) } : {})
  });
}

async function schema(db) {
  const sql = [
    `CREATE TABLE IF NOT EXISTS bot_users(
      telegram_id INTEGER PRIMARY KEY,
      username TEXT NOT NULL DEFAULT '',
      first_name TEXT NOT NULL DEFAULT '',
      created_at INTEGER NOT NULL,
      last_seen INTEGER NOT NULL
    )`,

    `CREATE TABLE IF NOT EXISTS bot_plans(
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      description TEXT NOT NULL DEFAULT '',
      duration_days INTEGER NOT NULL,
      price_toman INTEGER NOT NULL,
      active INTEGER NOT NULL DEFAULT 1,
      created_at INTEGER NOT NULL
    )`,

    `CREATE TABLE IF NOT EXISTS bot_orders(
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      public_id TEXT UNIQUE NOT NULL,
      telegram_id INTEGER NOT NULL,
      plan_id INTEGER NOT NULL,
      plan_name TEXT NOT NULL,
      duration_days INTEGER NOT NULL,
      amount_toman INTEGER NOT NULL,
      status TEXT NOT NULL DEFAULT 'awaiting_payment',
      receipt_file_id TEXT,
      created_at INTEGER NOT NULL,
      decided_at INTEGER
    )`,

    `CREATE TABLE IF NOT EXISTS bot_subscriptions(
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      telegram_id INTEGER NOT NULL,
      order_id INTEGER NOT NULL,
      plan_name TEXT NOT NULL,
      starts_at INTEGER NOT NULL,
      expires_at INTEGER NOT NULL,
      status TEXT NOT NULL DEFAULT 'active',
      created_at INTEGER NOT NULL
    )`,

    `CREATE TABLE IF NOT EXISTS bot_link_codes(
      code_hash TEXT PRIMARY KEY,
      telegram_id INTEGER NOT NULL,
      created_at INTEGER NOT NULL,
      expires_at INTEGER NOT NULL,
      used_at INTEGER
    )`,

    `CREATE INDEX IF NOT EXISTS idx_bot_link_exp
      ON bot_link_codes(expires_at)`,

    `CREATE TABLE IF NOT EXISTS bot_app_links(
      install_id TEXT PRIMARY KEY,
      telegram_id INTEGER NOT NULL,
      token_hash TEXT NOT NULL UNIQUE,
      created_at INTEGER NOT NULL,
      last_seen INTEGER NOT NULL
    )`,

    `CREATE TABLE IF NOT EXISTS bot_meta(
      k TEXT PRIMARY KEY,
      v TEXT NOT NULL
    )`,

    `CREATE TABLE IF NOT EXISTS bot_support(
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      telegram_id INTEGER NOT NULL,
      message TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      status TEXT NOT NULL DEFAULT 'open'
    )`
  ];

  for (const q of sql) {
    await db.prepare(q).run();
  }

  const p = await db
    .prepare("SELECT COUNT(*) n FROM bot_plans")
    .first();

  if (!Number(p?.n || 0)) {
    const plans = [
      { n: "NEXORA یک‌ماهه", d: 30, p: 500000 },
      { n: "NEXORA سه‌ماهه", d: 90, p: 1200000 }
    ];

    for (const x of plans) {
      await db.prepare(
        `INSERT INTO bot_plans
        (name,duration_days,price_toman,created_at)
        VALUES(?,?,?,?)`
      ).bind(x.n, x.d, x.p, Date.now()).run();
    }
  }
}

async function issueCode(env, uid) {
  const db = env.DB;
  const now = Date.now();

  const rnd = crypto.getRandomValues(new Uint32Array(1))[0] % 900000;
  const code = String(100000 + rnd);
  const hash = await sha(code);

  await db.prepare(
    `DELETE FROM bot_link_codes
    WHERE telegram_id=? OR expires_at<=? OR used_at IS NOT NULL`
  ).bind(uid, now).run();

  await db.prepare(
    `INSERT INTO bot_link_codes
    (code_hash,telegram_id,created_at,expires_at,used_at)
    VALUES(?,?,?,?,NULL)`
  ).bind(hash, uid, now, now + 600000).run();

  await send(
    env,
    uid,
    `کد اتصال NEXORA:

${code}

اعتبار: ۱۰ دقیقه
این کد فقط یک‌بار قابل استفاده است.

اگر منقضی شد، دوباره دستور /link را بفرست.`
  );
}

async function activeSub(db, uid, now) {
  return db.prepare(
    `SELECT plan_name,expires_at
    FROM bot_subscriptions
    WHERE telegram_id=?
    AND status='active'
    AND starts_at<=?
    AND expires_at>?
    ORDER BY expires_at DESC
    LIMIT 1`
  ).bind(uid, now, now).first();
}

async function start(env, uid) {
  await send(
    env,
    uid,
    "به NEXORA خوش آمدی.\nConnect the Future.",
    [
      [{ text: "🛒 خرید اشتراک", callback_data: "plans" }],
      [
        { text: "🔗 اتصال برنامه", callback_data: "link" },
        { text: "📦 اشتراک من", callback_data: "mysub" }
      ],
      [{ text: "🆘 پشتیبانی", callback_data: "support" }]
    ]
  );
}

async function handleMessage(env, m) {
  const uid = m.from.id;
  const now = Date.now();
  const text = (m.text || "").trim();

  await env.DB.prepare(
    `INSERT INTO bot_users
    (telegram_id,username,first_name,created_at,last_seen)
    VALUES(?,?,?,?,?)
    ON CONFLICT(telegram_id) DO UPDATE SET
    username=excluded.username,
    first_name=excluded.first_name,
    last_seen=excluded.last_seen`
  ).bind(
    uid,
    m.from.username || "",
    m.from.first_name || "",
    now,
    now
  ).run();

  if (text === "/start" || text.startsWith("/start ")) {
    return start(env, uid);
  }

  if (/^\/link(?:@\w+)?$/.test(text)) {
    return issueCode(env, uid);
  }

  if (text === "/plans" || text === "🛒 خرید اشتراک") {
    const rows = (
      await env.DB.prepare(
        `SELECT id,name,duration_days,price_toman
        FROM bot_plans
        WHERE active=1
        ORDER BY price_toman`
      ).all()
    ).results || [];

    if (!rows.length) {
      return send(env, uid, "فعلاً پلن فعالی وجود ندارد.");
    }

    return send(
      env,
      uid,
      "پلن موردنظرت را انتخاب کن:",
      [
        ...rows.map(p => [{
          text: `${p.name} | ${p.duration_days} روز | ${Number(p.price_toman).toLocaleString("fa-IR")} تومان`,
          callback_data: `buy:${p.id}`
        }]),
        [{ text: "بازگشت", callback_data: "home" }]
      ]
    );
  }

  if (m.photo?.length) {
    const order = await env.DB.prepare(
      `SELECT id,public_id
      FROM bot_orders
      WHERE telegram_id=?
      AND status='awaiting_payment'
      ORDER BY id DESC
      LIMIT 1`
    ).bind(uid).first();

    if (!order) {
      return send(env, uid, "سفارش در انتظار پرداخت پیدا نشد.");
    }

    const file = m.photo[m.photo.length - 1].file_id;

    await env.DB.prepare(
      `UPDATE bot_orders
      SET receipt_file_id=?,status='review'
      WHERE id=?`
    ).bind(file, order.id).run();

    for (const aid of admins(env)) {
      await tg(env, "sendPhoto", {
        chat_id: Number(aid),
        photo: file,
        caption: `رسید سفارش ${order.public_id}\nکاربر: ${uid}`,
        reply_markup: kb([
          [
            { text: "تأیید پرداخت", callback_data: `approve:${order.id}` },
            { text: "رد پرداخت", callback_data: `reject:${order.id}` }
          ]
        ])
      });
    }

    return send(
      env,
      uid,
      `رسید سفارش ${order.public_id} برای بررسی ارسال شد.`
    );
  }

  if (text === "🆘 پشتیبانی" || text === "/support") {
    await env.DB.prepare(
      `INSERT INTO bot_support
      (telegram_id,message,created_at)
      VALUES(?,?,?)`
    ).bind(uid, "درخواست پشتیبانی", now).run();

    return send(env, uid, "پیامت را در پیام بعدی بنویس.");
  }

  if (text && !text.startsWith("/")) {
    await env.DB.prepare(
      `INSERT INTO bot_support
      (telegram_id,message,created_at)
      VALUES(?,?,?)`
    ).bind(uid, text, now).run();

    for (const aid of admins(env)) {
      await send(
        env,
        Number(aid),
        `پیام پشتیبانی از ${uid}:\n${text}`
      );
    }

    return send(env, uid, "پیامت برای پشتیبانی ثبت شد.");
  }

  return send(env, uid, "از منوی /start استفاده کن.");
}

async function callback(env, q) {
  const uid = q.from.id;
  const data = q.data || "";

  await tg(env, "answerCallbackQuery", {
    callback_query_id: q.id
  });

  if (data === "home") return start(env, uid);

  if (data === "link") {
    return send(
      env,
      uid,
      "برای دریافت کد اتصال ۶ رقمی، دستور /link را بفرست."
    );
  }

  if (data === "plans") {
    return handleMessage(env, {
      from: q.from,
      chat: { id: uid },
      text: "/plans"
    });
  }

  if (data === "mysub") {
    const s = await activeSub(env.DB, uid, Date.now());

    return send(
      env,
      uid,
      s
        ? `اشتراک فعال: ${s.plan_name}\nانقضا: ${new Date(s.expires_at).toLocaleString("fa-IR")}`
        : "اشتراک فعالی برای حسابت پیدا نشد."
    );
  }

  if (data.startsWith("buy:")) {
    const id = Number(data.slice(4));

    const p = await env.DB.prepare(
      "SELECT * FROM bot_plans WHERE id=? AND active=1"
    ).bind(id).first();

    if (!p) {
      return send(env, uid, "این پلن دیگر فعال نیست.");
    }

    const publicId =
      "NX-" + crypto.randomUUID().slice(0, 8).toUpperCase();

    await env.DB.prepare(
      `INSERT INTO bot_orders
      (public_id,telegram_id,plan_id,plan_name,
      duration_days,amount_toman,status,created_at)
      VALUES(?,?,?,?,?,?,?,?)`
    ).bind(
      publicId,
      uid,
      id,
      p.name,
      p.duration_days,
      p.price_toman,
      "awaiting_payment",
      Date.now()
    ).run();

    const pay = await env.DB.prepare(
      "SELECT v FROM bot_meta WHERE k='payment_instructions'"
    ).first();

    return send(
      env,
      uid,
      `سفارش ${publicId} ثبت شد.
پلن: ${p.name}
مبلغ: ${Number(p.price_toman).toLocaleString("fa-IR")} تومان

${pay?.v || "روش پرداخت هنوز تنظیم نشده است."}

پس از پرداخت، تصویر رسید را ارسال کن.`
    );
  }

  const admin = admins(env).has(String(uid));

  if (admin && /^(approve|reject):/.test(data)) {
    const [act, idstr] = data.split(":");
    const id = Number(idstr);

    const o = await env.DB.prepare(
      "SELECT * FROM bot_orders WHERE id=? AND status='review'"
    ).bind(id).first();

    if (!o) {
      return send(env, uid, "این سفارش در انتظار بررسی نیست.");
    }

    if (act === "approve") {
      const now = Date.now();

      const cur = await env.DB.prepare(
        `SELECT MAX(expires_at) e
        FROM bot_subscriptions
        WHERE telegram_id=? AND status='active' AND expires_at>?`
      ).bind(o.telegram_id, now).first();

      const starts = Math.max(now, Number(cur?.e || 0));
      const expires = starts + Number(o.duration_days) * 86400000;

      await env.DB.prepare(
        `UPDATE bot_orders
        SET status='approved',decided_at=?
        WHERE id=? AND status='review'`
      ).bind(now, id).run();

      await env.DB.prepare(
        `INSERT INTO bot_subscriptions
        (telegram_id,order_id,plan_name,starts_at,
        expires_at,status,created_at)
        VALUES(?,?,?,?,?,'active',?)`
      ).bind(
        o.telegram_id,
        id,
        o.plan_name,
        starts,
        expires,
        now
      ).run();

      await send(
        env,
        o.telegram_id,
        `پرداخت سفارش ${o.public_id} تأیید شد.`
      );

      await issueCode(env, Number(o.telegram_id));

      return send(env, uid, "اشتراک فعال شد.");
    }

    await env.DB.prepare(
      `UPDATE bot_orders
      SET status='rejected',decided_at=?
      WHERE id=? AND status='review'`
    ).bind(Date.now(), id).run();

    await send(
      env,
      o.telegram_id,
      `رسید سفارش ${o.public_id} رد شد.`
    );

    return send(env, uid, "سفارش رد شد.");
  }

  return send(env, uid, "دستور نامعتبر است.");
}

export default {
  async fetch(request, env) {
    const u = new URL(request.url);

    if (request.method === "GET" && u.pathname === "/health") {
      return json({
        ok: true,
        service: "nexora-bot",
        database: !!env.DB
      });
    }

    if (
      request.method === "POST" &&
      u.pathname === "/telegram/webhook"
    ) {
      try {
        const config = {
          BOT_TOKEN: !!env.BOT_TOKEN,
          WEBHOOK_SECRET: !!env.WEBHOOK_SECRET,
          DB: !!env.DB
        };

        if (!config.BOT_TOKEN || !config.WEBHOOK_SECRET || !config.DB) {
          console.error("NEXORA CONFIG CHECK", config);
          return new Response("misconfigured", { status: 500 });
        }

        if (
          request.headers.get("x-telegram-bot-api-secret-token") !==
          env.WEBHOOK_SECRET
        ) {
          console.error("NEXORA WEBHOOK SECRET MISMATCH");
          return new Response("unauthorized", { status: 401 });
        }

        const upd = await request.json();

        console.log("NEXORA UPDATE RECEIVED", {
          hasMessage: !!upd.message,
          hasCallback: !!upd.callback_query
        });

        await schema(env.DB);

        if (
          upd.message?.chat?.type === "private" &&
          upd.message.from?.id
        ) {
          await handleMessage(env, upd.message);
        } else if (upd.callback_query?.from?.id) {
          await callback(env, upd.callback_query);
        }

        return json({ ok: true });

      } catch (e) {
        console.error("NEXORA WEBHOOK ERROR", {
          name: e?.name || "Error",
          message: e?.message || "unknown"
        });

        return json({ error: "internal_error" }, 500);
      }
    }

    return new Response("Not found", { status: 404 });
  }
};
