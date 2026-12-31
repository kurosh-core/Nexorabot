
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

function owners(env) {
  return new Set(
    (env.ADMIN_IDS || "")
      .split(",")
      .map(x => x.trim())
      .filter(Boolean)
  );
}

async function tgRaw(env, method, payload) {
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
  const done = await db.prepare("SELECT v FROM bot_meta WHERE k='schema_v'").first().catch(() => null);
  if (done?.v === "3") return;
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

  sql.push("CREATE TABLE IF NOT EXISTS bot_tickets (id INTEGER PRIMARY KEY AUTOINCREMENT, telegram_id INTEGER NOT NULL, category TEXT NOT NULL, status TEXT NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL)",
    "CREATE TABLE IF NOT EXISTS bot_ticket_msgs (id INTEGER PRIMARY KEY AUTOINCREMENT, ticket_id INTEGER NOT NULL, from_admin INTEGER NOT NULL, text TEXT NOT NULL, created_at INTEGER NOT NULL)");
  for (const q of sql) await db.prepare(q).run();
  if (!(await meta(db, "devices_v5"))) { await setMeta(db, "max_devices", "5"); await setMeta(db, "devices_v5", "1"); }
  await db.prepare("CREATE TABLE IF NOT EXISTS bot_servers (id INTEGER PRIMARY KEY AUTOINCREMENT, link TEXT NOT NULL UNIQUE, operator TEXT NOT NULL, created_at INTEGER NOT NULL)").run();
  await setMeta(db, "schema_v", "3");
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
const setMeta = (db, k, v) => (cache.delete(k), db.prepare("INSERT INTO bot_meta(k,v) VALUES(?,?) ON CONFLICT(k) DO UPDATE SET v=excluded.v").bind(k, v).run());

// 15-character activation code. Only its hash is stored; a new one revokes the old one.
async function issueCode(env, uid, replace = true) {
  const db = env.DB, now = Date.now();
  if (!(await activeSub(db, uid, now))) {
    await db.prepare("INSERT INTO bot_subscriptions(telegram_id,order_id,plan_name,starts_at,expires_at,status,created_at) VALUES(?,0,'رایگان',?,?,'active',?)")
      .bind(uid, now, now + 30 * 86400000, now).run();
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
    text: `🔑 کد فعال‌سازی NEXORA\n\n<code>${code}</code>\n\nروی کد بزن تا کپی شود. (تا ۵ دستگاه)\nبرنامه ← تنظیمات ← حساب NEXORA`,
    reply_markup: kb([[{ text: "🔄 کد جدید", callback_data: "code" }, { text: "🏠 خانه", callback_data: "home" }]])
  });
}

// ---------- NEXORA PRO: colours, help centre, tickets, admin ----------
const THEMES = { mix: "🌈 ترکیبی", primary: "🔵 آبی", success: "🟢 سبز", danger: "🔴 قرمز", none: "⚫️ ساده" };

const EN = [["فروشگاه","Store"],["اشتراک من","My plan"],["سرور رایگان","Free server"],["دریافت کد رایگان","Get free code"],["کد فعال‌سازی NEXORA","NEXORA activation code"],["کد فعال‌سازی","Activation code"],["کد جدید","New code"],["روی کد بزن تا کپی شود. (تا ۵ دستگاه)","Tap the code to copy. (up to 5 devices)"],["برنامه ← تنظیمات ← حساب NEXORA","Enter it in the app."],["دستگاه‌های من","My devices"],["پشتیبانی","Support"],["زمان باقی‌مانده","Time left"],["راهنما","Help"],["رنگ دکمه‌ها","Button colors"],["خانه","Home"],["تیکت‌های من","My tickets"],["موضوع تیکت را انتخاب کن:","Choose a topic:"],["مشکل یا پیامت را در یک پیام بنویس.","Write your message."],["انصراف","Cancel"],["ثبت شد","created"],["تیکت","Ticket"],["مشاهده","View"],["پاسخ","Reply"],["بستن","Close"],["بازگشایی","Reopen"],["اتصال","Connection"],["پرداخت","Payment"],["اشتراک: فعال","Plan: active"],["اشتراک: ندارید","Plan: none"],["انقضا","Expires"],["سلام","Hello"],["ارسال شد","Sent"],["عضو شدم","I joined"],["عضویت در کانال","Join channel"],["برای استفاده از ربات اول در کانال ما عضو شو.","Join our channel first."]];
const toEn = t => EN.reduce((x, [fa, en]) => x.split(fa).join(en), t);
const cache = new Map();
async function cached(env, k) {
  const c = cache.get(k);
  if (c && Date.now() - c.at < 5000) return c.v;
  const v = await meta(env.DB, k);
  cache.set(k, { v, at: Date.now() });
  return v;
}

async function tg(env, method, payload) {
  const rows = payload?.reply_markup?.inline_keyboard;
  if (rows) {
    const theme = (await cached(env, "style:" + payload.chat_id)) || "mix";
    const auto = t => /^(❌|🗑|⛔|🚫)/u.test(t) ? "danger" : /^(✅|➕|💎|🛒|🎁)/u.test(t) ? "success" : "primary";
    const paint = b => theme === "none" ? b : { ...b, style: theme === "mix" ? auto(b.text) : theme };
    payload = { ...payload, reply_markup: { inline_keyboard: rows.map(r => r.map(paint)) } };
  }
  if (payload?.chat_id && !admins(env).has(String(payload.chat_id)) && (await cached(env, "lang:" + payload.chat_id)) === "en") {
    for (const k of ["text", "caption"]) if (payload[k]) payload = { ...payload, [k]: toEn(payload[k]) };
    const kbd = payload.reply_markup?.inline_keyboard;
    if (kbd) payload = { ...payload, reply_markup: { inline_keyboard: kbd.map(r => r.map(b => ({ ...b, text: toEn(b.text) }))) } };
  }
  return tgRaw(env, method, payload);
}

const pairs = list => list.reduce((a, b, i) => (i % 2 ? a[a.length - 1].push(b) : a.push([b]), a), []);

const HELP = {
  "شروع": [["NEXORA چیست؟", "سرویس اشتراک و برنامه اتصال NEXORA."], ["چطور شروع کنم؟", "پلن بخر، کد فعال‌سازی بگیر و در برنامه وارد کن."], ["کد را کجا وارد کنم؟", "برنامه ← خانه ← کد فعال‌سازی."], ["نصب برنامه", "فایل APK رسمی را نصب کن."]],
  "اتصال": [["وصل نمی‌شود", "اینترنت را بررسی کن، برنامه را ببند و دوباره اتصال بزن."], ["سرعت کم است", "از ابزارهای برنامه تست سرعت بگیر و با دیتا و Wi-Fi مقایسه کن."], ["باتری", "در تنظیمات گوشی، محدودیت باتری برنامه را بردار."], ["قطع شدن مداوم", "VPN همیشه‌روشن را فعال کن."]],
  "حساب": [["کد ۱۵ کاراکتری", "کد ورود دستگاه است؛ به کسی نده."], ["کد گم شد", "از منوی خانه کد جدید بگیر؛ کد قبلی باطل می‌شود."], ["حذف دستگاه", "دستگاه‌های من ← حذف."], ["سقف دستگاه", "اگر پر است یکی را حذف کن."]]
};
const CATS = { conn: "📡 اتصال", pay: "💳 پرداخت", sub: "💎 اشتراک", code: "🔑 فعال‌سازی", bug: "🐞 گزارش خطا", idea: "💡 پیشنهاد", other: "📝 سایر" };
const TSTAT = { open: "🟠 باز", answered: "🟢 پاسخ داده شده", closed: "⚫️ بسته" };

async function ticketView(env, ctx, id) {
  const isAdmin = admins(env).has(String(ctx.uid));
  const t = await env.DB.prepare("SELECT * FROM bot_tickets WHERE id=?").bind(id).first();
  if (!t || (!isAdmin && t.telegram_id !== ctx.uid)) return show(env, ctx, "تیکت پیدا نشد.", [HOME]);
  const { results } = await env.DB.prepare("SELECT from_admin,text FROM bot_ticket_msgs WHERE ticket_id=? ORDER BY id DESC LIMIT 8").bind(id).all();
  const chat = results.reverse().map(m => `${m.from_admin ? "🛡 پشتیبانی" : "👤 کاربر"}: ${m.text.slice(0, 350)}`).join("\n\n");
  const rows = [[btn("✍️ پاسخ", `t:reply:${id}`), t.status === "closed" ? btn("✅ بازگشایی", `t:open:${id}`) : btn("❌ بستن تیکت", `t:close:${id}`)]];
  if (isAdmin) rows.push([btn("👤 کاربر", `a:user:${t.telegram_id}`), btn("⬅️ تیکت‌ها", "a:tickets:open")]);
  else rows.push([btn("⬅️ تیکت‌های من", "t:mine")]);
  return show(env, ctx, `🎫 تیکت #${id} | ${CATS[t.category]}\n${TSTAT[t.status]}\n\n${chat}`, [...rows, HOME]);
}

// Handles a message the bot is waiting for. Returns false when nothing is pending.
async function pending(env, ctx, text) {
  const ask = await meta(env.DB, "ask:" + ctx.uid);
  const m = ask.match(/^(tnew|treply|amsg|bcast|srv|banid|newadmin):?(\w*)$/);
  if (!m || !text || text.startsWith("/")) return false;
  const [, kind, arg] = m, db = env.DB, now = Date.now(), isAdmin = admins(env).has(String(ctx.uid));
  if (kind !== "srv") await db.prepare("DELETE FROM bot_meta WHERE k=?").bind("ask:" + ctx.uid).run();
  if (kind === "tnew") {
    const r = await db.prepare("INSERT INTO bot_tickets(telegram_id,category,status,created_at,updated_at) VALUES(?,?,'open',?,?)").bind(ctx.uid, arg, now, now).run();
    const id = r.meta.last_row_id;
    await db.prepare("INSERT INTO bot_ticket_msgs(ticket_id,from_admin,text,created_at) VALUES(?,0,?,?)").bind(id, text, now).run();
    for (const a of admins(env)) await safe(send(env, Number(a), `🎫 تیکت جدید #${id} | ${CATS[arg]}\n\n${text.slice(0, 500)}`, [[btn("📂 باز کردن تیکت", `t:view:${id}`)]]));
    await send(env, ctx.uid, `✅ تیکت #${id} ثبت شد.`, [[btn("📂 مشاهده", `t:view:${id}`)], HOME]);
  } else if (kind === "treply") {
    const t = await db.prepare("SELECT * FROM bot_tickets WHERE id=?").bind(Number(arg)).first();
    if (!t || (!isAdmin && t.telegram_id !== ctx.uid)) return false;
    const staff = isAdmin && t.telegram_id !== ctx.uid;
    await db.prepare("INSERT INTO bot_ticket_msgs(ticket_id,from_admin,text,created_at) VALUES(?,?,?,?)").bind(t.id, staff ? 1 : 0, text, now).run();
    await db.prepare("UPDATE bot_tickets SET status=?,updated_at=? WHERE id=?").bind(staff ? "answered" : "open", now, t.id).run();
    for (const to of staff ? [t.telegram_id] : [...admins(env)].map(Number)) await safe(send(env, to, `💬 پاسخ جدید در تیکت #${t.id}:\n${text.slice(0, 500)}`, [[btn("📂 باز کردن", `t:view:${t.id}`)]]));
    await send(env, ctx.uid, "✅ ارسال شد.", [[btn("📂 تیکت", `t:view:${t.id}`)], HOME]);
  } else if (isAdmin && kind === "banid") {
    const ok = /^\d{3,15}$/.test(text) && (await setBan(env, Number(text), true));
    await send(env, ctx.uid, ok ? "✅ بن شد." : "شناسه نادرست است (مدیر بن نمی‌شود).", [[btn("⛔️ بن‌شده‌ها", "a:banned")], BACK]);
  } else if (kind === "newadmin" && owners(env).has(String(ctx.uid))) {
    const ok = /^\d{3,15}$/.test(text);
    if (ok) await saveAdmins(env, [...new Set([...extraAdmins, text])]);
    await send(env, ctx.uid, ok ? "✅ مدیر اضافه شد." : "شناسه نادرست است.", [[btn("👮 مدیرها", "mgr")], BACK]);
  } else if (isAdmin && kind === "srv") {
    await addServers(env, ctx, arg, text);
  } else if (isAdmin && kind === "amsg") {
    const ok = await safe(send(env, Number(arg), `📩 پیام مدیریت NEXORA:\n${text}`));
    await send(env, ctx.uid, ok ? "✅ ارسال شد." : "ارسال نشد.", [BACK]);
  } else if (isAdmin && kind === "bcast") {
    await setMeta(db, "bcast", text);
    await send(env, ctx.uid, `پیش‌نمایش:\n\n${text}`, [[btn("✅ ارسال به همه", "a:send"), btn("❌ لغو", "adm")]]);
  }
  return true;
}

// Forced channel membership. The bot must be an admin of the channel.
const memberUntil = new Map();
async function joined(env, uid) {
  if (memberUntil.get(uid) > Date.now()) return true;
  const ch = (await meta(env.DB, "channel")) || "@NEXORAConnect1";
  if (ch === "off" || admins(env).has(String(uid))) return true;
  try {
    const m = await tgRaw(env, "getChatMember", { chat_id: ch, user_id: uid });
    const status = (m?.result || m)?.status;
    if (status !== "left" && status !== "kicked") { memberUntil.set(uid, Date.now() + 60000); await setAccess(env, uid, true); return true; }
    await setAccess(env, uid, false);
  } catch (e) { console.error("NEXORA JOIN", e.message); return true; }
  await send(env, uid, "🔒 برای استفاده از ربات اول در کانال ما عضو شو.", [[{ text: "📣 عضویت در کانال", url: "https://t.me/" + ch.slice(1) }], [btn("✅ عضو شدم", "home")]]);
  return false;
}

async function remaining(env, ctx) {
  const now = Date.now(), s = await activeSub(env.DB, ctx.uid, now);
  if (!s) return show(env, ctx, "اشتراک فعالی نداری.", [[btn("🎁 دریافت کد رایگان", "code")], HOME]);
  const left = s.expires_at - now, total = Math.max(s.expires_at - s.starts_at, left);
  const full = Math.max(1, Math.round(left / total * 10));
  return show(env, ctx, `⏳ باقی‌مانده اشتراک\n\n${"🟩".repeat(full)}${"⬜️".repeat(10 - full)}\n${fa(Math.floor(left / 86400000))} روز و ${fa(Math.floor(left % 86400000 / 3600000))} ساعت\n📅 پایان: ${day(s.expires_at)}\n📊 حجم: اندازه‌گیری نمی‌شود`,
    [[btn("🔄 به‌روزرسانی", "left"), btn("📱 دستگاه‌ها", "devices")], HOME]);
}

const OPS = { mci: "📶 همراه اول", mtn: "📶 ایرانسل", rtl: "📶 رایتل", wifi: "🏠 وای‌فای / سایر" };
const SERVER_GROUPS = { ...OPS, all: "🌍 همه اوپراتورها", meli: "🇮🇷 نت ملی", admin: "👑 مخصوص ادمین‌ها" };

const askOperator = (env, ctx) => show(env, ctx, "📡 اینترنت شما کدام است؟", [...pairs(Object.entries(OPS).map(([k, v]) => btn(v, `op:${k}`))), HOME]);

async function serverMenu(env, ctx, data) {
  const db = env.DB, [, act, arg] = data.split(":");
  await db.prepare("DELETE FROM bot_meta WHERE k=?").bind("ask:" + ctx.uid).run();
  await setMeta(db, "admins", [...admins(env)].join(","));
  if (act === "add" && SERVER_GROUPS[arg]) {
    await setMeta(db, "ask:" + ctx.uid, "srv:" + arg);
    return show(env, ctx, `${SERVER_GROUPS[arg]}\n\nلینک سرور (هر کدام در یک خط) یا یک لینک ساب https بفرست.\nلینک ساب، سرورهای قبلی همین گروه را جایگزین می‌کند.`, [[btn("❌ انصراف", "srv")]]);
  }
  if (act === "sync" && SERVER_GROUPS[arg]) {
    const url = await meta(db, "sub:" + arg);
    if (url) return addServers(env, ctx, arg, url);
  }
  if (act === "del") await db.prepare("DELETE FROM bot_servers WHERE id=?").bind(Number(arg)).run();
  const { results } = await db.prepare("SELECT id,link,operator FROM bot_servers ORDER BY operator,id LIMIT 100").all();
  const subs = (await db.prepare("SELECT k FROM bot_meta WHERE k LIKE 'sub:%'").all()).results;
  const host = l => l.match(/@([^?#/]+)/)?.[1]?.slice(0, 28) || l.slice(0, 10);
  return show(env, ctx, `🖥 سرورها (${fa(results.length)})\n📲 به کاربر عادی: ${fa(results.filter(r => r.operator !== "admin").length)} | به مدیر: ${fa(results.length)}\nبرای افزودن، گروه را انتخاب کن. برای حذف روی 🗑 بزن.`, [
    ...pairs(Object.entries(SERVER_GROUPS).map(([k, v]) => btn("➕ " + v, `srv:add:${k}`))),
    [btn("📊 وضعیت سرورها", "srv:status"), btn("📣 خبر سرور جدید", "srv:announce")],
    ...subs.map(r => [btn(`🔄 به‌روزرسانی ساب: ${SERVER_GROUPS[r.k.slice(4)]}`, `srv:sync:${r.k.slice(4)}`)]),
    ...results.slice(0, 80).map(r => [btn(`🗑 ${SERVER_GROUPS[r.operator]} | ${host(r.link)}`, `srv:del:${r.id}`)]), BACK]);
}

async function addServers(env, ctx, group, text) {
  let ok = 0, bad = 0;
  let links = text.split(/\s+/).filter(Boolean);
  const sub = links.length === 1 && /^https?:\/\//.test(links[0]) ? links[0] : "";
  if (sub) {
    try { links = await readSub(sub); }
    catch (e) { return send(env, ctx.uid, "❌ لینک ساب خوانده نشد: " + e.message, [BACK]); }
    await setMeta(env.DB, "sub:" + group, sub);
  }
  const rows = [];
  for (const link of links) {
    const plain = /^vless:/.test(link) ? !/[?&]security=(tls|reality)/.test(link) && !/[?&]encryption=(?!none)/.test(link) : /^trojan:/.test(link) && /security=none/.test(link);
    if (!/^(trojan|vless|vmess|ss):\/\//.test(link) || plain) { bad++; continue; }
    rows.push(env.DB.prepare("INSERT INTO bot_servers(link,operator,created_at) VALUES(?,?,?) ON CONFLICT(link) DO UPDATE SET operator=excluded.operator").bind(link, group, Date.now()));
    ok++;
  }
  // A subscription replaces the servers of its group.
  if (sub && ok) rows.unshift(env.DB.prepare("DELETE FROM bot_servers WHERE operator=?").bind(group));
  if (rows.length) await env.DB.batch(rows);
  return send(env, ctx.uid, `✅ اضافه شد: ${fa(ok)}\n❌ رد شد (نامعتبر یا بدون رمزنگاری): ${fa(bad)}`, [[btn("🖥 سرورها", "srv")], BACK]);
}

async function health(env, ctx) {
  const start = Date.now();
  await env.DB.prepare("SELECT 1 AS ok").first();
  const dbMs = Date.now() - start;
  const r = await tgRaw(env, "getWebhookInfo", {});
  const info = r?.result || r || {};
  return show(env, ctx, `🩺 وضعیت ربات\nدیتابیس: ${dbMs} ms\nپیام‌های در صف: ${info.pending_update_count ?? "-"}\nآخرین خطا: ${info.last_error_message || "ندارد"}${info.last_error_date ? "\n" + new Date(info.last_error_date * 1000).toLocaleString("fa-IR", { timeZone: "Asia/Tehran" }) : ""}`, [[btn("🔄 دوباره", "srv:health")], BACK]);
}

const isBanned = async (env, uid) => (await meta(env.DB, "ban:" + uid)) === "1";
// Leaving the channel suspends the subscription; rejoining restores it. A ban is separate.
const setAccess = async (env, uid, ok) => {
  if (ok) return;
  await env.DB.prepare("DELETE FROM bot_subscriptions WHERE telegram_id=? AND status<>'banned'").bind(Number(uid)).run();
  await env.DB.prepare("DELETE FROM bot_activation WHERE telegram_id=?").bind(Number(uid)).run();
};

async function setBan(env, uid, ban) {
  if (admins(env).has(String(uid))) return false;
  if (ban) await setMeta(env.DB, "ban:" + uid, "1");
  else await env.DB.prepare("DELETE FROM bot_meta WHERE k=?").bind("ban:" + uid).run();
  cache.delete("ban:" + uid);
  if (ban) await env.DB.prepare("UPDATE bot_subscriptions SET status='banned' WHERE telegram_id=? AND status IN('active','suspended')").bind(Number(uid)).run();
  else await env.DB.prepare("UPDATE bot_subscriptions SET status='active' WHERE telegram_id=? AND status='banned'").bind(Number(uid)).run();
  return true;
}

// Ask Telegram to report channel joins and leaves (the bot must be a channel admin).
async function watchChannel(env) {
  if (await meta(env.DB, "hook_members")) return;
  try {
    const r = await tgRaw(env, "getWebhookInfo", {});
    const url = (r?.result || r)?.url;
    if (!url) return;
    await tgRaw(env, "setWebhook", { url, secret_token: env.WEBHOOK_SECRET, allowed_updates: ["message", "callback_query", "chat_member"] });
    await setMeta(env.DB, "hook_members", "1");
  } catch (e) { console.error("NEXORA HOOK", e.message); }
}

async function memberChanged(env, change) {
  const ch = (await meta(env.DB, "channel")) || "@NEXORAConnect1";
  const uid = change.new_chat_member?.user?.id;
  if (!uid || ch === "off" || "@" + (change.chat?.username || "").toLowerCase() !== ch.toLowerCase() || admins(env).has(String(uid))) return;
  const left = ["left", "kicked"].includes(change.new_chat_member.status);
  memberUntil.delete(uid);
  await setAccess(env, uid, !left);
  if (left) await safe(send(env, uid, "⛔️ از کانال خارج شدی و اشتراکت حذف شد. دوباره عضو شو و کد جدید بگیر.", [[{ text: "📣 عضویت در کانال", url: "https://t.me/" + ch.slice(1) }]]));
}

// Downloads a subscription link and returns its server links.
async function readSub(url) {
  const res = await fetch(url, { headers: { "User-Agent": "v2rayNG" } });
  if (!res.ok) throw new Error("HTTP " + res.status);
  let body = (await res.text()).trim();
  if (!body.includes("://")) body = atob(body.replace(/\s/g, "").replace(/-/g, "+").replace(/_/g, "/"));
  return body.split(/\s+/).filter(l => l.includes("://")).slice(0, 100);
}

let extraAdmins = [];
const admins = env => new Set([...owners(env), ...extraAdmins]);
async function loadAdmins(env) {
  extraAdmins = (await meta(env.DB, "extra_admins")).split(",").filter(Boolean);
}
async function saveAdmins(env, list) {
  await setMeta(env.DB, "extra_admins", list.join(","));
  extraAdmins = list;
  await setMeta(env.DB, "admins", [...admins(env)].join(","));
}

// Only the owners (ADMIN_IDS) may add or remove admins.
async function adminList(env, ctx, data) {
  if (!owners(env).has(String(ctx.uid))) return show(env, ctx, "فقط مالک ربات می‌تواند مدیرها را تغییر دهد.", [BACK]);
  const [, act, arg] = data.split(":");
  await env.DB.prepare("DELETE FROM bot_meta WHERE k=?").bind("ask:" + ctx.uid).run();
  if (act === "add") {
    await setMeta(env.DB, "ask:" + ctx.uid, "newadmin");
    return show(env, ctx, "➕ شناسه عددی مدیر جدید را بفرست.", [BACK]);
  }
  if (act === "del") await saveAdmins(env, extraAdmins.filter(x => x !== arg));
  return show(env, ctx, `👮 مدیرها\nمالک: ${[...owners(env)].join("، ")}\nبرای حذف روی مدیر بزن.`,
    [...extraAdmins.map(x => [btn(`🗑 ${x}`, `mgr:del:${x}`)]), [btn("➕ افزودن مدیر", "mgr:add")], BACK]);
}

// Codes that only ever receive the admin servers. Each is a separate account with a negative id.
async function adminCodes(env, ctx, data) {
  const db = env.DB, now = Date.now(), [, act, arg] = data.split(":");
  if (act === "new") {
    const id = -now;
    const abc = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
    const code = Array.from(crypto.getRandomValues(new Uint8Array(15)), x => abc[x % 32]).join("");
    await db.batch([
      db.prepare("INSERT INTO bot_activation(telegram_id,code_hash,created_at) VALUES(?,?,?)").bind(id, await sha(code), now),
      db.prepare("INSERT INTO bot_subscriptions(telegram_id,order_id,plan_name,starts_at,expires_at,status,created_at) VALUES(?,0,'ادمین',?,?,'active',?)").bind(id, now, now + 365 * 86400000, now)
    ]);
    const testers = new Set((await meta(db, "testers")).split(",").filter(Boolean));
    await setMeta(db, "testers", [...testers.add(String(id))].join(","));
    return tg(env, "sendMessage", { chat_id: ctx.uid, parse_mode: "HTML", text: `👑 کد ادمین (تا ۵ دستگاه، فقط سرور ادمین)\n\n<code>${code}</code>\n\nفقط همین یک بار نمایش داده می‌شود.`, reply_markup: kb([[btn("👑 کدهای ادمین", "vip")], BACK]) });
  }
  if (act === "del" && Number(arg) < 0) {
    await db.batch(["bot_activation", "bot_subscriptions", "bot_app_links"].map(t => db.prepare(`DELETE FROM ${t} WHERE telegram_id=?`).bind(Number(arg))));
  }
  const { results } = await db.prepare("SELECT telegram_id,created_at FROM bot_activation WHERE telegram_id<0 ORDER BY created_at DESC LIMIT 20").all();
  return show(env, ctx, `👑 کدهای ادمین: ${fa(results.length)}\nبرای ابطال روی کد بزن.`,
    [[btn("➕ ساخت کد ادمین", "vip:new")], ...results.map(r => [btn(`🗑 ساخته ${day(r.created_at)} | ${String(r.telegram_id).slice(-4)}`, `vip:del:${r.telegram_id}`)]), BACK]);
}

// Puts /start in Telegram's menu button.
async function setCommands(env) {
  if (await meta(env.DB, "commands_v1")) return;
  try {
    await tgRaw(env, "setMyCommands", { commands: [{ command: "start", description: "🏠 شروع / منوی اصلی" }, { command: "code", description: "🔑 دریافت کد رایگان" }, { command: "support", description: "🎫 پشتیبانی" }] });
    await tgRaw(env, "setChatMenuButton", { menu_button: { type: "commands" } });
    await setMeta(env.DB, "commands_v1", "1");
  } catch (e) { console.error("NEXORA COMMANDS", e.message); }
}

async function serverStatus(env, ctx, data) {
  const db = env.DB, page = Number(data.split(":")[2]) || 0;
  await db.prepare("CREATE TABLE IF NOT EXISTS bot_server_status (link TEXT PRIMARY KEY, ok_at INTEGER, fail_at INTEGER, used_at INTEGER, ms INTEGER)").run();
  const { results } = await db.prepare("SELECT s.link,s.operator,t.ok_at,t.fail_at,t.used_at,t.ms FROM bot_servers s LEFT JOIN bot_server_status t ON t.link=s.link ORDER BY s.id").all();
  const when = t => t ? new Date(t).toLocaleString("fa-IR", { timeZone: "Asia/Tehran", month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit" }) : "-";
  const icon = r => !r.ok_at && !r.fail_at ? "⚪️" : (r.fail_at || 0) > (r.ok_at || 0) ? "🔴" : "🟢";
  const lines = results.slice(page * 8, page * 8 + 8).map((r, i) => `${icon(r)} ${fa(page * 8 + i + 1)}) ${r.link.match(/@([^?#/]+)/)?.[1]?.slice(0, 32) || r.link.slice(0, 12)}\n${SERVER_GROUPS[r.operator]} | پینگ: ${r.ms ? fa(r.ms) : "-"}\nآخرین اتصال: ${when(r.used_at)} | آخرین قطعی: ${when(r.fail_at)}`);
  const nav = [page ? btn("◀️ قبلی", `srv:status:${page - 1}`) : null, results.length > page * 8 + 8 ? btn("بعدی ▶️", `srv:status:${page + 1}`) : null].filter(Boolean);
  const count = c => fa(results.filter(r => icon(r) === c).length);
  return show(env, ctx, `📊 وضعیت سرورها (گزارش گوشی‌ها)\n🟢 ${count("🟢")}  🔴 ${count("🔴")}  ⚪️ ${count("⚪️")}\n\n${lines.join("\n\n") || "سروری نیست."}`,
    [...(nav.length ? [nav] : []), [btn("🔄 تازه‌سازی", `srv:status:${page}`), btn("🖥 سرورها", "srv")], BACK]);
}

async function announceServers(env, ctx) {
  const { results } = await env.DB.prepare("SELECT telegram_id FROM bot_users ORDER BY last_seen DESC LIMIT 40").all();
  let n = 0;
  for (const u of results) if (await safe(send(env, u.telegram_id, "🆕 سرور جدید اضافه شد. برای دریافت آن، برنامه NEXORA را کامل ببند و دوباره باز کن.", [HOME]))) n++;
  return show(env, ctx, `📣 به ${fa(n)} کاربر اخیر خبر داده شد.`, [[btn("🖥 سرورها", "srv")], BACK]);
}

async function proCallback(env, ctx, data) {
  const db = env.DB, now = Date.now(), isAdmin = admins(env).has(String(ctx.uid));
  const [area, act, arg, extra] = data.split(":");
  await db.prepare("DELETE FROM bot_meta WHERE k=?").bind("ask:" + ctx.uid).run();
  if (area === "settings") {
    if (act && THEMES[act]) await setMeta(db, "style:" + ctx.uid, act);
    return show(env, ctx, "🎨 رنگ دکمه‌ها را انتخاب کن:", [...pairs(Object.entries(THEMES).map(([k, v]) => btn(v, `settings:${k}`))), HOME]);
  }
  if (area === "help") {
    const keys = Object.keys(HELP);
    if (!act) return show(env, ctx, "📚 مرکز راهنما", [...pairs(keys.map((k, i) => btn(`📘 ${k}`, `help:${i}`))), HOME]);
    const list = HELP[keys[act]];
    if (!list || (arg !== undefined && !list[arg])) return;
    if (arg === undefined) return show(env, ctx, `📘 ${keys[act]}`, [...list.map((q, i) => [btn(q[0], `help:${act}:${i}`)]), [btn("⬅️ راهنما", "help")], HOME]);
    return show(env, ctx, `❓ ${list[arg][0]}\n\n${list[arg][1]}`, [[btn("⬅️ بازگشت", `help:${act}`), btn("🎫 تیکت", "support")], HOME]);
  }
  if (area === "t") {
    if (act === "new" && CATS[arg]) {
      await setMeta(db, "ask:" + ctx.uid, "tnew:" + arg);
      return show(env, ctx, `${CATS[arg]}\n\n✍️ مشکل یا پیامت را در یک پیام بنویس.`, [[btn("❌ انصراف", "support")]]);
    }
    if (act === "mine") {
      const { results } = await db.prepare("SELECT id,category,status FROM bot_tickets WHERE telegram_id=? ORDER BY id DESC LIMIT 15").bind(ctx.uid).all();
      return show(env, ctx, results.length ? "📂 تیکت‌های من" : "هنوز تیکتی نداری.", [...results.map(t => [btn(`#${t.id} ${CATS[t.category]} | ${TSTAT[t.status]}`, `t:view:${t.id}`)]), [btn("⬅️ پشتیبانی", "support")], HOME]);
    }
    const t = await db.prepare("SELECT telegram_id FROM bot_tickets WHERE id=?").bind(Number(arg)).first();
    if (!t || (!isAdmin && t.telegram_id !== ctx.uid)) return show(env, ctx, "تیکت پیدا نشد.", [HOME]);
    if (act === "reply") {
      await setMeta(db, "ask:" + ctx.uid, "treply:" + arg);
      return show(env, ctx, `✍️ پاسخ تیکت #${arg} را بنویس.`, [[btn("❌ انصراف", `t:view:${arg}`)]]);
    }
    if (act === "close" || act === "open") await db.prepare("UPDATE bot_tickets SET status=?,updated_at=? WHERE id=?").bind(act === "close" ? "closed" : "open", now, Number(arg)).run();
    return ticketView(env, ctx, Number(arg));
  }
  if (!isAdmin) return;
  if (act === "tickets") {
    const { results } = await db.prepare("SELECT id,category,status FROM bot_tickets WHERE status=? ORDER BY updated_at DESC LIMIT 20").bind(arg).all();
    return show(env, ctx, `🎫 تیکت‌ها: ${TSTAT[arg]} (${fa(results.length)})`, [Object.entries(TSTAT).map(([k, v]) => btn(v, `a:tickets:${k}`)), ...results.map(t => [btn(`#${t.id} ${CATS[t.category]}`, `t:view:${t.id}`)]), [BACK[0]]]);
  }
  if (act === "users") {
    const page = Number(arg) || 0;
    const { results } = await db.prepare("SELECT telegram_id,first_name FROM bot_users ORDER BY last_seen DESC LIMIT 11 OFFSET ?").bind(page * 10).all();
    const nav = [page ? btn("◀️ قبلی", `a:users:${page - 1}`) : null, results.length > 10 ? btn("بعدی ▶️", `a:users:${page + 1}`) : null].filter(Boolean);
    return show(env, ctx, "👥 کاربران", [...pairs(results.slice(0, 10).map(u => btn(`👤 ${u.first_name || u.telegram_id}`, `a:user:${u.telegram_id}`))), ...(nav.length ? [nav] : []), BACK]);
  }
  const uid = Number(arg);
  if (act === "gift") await gift(env, { uid: ctx.uid }, uid, Number(extra));
  if (act === "cancel") await db.prepare("UPDATE bot_subscriptions SET status='cancelled' WHERE telegram_id=?").bind(uid).run();
  if (act === "wipe") {
    await db.prepare("DELETE FROM bot_app_links WHERE telegram_id=?").bind(uid).run();
    await db.prepare("DELETE FROM bot_activation WHERE telegram_id=?").bind(uid).run();
  }
  if (act === "ban" || act === "unban") await setBan(env, uid, act === "ban");
  if (act === "banid") {
    await setMeta(db, "ask:" + ctx.uid, "banid");
    return show(env, ctx, "⛔️ شناسه عددی کاربر را بفرست.", [BACK]);
  }
  if (act === "banned") {
    const { results } = await db.prepare("SELECT k FROM bot_meta WHERE k LIKE 'ban:%' LIMIT 40").all();
    return show(env, ctx, `⛔️ کاربران بن‌شده: ${fa(results.length)}\nبرای رفع بن روی کاربر بزن.`, [...pairs(results.map(r => btn(`✅ ${r.k.slice(4)}`, `a:unban:${r.k.slice(4)}`))), [btn("⛔️ بن با شناسه", "a:banid")], BACK]);
  }
  if (act === "msg") {
    await setMeta(db, "ask:" + ctx.uid, "amsg:" + uid);
    return show(env, ctx, "📩 متن پیام را بنویس.", [BACK]);
  }
  if (act === "bcast") {
    await setMeta(db, "ask:" + ctx.uid, "bcast");
    return show(env, ctx, "📢 متن پیام همگانی را بنویس.", [BACK]);
  }
  if (act === "send") {
    const text = await meta(db, "bcast");
    await db.prepare("DELETE FROM bot_meta WHERE k='bcast'").run();
    if (!text) return show(env, ctx, "پیامی برای ارسال نیست.", [BACK]);
    const { results } = await db.prepare("SELECT telegram_id FROM bot_users ORDER BY last_seen DESC LIMIT 40").all();
    let n = 0;
    for (const u of results) if (await safe(send(env, u.telegram_id, `📢 NEXORA\n\n${text}`, [HOME]))) n++;
    return show(env, ctx, `ارسال شد به ${fa(n)} کاربر (حداکثر ۴۰ کاربر اخیر).`, [BACK]);
  }
  const u = await db.prepare("SELECT * FROM bot_users WHERE telegram_id=?").bind(uid).first();
  if (!u) return show(env, ctx, "کاربر پیدا نشد.", [BACK]);
  const sub = await activeSub(db, uid, now);
  const dev = await db.prepare("SELECT COUNT(*) n FROM bot_app_links WHERE telegram_id=?").bind(uid).first();
  return show(env, ctx, `👤 ${u.first_name}\n🆔 ${uid}\n@${u.username || "-"}\n💎 ${sub ? "تا " + day(sub.expires_at) : "بدون اشتراک"}\n📱 دستگاه: ${fa(dev.n)}`, [
    [1, 7, 30, 90].map(d => btn(`🎁 ${d} روز`, `a:gift:${uid}:${d}`)),
    [btn("❌ لغو اشتراک", `a:cancel:${uid}`), btn("🗑 حذف دستگاه‌ها", `a:wipe:${uid}`)],
    [(await isBanned(env, uid)) ? btn("✅ رفع بن", `a:unban:${uid}`) : btn("⛔️ بن کاربر", `a:ban:${uid}`)],
    [btn("📩 پیام", `a:msg:${uid}`), btn("👥 کاربران", "a:users:0")], BACK
  ]);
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
    `◼️ NEXORA TECHNOLOGIES\nConnect the Future.\n\nسلام ${ctx.name} 👋\n🆔 ${ctx.uid}\n\n${sub}${(await meta(env.DB, "botad")) ? "\n\n📢 " + (await meta(env.DB, "botad")) : ""}`,
    [
      [btn("🎁 دریافت کد رایگان", "code")],
      [btn("🌍 English / فارسی", "lang")],
      
      [btn("📱 دستگاه‌های من", "devices"), btn("🎫 پشتیبانی", "support")],
      [btn("⏳ زمان باقی‌مانده", "left")],
      [btn("📚 راهنما", "help"), btn("🎨 رنگ دکمه‌ها", "settings")],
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
  return show(env, ctx, "📱 دستگاه‌های من\n\n" + (results.map(d => `• ${d.install_id.includes("--") ? d.install_id.split("--")[0] : d.install_id.slice(0, 6)} | آخرین فعالیت: ${day(d.last_seen)}`).join("\n") || "دستگاهی متصل نیست."),
    [...results.map(d => [btn(`❌ حذف ${d.install_id.split("--")[0].slice(0, 20)}`, `deldev:${d.n}`)]), [btn("🚫 ابطال کد ۱۵ کاراکتری", "revoke")], HOME]);
}

async function supportMenu(env, ctx) {
  await env.DB.prepare("DELETE FROM bot_meta WHERE k=?").bind("ask:" + ctx.uid).run();
  return show(env, ctx, "🎫 پشتیبانی NEXORA\nموضوع تیکت را انتخاب کن:", [...pairs(Object.entries(CATS).filter(([k]) => k !== "pay").map(([k, v]) => btn(v, `t:new:${k}`))), [btn("📂 تیکت‌های من", "t:mine"), btn("📚 راهنما", "help")], HOME]);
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
  channel: "🔒 آیدی کانال را بفرست (مثل @mychannel) یا off",
  ad: "📱 متن تبلیغ برنامه را بفرست (در خط آخر می‌توانی لینک https بگذاری) یا off",
  botad: "📢 متن تبلیغ ربات را بفرست یا off",
  setnode: "🌐 لینک سرور را بفرست (trojan / vless / vmess / ss)",
  addplan: "➕ بفرست: نام | روز | قیمت",
  setpay: "💳 متن روش پرداخت را بفرست",
  gift: "🎁 بفرست: شناسه‌کاربر تعداد‌روز"
};

async function adminMenu(env, ctx, data) {
  const db = env.DB, now = Date.now();
  await db.prepare("DELETE FROM bot_meta WHERE k=?").bind("ask:" + ctx.uid).run();
  const key = data.slice(4);
  if (key === "delad" || key === "delbotad") {
    await db.prepare("DELETE FROM bot_meta WHERE k=?").bind(key.slice(3)).run();
    return show(env, ctx, "✅ تبلیغ حذف شد.", [BACK]);
  }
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
🌐 سرور: ${(await meta(db, "test_node")) ? "🟢 تنظیم شده" : "🔴 تنظیم نشده"}`, [
    [btn("🖥 سرورها", "srv"), btn("🩺 وضعیت ربات", "srv:health")],
    [btn("⛔️ بن‌شده‌ها", "a:banned"), btn("👮 مدیرها", "mgr")],
    [btn("👑 کد ۱۵ رقمی ادمین", "vip")],
    [btn("🎁 هدیه اشتراک", "adm:gift")],
    [btn("🗑 حذف تبلیغ برنامه", "adm:delad"), btn("🗑 حذف تبلیغ ربات", "adm:delbotad")],
    [btn("🔒 عضویت اجباری", "adm:channel")],
    [btn("📱 تبلیغ برنامه", "adm:ad"), btn("📢 تبلیغ ربات", "adm:botad")],
    [btn("🎫 تیکت‌ها", "a:tickets:open"), btn("👥 کاربران", "a:users:0")],
    [btn("📢 پیام همگانی", "a:bcast"), btn("🧪 ۷ روز برای خودم", "adm:me")],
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
  if ((m = text.match(/^\/(channel|ad|botad)\s+([\s\S]{1,600})$/))) {
    const [, key, v] = m;
    if (key === "channel" && v !== "off" && !/^@[A-Za-z]\w{3,}$/.test(v)) return send(env, ctx.uid, "آیدی کانال نادرست است.", [BACK]);
    if (key === "channel" && v !== "off") {
      try { await tgRaw(env, "getChatMember", { chat_id: v, user_id: ctx.uid }); }
      catch { return send(env, ctx.uid, "❌ ربات کانال را نمی‌بیند. اول ربات را در کانال ادمین کن. (مدیر از عضویت اجباری معاف است؛ با حساب دیگر تست کن.)", [BACK]); }
    }
    if (v === "off" && key !== "channel") await env.DB.prepare("DELETE FROM bot_meta WHERE k=?").bind(key).run();
    else await setMeta(env.DB, key, v);
    return send(env, ctx.uid, "✅ ذخیره شد.", [BACK]);
  }
  if ((m = text.match(/^\/reply\s+(\d+)\s+([\s\S]+)$/))) {
    const ok = await safe(send(env, +m[1], `🎫 پاسخ پشتیبانی NEXORA:\n${m[2]}`));
    return send(env, ctx.uid, ok ? "ارسال شد." : "ارسال نشد.");
  }
  return send(env, ctx.uid, "دستور نادرست است. /admin");
}

async function handleMessage(env, msg) {
  if (!admins(env).has(String(msg.from.id)) && (await isBanned(env, msg.from.id))) return send(env, msg.from.id, "⛔️ دسترسی شما مسدود شده است.");
  if (!(await joined(env, msg.from.id))) return;
  const uid = msg.from.id, now = Date.now(), text = (msg.text || "").trim();
  const ctx = { uid, name: msg.from.first_name || "" };
  await env.DB.prepare("INSERT INTO bot_users(telegram_id,username,first_name,created_at,last_seen) VALUES(?,?,?,?,?) ON CONFLICT(telegram_id) DO UPDATE SET username=excluded.username,first_name=excluded.first_name,last_seen=excluded.last_seen")
    .bind(uid, msg.from.username || "", ctx.name, now, now).run();
  if (text === "/start store") return plans(env, ctx);
  if (await pending(env, ctx, text)) return;
  if (text.startsWith("/")) await env.DB.prepare("DELETE FROM bot_meta WHERE k=?").bind("ask:" + uid).run();
  if (/^\/start(\s|$)/.test(text)) return home(env, ctx);
  if (/^\/(link|code)(?:@\w+)?$/.test(text)) return askOperator(env, { uid });
  if (text === "/plans") return plans(env, ctx);
  if (msg.photo?.length) return receipt(env, ctx, msg.photo[msg.photo.length - 1].file_id);
  if (text === "/support") return supportMenu(env, ctx);
  if (admins(env).has(String(uid))) return adminCommand(env, ctx, text);
  if (text && !text.startsWith("/")) return supportMenu(env, ctx);
  return home(env, ctx);
}

async function callback(env, q) {
  const uid = q.from.id, data = q.data || "";
  const ctx = { uid, name: q.from.first_name || "", mid: q.message?.text ? q.message.message_id : null };
  await safe(tg(env, "answerCallbackQuery", { callback_query_id: q.id }));
  if (!admins(env).has(String(uid)) && (await isBanned(env, uid))) return send(env, uid, "⛔️ دسترسی شما مسدود شده است.");
  if (!(await joined(env, uid))) return;
  if (data === "home") return home(env, ctx);
  if (data === "left") return remaining(env, ctx);
  if (data === "lang") {
    await setMeta(env.DB, "lang:" + uid, (await meta(env.DB, "lang:" + uid)) === "en" ? "fa" : "en");
    return home(env, ctx);
  }
  if (["plans", "mysub", "orders"].includes(data) || data.startsWith("buy:")) return home(env, ctx);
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
  if (data === "code") return askOperator(env, ctx);
  if (data.startsWith("op:") && OPS[data.slice(3)]) {
    await setMeta(env.DB, "op:" + uid, data.slice(3));
    await setMeta(env.DB, "admins", [...admins(env)].join(","));
    return issueCode(env, uid);
  }
  if (/^mgr(:|$)/.test(data) && admins(env).has(String(uid))) return adminList(env, ctx, data);
  if (/^vip(:|$)/.test(data) && admins(env).has(String(uid))) return adminCodes(env, ctx, data);
  if (/^srv(:|$)/.test(data) && admins(env).has(String(uid))) return data === "srv:health" ? health(env, ctx) : data.startsWith("srv:status") ? serverStatus(env, ctx, data) : data === "srv:announce" ? announceServers(env, ctx) : serverMenu(env, ctx, data);
  if (data.startsWith("adm") && admins(env).has(String(uid))) return adminMenu(env, ctx, data);
  if (data === "support") return supportMenu(env, ctx);
  if (/^(settings|help|t|a)(:|$)/.test(data)) return proCallback(env, ctx, data);
  if (data.startsWith("buy:")) return buy(env, ctx, Number(data.slice(4)));
  const m = data.match(/^(approve|reject):(\d+)$/);
  if (m && admins(env).has(String(uid))) return decide(env, ctx, m[1], Number(m[2]));
  return send(env, uid, "دستور نامعتبر است.");
}

export default {
  async fetch(request, env, exec) {
    const u = new URL(request.url);

    if (request.method === "GET" && u.pathname === "/health") {
      let database = false;
      try { database = !!(await env.DB.prepare("SELECT 1 AS ok").first()); } catch {}
      return json({ ok: database, service: "nexora-bot", database }, database ? 200 : 503);
    }

    // Is the Telegram account of this app device still in the channel?
    if (request.method === "GET" && new URL(request.url).pathname === "/app/member") { await ensureSchema(env.DB); await loadAdmins(env); }
    if (request.method === "GET" && new URL(request.url).pathname === "/app/member") {
      try {
        await ensureSchema(env.DB);
        const token = (request.headers.get("authorization") || "").replace(/^Bearer /, "");
        const link = await env.DB.prepare("SELECT telegram_id FROM bot_app_links WHERE token_hash=?").bind(await sha(token)).first();
        const ch = (await meta(env.DB, "channel")) || "@NEXORAConnect1";
        if (link && (await isBanned(env, link.telegram_id))) return json({ member: false });
        if (!link || Number(link.telegram_id) < 0 || ch === "off" || admins(env).has(String(link.telegram_id))) return json({ member: true });
        const m = await tgRaw(env, "getChatMember", { chat_id: ch, user_id: Number(link.telegram_id) });
        const status = (m?.result || m)?.status;
        const ok = status !== "left" && status !== "kicked";
        await setAccess(env, link.telegram_id, ok);
        return json({ member: ok, url: "https://t.me/" + ch.slice(1) });
      } catch (e) { console.error("NEXORA MEMBER", e.message); return json({ member: true }); }
    }

    if (request.method === "GET" && new URL(request.url).pathname === "/app/ad") {
      await ensureSchema(env.DB);
      await saveBotName(env);
      const raw = await meta(env.DB, "ad");
      const url = raw.match(/https:\/\/\S+\s*$/)?.[0].trim() || "";
      const bot = await meta(env.DB, "bot_username");
      return json({ text: raw.replace(url, "").trim(), url, bot: bot ? "https://t.me/" + bot : "" });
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

        const work = (async () => {
        try {
        await ensureSchema(env.DB);
        await saveBotName(env);
        await watchChannel(env);
        await setCommands(env);
        await loadAdmins(env);
        if (upd.chat_member) return memberChanged(env, upd.chat_member);

        if (
          upd.message?.chat?.type === "private" &&
          upd.message.from?.id
        ) {
          await handleMessage(env, upd.message);
        } else if (upd.callback_query?.from?.id) {
          await callback(env, upd.callback_query);
        }

        } catch (e) { console.error("NEXORA UPDATE", e.message); }
        })();
        if (exec?.waitUntil) exec.waitUntil(work); else await work;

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
