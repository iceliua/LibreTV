-- Cloudflare D1 多端观看记录同步表结构
-- 绑定变量名: LIBRETV_DB（代码会自动执行 CREATE TABLE IF NOT EXISTS，无需手动迁移也可使用）

CREATE TABLE IF NOT EXISTS sync_profiles (
    sync_key TEXT PRIMARY KEY,
    history_json TEXT NOT NULL DEFAULT '[]',
    search_history_json TEXT NOT NULL DEFAULT '[]',
    settings_json TEXT NOT NULL DEFAULT '{}',
    updated_at INTEGER NOT NULL
);
