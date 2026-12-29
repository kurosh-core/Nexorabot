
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

    `CREATE TABLE IF NOT EXISTS bot_activation (telegram_id INTEGER PRIMARY KEY, code_hash TEXT NOT NULL UNIQUE, created_at INTEGER NOT NULL)`,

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

  for (const q of sql) await db.prepare(q).run();
}

let ready;
const ensureSchema = db => (ready ||= schema(db).catch(e => { ready = null; throw e; }));

// The app needs the bot username to open the store.
let named = false;
async function saveBotName(env) {
  if (named) return;
  try {
    const me = await tg(env, "getMe", {});
    if (!me?.username) return;
    await env.DB.prepare("INSERT INTO bot_meta(k,v) VALUES('bot_username',?) ON CONFLICT(k) DO UPDATE SET v=excluded.v").bind(me.username).run();
    named = true;
  } catch (e) { console.error("NEXORA BOTNAME", e.message); }
}

const meta = async (db, k) => (await db.prepare("SELECT v FROM bot_meta WHERE k=?").bind(k).first())?.v || "";
const setMeta = (db, k, v) => db.prepare("INSERT INTO bot_meta(k,v) VALUES(?,?) ON CONFLICT(k) DO UPDATE SET v=excluded.v").bind(k, v).run();

// 15-character activation code. Only its hash is stored; a new one revokes the old one.
async function issueCode(env, uid, replace = true) {
  const db = env.DB, now = Date.now();
  if (!(await activeSub(db, uid, now))) {
    return send(env, uid, "⚠️ برای دریافت کد به اشتراک فعال نیاز داری.", [[{ text: "🛒 فروشگاه", callback_data: "plans" }]]);
  }
  const old = await db.prepare("SELECT created_at FROM bot_activation WHERE telegram_id=?").bind(uid).first();
  if (old && !replace) return;
  if (old && now - old.created_at < 60000) return send(env, uid, "⏳ برای کد جدید یک دقیقه صبر کن.");
  const abc = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
  const code = Array.from(crypto.getRandomValues(new Uint8Array(15)), x => abc[x % 32]).join("");
  await db.prepare("INSERT INTO bot_activation(telegram_id,code_hash,created_at) VALUES(?,?,?) ON CONFLICT(telegram_id) DO UPDATE SET code_hash=excluded.code_hash,created_at=excluded.created_at")
    .bind(uid, await sha(code), now).run();
  // The panel hands the server only to ids in this list.
  const ids = new Set((await meta(db, "testers")).split(",").filter(Boolean));
  await setMeta(db, "testers", [...ids.add(String(uid))].join(","));
  return tg(env, "sendMessage", {
    chat_id: uid, parse_mode: "HTML",
    text: `🔑 کد فعال‌سازی NEXORA\n\n<code>${code}</code>\n\nروی کد بزن تا کپی شود.\nبرنامه ← تنظیمات ← حساب NEXORA`,
    reply_markup: kb([[{ text: "🔄 کد جدید", callback_data: "code" }, { text: "🏠 خانه", callback_data: "home" }]])
  });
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

const fa = n => Number(n).toLocaleString("fa-IR");
const day = t => new Date(t).toLocaleDateString("fa-IR", { timeZone: "Asia/Tehran" });
const btn = (text, callback_data) => ({ text, callback_data });
const HOME = [btn("🏠 خانه", "home")];
const STATUS = { awaiting_payment: "⏳ منتظر پرداخت", review: "🔎 در حال بررسی", approved: "✅ تأیید شده", rejected: "❌ رد شده" };

// Notification failures must never undo or repeat a saved operation.
const safe = p => p.then(() => true, e => { console.error("NEXORA SEND FAILED", e.message); return false; });

// Edit the menu message in place; send a new one if that is not possible.
async function show(env, ctx, text, rows) {
  if (ctx.mid) {
    try {
      return await tg(env, "editMessageText", { chat_id: ctx.uid, message_id: ctx.mid, text, reply_markup: kb(rows) });
    } catch (e) {
      if (/not modified/.test(e.message)) return;
    }
  }
  return send(env, ctx.uid, text, rows);
}

async function home(env, ctx) {
  const now = Date.now();
  const s = await activeSub(env.DB, ctx.uid, now);
  const sub = s
    ? `🟢 اشتراک: فعال\n💎 پلن: ${s.plan_name}\n📅 انقضا: ${day(s.expires_at)} (${fa(Math.ceil((s.expires_at - now) / 86400000))} روز)`
    : "⚪️ اشتراک: ندارید";
  return show(env, ctx,
    `◼️ NEXORA TECHNOLOGIES\nConnect the Future.\n\nسلام ${ctx.name} 👋\n🆔 ${ctx.uid}\n\n${sub}`,
    [
      [btn("🛒 فروشگاه", "plans"), btn("💎 اشتراک من", "mysub")],
      [btn("🔑 کد فعال‌سازی", "code"), btn("🧾 سفارش‌ها", "orders")],
      [btn("📱 دستگاه‌های من", "devices"), btn("🎫 پشتیبانی", "support")],
      ...(admins(env).has(String(ctx.uid)) ? [[btn("👑 پنل مدیریت", "adm")]] : [])
    ]);
}

async function plans(env, ctx) {
  const { results } = await env.DB.prepare("SELECT id,name,duration_days,price_toman FROM bot_plans WHERE active=1 ORDER BY price_toman").all();
  return show(env, ctx, results.length ? "🛒 فروشگاه NEXORA\nیک پلن انتخاب کن:" : "فعلاً پلن فعالی وجود ندارد.",
    [...results.map(p => [btn(`💎 ${p.name} | ${fa(p.price_toman)} تومان`, `buy:${p.id}`)]), HOME]);
}

async function orders(env, ctx) {
  const { results } = await env.DB.prepare("SELECT public_id,plan_name,amount_toman,status,created_at FROM bot_orders WHERE telegram_id=? ORDER BY id DESC LIMIT 5").bind(ctx.uid).all();
  return show(env, ctx, "🧾 آخرین سفارش‌ها\n\n" + (results.map(o =>
    `${o.public_id} | ${o.plan_name}\n${fa(o.amount_toman)} تومان | ${day(o.created_at)}\n${STATUS[o.status] || o.status}`).join("\n\n") || "هنوز سفارشی نداری."), [HOME]);
}

async function devices(env, ctx) {
  const { results } = await env.DB.prepare("SELECT rowid AS n,install_id,last_seen FROM bot_app_links WHERE telegram_id=? ORDER BY created_at").bind(ctx.uid).all();
  return show(env, ctx, "📱 دستگاه‌های من\n\n" + (results.map(d => `• ${d.install_id.slice(0, 6)} | آخرین فعالیت: ${day(d.last_seen)}`).join("\n") || "دستگاهی متصل نیست."),
    [...results.map(d => [btn(`❌ حذف ${d.install_id.slice(0, 6)}`, `deldev:${d.n}`)]), [btn("🚫 ابطال کد ۱۵ کاراکتری", "revoke")], HOME]);
}

async function buy(env, ctx, planId) {
  const p = await env.DB.prepare("SELECT * FROM bot_plans WHERE id=? AND active=1").bind(planId).first();
  if (!p) return show(env, ctx, "این پلن دیگر فعال نیست.", [HOME]);
  // A repeated tap reuses the open order.
  let o = await env.DB.prepare("SELECT public_id,amount_toman FROM bot_orders WHERE telegram_id=? AND plan_id=? AND status='awaiting_payment'").bind(ctx.uid, planId).first();
  if (!o) {
    o = { public_id: "NX-" + crypto.randomUUID().slice(0, 8).toUpperCase(), amount_toman: p.price_toman };
    await env.DB.prepare("INSERT INTO bot_orders(public_id,telegram_id,plan_id,plan_name,duration_days,amount_toman,status,created_at) VALUES(?,?,?,?,?,?,'awaiting_payment',?)")
      .bind(o.public_id, ctx.uid, planId, p.name, p.duration_days, p.price_toman, Date.now()).run();
  }
  const pay = await env.DB.prepare("SELECT v FROM bot_meta WHERE k='payment_instructions'").first();
  return show(env, ctx, `🧾 سفارش ${o.public_id}\n💎 ${p.name} (${fa(p.duration_days)} روز)\n💳 ${fa(o.amount_toman)} تومان\n\n${pay?.v || "روش پرداخت هنوز تنظیم نشده است."}\n\n📎 پس از پرداخت، عکس رسید را بفرست.`,
    [[btn("⬅️ بازگشت", "plans")], HOME]);
}

async function toAdmins(env, file, o) {
  const sent = await Promise.all([...admins(env)].map(a => safe(tg(env, "sendPhoto", {
    chat_id: Number(a), photo: file,
    caption: `رسید سفارش ${o.public_id}\nکاربر: ${o.telegram_id}\nپلن: ${o.plan_name}\nمبلغ: ${fa(o.amount_toman)} تومان`,
    reply_markup: kb([[btn("✅ تأیید", `approve:${o.id}`), btn("❌ رد", `reject:${o.id}`)]])
  }))));
  return sent.some(Boolean);
}

async function receipt(env, ctx, file) {
  const o = await env.DB.prepare("SELECT * FROM bot_orders WHERE telegram_id=? AND status IN('awaiting_payment','review') ORDER BY status='awaiting_payment' DESC, id DESC LIMIT 1").bind(ctx.uid).first();
  if (!o) return send(env, ctx.uid, "سفارش در انتظار پرداخت پیدا نشد.", [HOME]);
  await env.DB.prepare("UPDATE bot_orders SET receipt_file_id=?,status='review' WHERE id=? AND status IN('awaiting_payment','review')").bind(file, o.id).run();
  const ok = await toAdmins(env, file, o);
  return send(env, ctx.uid, ok ? `✅ رسید سفارش ${o.public_id} برای بررسی ارسال شد.` : "⚠️ رسید ذخیره شد ولی به مدیر نرسید. کمی بعد دوباره بفرست.", [HOME]);
}

async function decide(env, ctx, act, id) {
  const o = await env.DB.prepare("SELECT * FROM bot_orders WHERE id=?").bind(id).first();
  const now = Date.now();
  const update = env.DB.prepare("UPDATE bot_orders SET status=?,decided_at=? WHERE id=? AND status='review'").bind(act === "approve" ? "approved" : "rejected", now, id);
  let changed;
  if (act === "approve") {
    // One transaction: the subscription is created only while the order is still in review.
    const [ins] = await env.DB.batch([
      env.DB.prepare(`INSERT INTO bot_subscriptions(telegram_id,order_id,plan_name,starts_at,expires_at,status,created_at)
        SELECT telegram_id,id,plan_name,s,s+duration_days*86400000,'active',? FROM (
          SELECT o.*, MAX(?, COALESCE((SELECT MAX(expires_at) FROM bot_subscriptions b WHERE b.telegram_id=o.telegram_id AND b.status='active'),0)) s
          FROM bot_orders o WHERE o.id=? AND o.status='review')`).bind(now, now, id),
      update
    ]);
    changed = ins.meta.changes;
  } else {
    changed = (await update.run()).meta.changes;
  }
  if (!changed) return send(env, ctx.uid, "این سفارش قبلاً بررسی شده است.");
  await safe(send(env, o.telegram_id, act === "approve"
    ? `✅ پرداخت سفارش ${o.public_id} تأیید شد و اشتراک فعال است.`
    : `❌ رسید سفارش ${o.public_id} رد شد. برای پیگیری به پشتیبانی پیام بده.`, [HOME]));
  if (act === "approve") await safe(issueCode(env, Number(o.telegram_id), false));
  return send(env, ctx.uid, act === "approve" ? "اشتراک فعال شد." : "سفارش رد شد.");
}

const BACK = [btn("⬅️ پنل مدیریت", "adm")];
const ASK = {
  setnode: "🌐 لینک سرور را بفرست (trojan / vless / vmess / ss)",
  addplan: "➕ بفرست: نام | روز | قیمت",
  setpay: "💳 متن روش پرداخت را بفرست",
  gift: "🎁 بفرست: شناسه‌کاربر تعداد‌روز"
};

async function adminMenu(env, ctx, data) {
  const db = env.DB, now = Date.now();
  await db.prepare("DELETE FROM bot_meta WHERE k=?").bind("ask:" + ctx.uid).run();
  const key = data.slice(4);
  if (ASK[key]) {
    await setMeta(db, "ask:" + ctx.uid, key);
    return show(env, ctx, ASK[key], [BACK]);
  }
  if (key === "pending") return adminCommand(env, ctx, "/pending");
  if (key === "off") await adminCommand(env, ctx, "/offnode");
  if (key === "me") await gift(env, ctx, ctx.uid, 7);
  if (key === "plans") {
    const { results } = await db.prepare("SELECT id,name,price_toman FROM bot_plans WHERE active=1").all();
    return show(env, ctx, "📦 برای حذف روی پلن بزن:", [...results.map(p => [btn(`🗑 ${p.name} | ${fa(p.price_toman)}`, `adm:del:${p.id}`)]), [btn("➕ پلن جدید", "adm:addplan")], BACK]);
  }
  if (key.startsWith("del:")) {
    await db.prepare("UPDATE bot_plans SET active=0 WHERE id=?").bind(Number(key.slice(4))).run();
    return adminMenu(env, ctx, "adm:plans");
  }
  const n = async (q, ...a) => fa((await db.prepare(q).bind(...a).first()).n);
  return show(env, ctx, `👑 پنل مدیریت NEXORA

👥 کاربران: ${await n("SELECT COUNT(*) n FROM bot_users")}
💎 اشتراک فعال: ${await n("SELECT COUNT(DISTINCT telegram_id) n FROM bot_subscriptions WHERE status='active' AND expires_at>?", now)}
🔎 رسید منتظر: ${await n("SELECT COUNT(*) n FROM bot_orders WHERE status='review'")}
🌐 سرور: ${(await meta(db, "test_node")) ? "🟢 تنظیم شده" : "🔴 تنظیم نشده"}`, [
    [btn("🔎 رسیدها", "adm:pending"), btn("📦 پلن‌ها", "adm:plans")],
    [btn("🌐 تنظیم سرور", "adm:setnode"), btn("⛔️ خاموشی سرور", "adm:off")],
    [btn("💳 روش پرداخت", "adm:setpay"), btn("🎁 هدیه اشتراک", "adm:gift")],
    [btn("🧪 ۷ روز برای خودم", "adm:me")],
    HOME
  ]);
}

async function gift(env, ctx, to, days) {
  const now = Date.now();
  await env.DB.prepare("INSERT INTO bot_subscriptions(telegram_id,order_id,plan_name,starts_at,expires_at,status,created_at) VALUES(?,0,'هدیه',?,?,'active',?)")
    .bind(to, now, now + days * 86400000, now).run();
  await safe(send(env, to, `🎁 اشتراک ${fa(days)} روزه فعال شد.`, [[btn("🔑 دریافت کد", "code")]]));
  return send(env, ctx.uid, "انجام شد.", [BACK]);
}

async function adminCommand(env, ctx, text) {
  if (text === "/admin") return adminMenu(env, ctx, "adm");
  const ask = await meta(env.DB, "ask:" + ctx.uid);
  if (ask && !text.startsWith("/")) {
    await env.DB.prepare("DELETE FROM bot_meta WHERE k=?").bind("ask:" + ctx.uid).run();
    if (ask === "gift") {
      const g = text.match(/^(\d+)\s+(\d{1,4})$/);
      return g ? gift(env, ctx, +g[1], +g[2]) : send(env, ctx.uid, "قالب نادرست است.", [BACK]);
    }
    text = `/${ask} ${text}`;
  }
  let m;
  if (text === "/admin") return send(env, ctx.uid, "⚙️ دستورهای مدیر\n/pending\n/addplan نام | روز | قیمت\n/plans_admin\n/delplan شناسه\n/setpay متن\n/setnode لینک\n/testers شناسه,شناسه\n/offnode\n/maxdevices عدد\n/reply شناسه‌کاربر متن");
  if (text === "/pending") {
    const { results } = await env.DB.prepare("SELECT * FROM bot_orders WHERE status='review' ORDER BY id LIMIT 10").all();
    for (const o of results) await toAdmins({ ...env, ADMIN_IDS: String(ctx.uid) }, o.receipt_file_id, o);
    return send(env, ctx.uid, `در انتظار بررسی: ${fa(results.length)}`);
  }
  if ((m = text.match(/^\/addplan\s+([^|]+)\|\s*(\d+)\s*\|\s*(\d+)$/)) && +m[2] > 0 && +m[3] > 0) {
    await env.DB.prepare("INSERT INTO bot_plans(name,duration_days,price_toman,created_at) VALUES(?,?,?,?)").bind(m[1].trim(), +m[2], +m[3], Date.now()).run();
    return send(env, ctx.uid, "پلن اضافه شد.");
  }
  if (text === "/plans_admin") {
    const { results } = await env.DB.prepare("SELECT id,name,price_toman,active FROM bot_plans").all();
    return send(env, ctx.uid, results.map(p => `${p.id}) ${p.name} | ${fa(p.price_toman)} ${p.active ? "🟢" : "🔴"}`).join("\n") || "پلنی نیست.");
  }
  if ((m = text.match(/^\/delplan\s+(\d+)$/))) {
    await env.DB.prepare("UPDATE bot_plans SET active=0 WHERE id=?").bind(+m[1]).run();
    return send(env, ctx.uid, "پلن غیرفعال شد.");
  }
  if ((m = text.match(/^\/setpay\s+([\s\S]+)$/))) {
    await env.DB.prepare("INSERT INTO bot_meta(k,v) VALUES('payment_instructions',?) ON CONFLICT(k) DO UPDATE SET v=excluded.v").bind(m[1]).run();
    return send(env, ctx.uid, "روش پرداخت ذخیره شد.");
  }
  if ((m = text.match(/^\/maxdevices\s+([1-9]\d?)$/))) {
    await env.DB.prepare("INSERT INTO bot_meta(k,v) VALUES('max_devices',?) ON CONFLICT(k) DO UPDATE SET v=excluded.v").bind(m[1]).run();
    return send(env, ctx.uid, "ذخیره شد.");
  }
  if ((m = text.match(/^\/(setnode|testers)\s+(\S+)$/))) {
    const [, cmd, v] = m;
    if (cmd === "setnode" ? !/^(trojan|vless|vmess|ss):\/\//.test(v) : !/^\d+(,\d+)*$/.test(v)) return send(env, ctx.uid, "مقدار نادرست است.");
    if (cmd === "setnode" && /^(vless|trojan):/.test(v) && !/[?&]security=(tls|reality)/.test(v) && !/[?&]encryption=(?!none)/.test(v) && !(v.startsWith("trojan:") && !/security=none/.test(v))) {
      return send(env, ctx.uid, "❌ این لینک رمزنگاری ندارد و موتور برنامه آن را رد می‌کند. لینک TLS یا REALITY بفرست.");
    }
    await env.DB.prepare("INSERT INTO bot_meta(k,v) VALUES(?,?) ON CONFLICT(k) DO UPDATE SET v=excluded.v").bind(cmd === "setnode" ? "test_node" : "testers", v).run();
    return send(env, ctx.uid, "ذخیره شد.");
  }
  if (text === "/offnode") {
    await env.DB.prepare("DELETE FROM bot_meta WHERE k='test_node'").run();
    return send(env, ctx.uid, "اتصال آزمایشی خاموش شد.");
  }
  if ((m = text.match(/^\/reply\s+(\d+)\s+([\s\S]+)$/))) {
    const ok = await safe(send(env, +m[1], `🎫 پاسخ پشتیبانی NEXORA:\n${m[2]}`));
    return send(env, ctx.uid, ok ? "ارسال شد." : "ارسال نشد.");
  }
  return send(env, ctx.uid, "دستور نادرست است. /admin");
}

async function handleMessage(env, msg) {
  const uid = msg.from.id, now = Date.now(), text = (msg.text || "").trim();
  const ctx = { uid, name: msg.from.first_name || "" };
  await env.DB.prepare("INSERT INTO bot_users(telegram_id,username,first_name,created_at,last_seen) VALUES(?,?,?,?,?) ON CONFLICT(telegram_id) DO UPDATE SET username=excluded.username,first_name=excluded.first_name,last_seen=excluded.last_seen")
    .bind(uid, msg.from.username || "", ctx.name, now, now).run();
  if (text === "/start store") return plans(env, ctx);
  if (/^\/start(\s|$)/.test(text)) return home(env, ctx);
  if (/^\/(link|code)(?:@\w+)?$/.test(text)) return issueCode(env, uid);
  if (text === "/plans") return plans(env, ctx);
  if (msg.photo?.length) return receipt(env, ctx, msg.photo[msg.photo.length - 1].file_id);
  if (text === "/support") return send(env, uid, "🎫 پیامت را بنویس تا برای پشتیبانی ارسال شود.", [HOME]);
  if (admins(env).has(String(uid))) return adminCommand(env, ctx, text);
  if (text && !text.startsWith("/")) {
    await env.DB.prepare("INSERT INTO bot_support(telegram_id,message,created_at) VALUES(?,?,?)").bind(uid, text, now).run();
    for (const a of admins(env)) await safe(send(env, Number(a), `پیام پشتیبانی از ${uid}:\n${text}\n\nپاسخ: /reply ${uid} متن`));
    return send(env, uid, "✅ پیامت ثبت شد.", [HOME]);
  }
  return home(env, ctx);
}

async function callback(env, q) {
  const uid = q.from.id, data = q.data || "";
  const ctx = { uid, name: q.from.first_name || "", mid: q.message?.text ? q.message.message_id : null };
  await safe(tg(env, "answerCallbackQuery", { callback_query_id: q.id }));
  if (data === "home") return home(env, ctx);
  if (data === "plans") return plans(env, ctx);
  if (data === "orders") return orders(env, ctx);
  if (data === "devices") return devices(env, ctx);
  if (data.startsWith("deldev:")) {
    await env.DB.prepare("DELETE FROM bot_app_links WHERE rowid=? AND telegram_id=?").bind(Number(data.slice(7)), uid).run();
    return devices(env, ctx);
  }
  if (data === "revoke") {
    await env.DB.prepare("DELETE FROM bot_activation WHERE telegram_id=?").bind(uid).run();
    return show(env, ctx, "کد ۱۵ کاراکتری باطل شد. از دکمه «کد فعال‌سازی» کد جدید بگیر.", [HOME]);
  }
  if (data === "mysub") {
    const s = await activeSub(env.DB, uid, Date.now());
    return show(env, ctx, s ? `💎 ${s.plan_name}\n📅 انقضا: ${day(s.expires_at)}` : "اشتراک فعالی نداری.", [[btn("🛒 خرید / تمدید", "plans")], HOME]);
  }
  if (data === "code") return issueCode(env, uid);
  if (data.startsWith("adm") && admins(env).has(String(uid))) return adminMenu(env, ctx, data);
  if (data === "support") return show(env, ctx, "🎫 پیامت را بنویس تا برای پشتیبانی ارسال شود.", [HOME]);
  if (data.startsWith("buy:")) return buy(env, ctx, Number(data.slice(4)));
  const m = data.match(/^(approve|reject):(\d+)$/);
  if (m && admins(env).has(String(uid))) return decide(env, ctx, m[1], Number(m[2]));
  return send(env, uid, "دستور نامعتبر است.");
}

export default {
  async fetch(request, env) {
    const u = new URL(request.url);

    if (request.method === "GET" && u.pathname === "/health") {
      let database = false;
      try { database = !!(await env.DB.prepare("SELECT 1 AS ok").first()); } catch {}
      return json({ ok: database, service: "nexora-bot", database }, database ? 200 : 503);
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

        await ensureSchema(env.DB);
        await saveBotName(env);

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
