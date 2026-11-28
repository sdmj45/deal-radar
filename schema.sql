-- DealRadar 数据库结构
-- 用法：在 Neon 控制台的 SQL Editor 里整段粘贴执行一次即可（可重复执行，不会覆盖已有数据）。

CREATE TABLE IF NOT EXISTS watchlist (
    id            SERIAL PRIMARY KEY,
    name          TEXT NOT NULL,                 -- 显示名，如“显示器”
    keywords      TEXT[] NOT NULL,               -- 命中任一短语即可（不区分大小写和重音）
    exclude       TEXT[] NOT NULL DEFAULT '{}',  -- 命中任一则排除（配件、保护壳等）
    max_price     NUMERIC(10,2),                 -- 心理价位（欧元），NULL = 不限
    min_temp      INTEGER NOT NULL DEFAULT 100,  -- Dealabs 最低热度
    active        BOOLEAN NOT NULL DEFAULT TRUE,
    created_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- 全网扫描用的搜索词（法语）。NULL = 还没设置；空字符串 = 明确关闭
ALTER TABLE watchlist ADD COLUMN IF NOT EXISTS web_query TEXT;

CREATE TABLE IF NOT EXISTS deals (
    id            BIGSERIAL PRIMARY KEY,
    guid          TEXT NOT NULL UNIQUE,          -- RSS 唯一 ID，用于去重
    title         TEXT NOT NULL,
    merchant      TEXT,
    price         NUMERIC(10,2),
    temperature   INTEGER,                       -- 只有热门 RSS 带热度
    third_party   BOOLEAN NOT NULL DEFAULT FALSE,
    url           TEXT NOT NULL,
    category      TEXT,
    product_key   TEXT,
    watch_id      INTEGER REFERENCES watchlist(id) ON DELETE SET NULL,
    verdict       TEXT,                          -- 假折扣判定
    posted_at     TIMESTAMPTZ,
    first_seen    TIMESTAMPTZ NOT NULL DEFAULT now(),
    last_seen     TIMESTAMPTZ NOT NULL DEFAULT now(),
    notified_at   TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS deals_product_key_idx ON deals (product_key);
CREATE INDEX IF NOT EXISTS deals_first_seen_idx ON deals (first_seen);

CREATE TABLE IF NOT EXISTS price_history (
    id            BIGSERIAL PRIMARY KEY,
    product_key   TEXT NOT NULL,
    merchant      TEXT,
    price         NUMERIC(10,2) NOT NULL,
    observed_on   DATE NOT NULL DEFAULT CURRENT_DATE,
    deal_guid     TEXT,
    UNIQUE (product_key, merchant, price, observed_on)
);
CREATE INDEX IF NOT EXISTS price_history_key_idx ON price_history (product_key, observed_on);

CREATE TABLE IF NOT EXISTS search_log (
    id            BIGSERIAL PRIMARY KEY,
    query         TEXT NOT NULL,
    credits       INTEGER NOT NULL DEFAULT 1,
    created_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);
-- 按搜索源分别记账（tavily / brave / google）；旧记录都算 tavily
ALTER TABLE search_log ADD COLUMN IF NOT EXISTS source TEXT NOT NULL DEFAULT 'tavily';

-- 搜索结果缓存：同一查询短时间内不重复消耗额度
CREATE TABLE IF NOT EXISTS search_cache (
    cache_key     TEXT PRIMARY KEY,
    results       JSONB NOT NULL,
    created_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- /deal 每次搜索的最低到手价记录，用来提示“此前最低”
CREATE TABLE IF NOT EXISTS query_prices (
    id            BIGSERIAL PRIMARY KEY,
    query_key     TEXT NOT NULL,
    best_price    NUMERIC(10,2) NOT NULL,
    site          TEXT,
    observed_on   DATE NOT NULL DEFAULT CURRENT_DATE
);
ALTER TABLE query_prices ADD COLUMN IF NOT EXISTS budget NUMERIC(10,2);
CREATE INDEX IF NOT EXISTS query_prices_key_idx ON query_prices (query_key, observed_on);

-- 已经推送过的 Dealabs 之外的网页线索（按链接去重）
CREATE TABLE IF NOT EXISTS web_leads (
    url           TEXT PRIMARY KEY,
    watch_id      INTEGER REFERENCES watchlist(id) ON DELETE SET NULL,
    title         TEXT,
    price         NUMERIC(10,2),
    first_seen    TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS runs (
    id            BIGSERIAL PRIMARY KEY,
    slot          TEXT UNIQUE,                   -- 如 2026-11-19-morning，防止同一时段重复推送
    started_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
    finished_at   TIMESTAMPTZ,
    status        TEXT NOT NULL DEFAULT 'running',
    fetched       INTEGER DEFAULT 0,
    pushed        INTEGER DEFAULT 0,
    error         TEXT
);

CREATE TABLE IF NOT EXISTS settings (
    key           TEXT PRIMARY KEY,
    value         TEXT NOT NULL
);
INSERT INTO settings (key, value) VALUES ('paused', 'false') ON CONFLICT DO NOTHING;
CREATE TABLE IF NOT EXISTS processed_updates (
    update_id     BIGINT PRIMARY KEY,           -- Telegram 消息去重
    created_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- 第一份关注清单（只在清单为空时写入）
INSERT INTO watchlist (name, keywords, exclude, max_price, min_temp)
SELECT * FROM (VALUES
  ('显示器',
   ARRAY['ecran pc','moniteur','ecran gamer','ecran gaming','ecran incurve','monitor'],
   ARRAY['station d accueil','dock','hub','bras','support','cable','adaptateur','tv','televiseur'],
   NULL::NUMERIC, 100),
  ('手机',
   ARRAY['smartphone','iphone','galaxy s','galaxy z','galaxy a','pixel','xiaomi','redmi','oneplus','honor'],
   ARRAY['coque','etui','protection','verre trempe','chargeur','cable','buds','ecouteurs','support','pixel watch','tablette','ipad'],
   NULL::NUMERIC, 100),
  ('手表',
   ARRAY['montre','smartwatch','apple watch','galaxy watch','pixel watch','garmin','amazfit','huawei watch','fitbit'],
   ARRAY['bracelet de remplacement','protection','verre trempe','chargeur','cadran','application','support'],
   NULL::NUMERIC, 100)
) AS seed(name, keywords, exclude, max_price, min_temp)
WHERE NOT EXISTS (SELECT 1 FROM watchlist);

-- 给第一份关注清单补上全网搜索词（只补还没设置的）
UPDATE watchlist SET web_query = 'ecran pc 24 pouces promo' WHERE web_query IS NULL AND name = '显示器';
UPDATE watchlist SET web_query = 'smartphone promo' WHERE web_query IS NULL AND name = '手机';
UPDATE watchlist SET web_query = 'montre connectee promo' WHERE web_query IS NULL AND name = '手表';
