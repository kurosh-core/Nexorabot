-- Apply to the SAME nexora-db D1 database used by NEXORA Control Center.
-- Safe: creates bot_* tables only; does not alter existing panel tables.
CREATE TABLE IF NOT EXISTS bot_users(telegram_id INTEGER PRIMARY KEY,username TEXT NOT NULL DEFAULT '',first_name TEXT NOT NULL DEFAULT '',created_at INTEGER NOT NULL,last_seen INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS bot_plans(id INTEGER PRIMARY KEY AUTOINCREMENT,name TEXT NOT NULL,description TEXT NOT NULL DEFAULT '',duration_days INTEGER NOT NULL,price_toman INTEGER NOT NULL,active INTEGER NOT NULL DEFAULT 1,created_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS bot_orders(id INTEGER PRIMARY KEY AUTOINCREMENT,public_id TEXT UNIQUE NOT NULL,telegram_id INTEGER NOT NULL,plan_id INTEGER NOT NULL,plan_name TEXT NOT NULL,duration_days INTEGER NOT NULL,amount_toman INTEGER NOT NULL,status TEXT NOT NULL DEFAULT 'awaiting_payment',receipt_file_id TEXT,created_at INTEGER NOT NULL,decided_at INTEGER);
CREATE TABLE IF NOT EXISTS bot_subscriptions(id INTEGER PRIMARY KEY AUTOINCREMENT,telegram_id INTEGER NOT NULL,order_id INTEGER NOT NULL,plan_name TEXT NOT NULL,starts_at INTEGER NOT NULL,expires_at INTEGER NOT NULL,status TEXT NOT NULL DEFAULT 'active',created_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS bot_link_codes(code_hash TEXT PRIMARY KEY,telegram_id INTEGER NOT NULL,created_at INTEGER NOT NULL,expires_at INTEGER NOT NULL,used_at INTEGER);
CREATE INDEX IF NOT EXISTS idx_bot_link_exp ON bot_link_codes(expires_at);
CREATE TABLE IF NOT EXISTS bot_app_links(install_id TEXT PRIMARY KEY,telegram_id INTEGER NOT NULL,token_hash TEXT NOT NULL UNIQUE,created_at INTEGER NOT NULL,last_seen INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS bot_meta(k TEXT PRIMARY KEY,v TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS bot_support(id INTEGER PRIMARY KEY AUTOINCREMENT,telegram_id INTEGER NOT NULL,message TEXT NOT NULL,created_at INTEGER NOT NULL,status TEXT NOT NULL DEFAULT 'open');
