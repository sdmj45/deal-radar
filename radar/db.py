"""Neon Postgres 读写。"""
from __future__ import annotations

import time
from datetime import date

import psycopg
import psycopg.errors

from .config import DATABASE_URL
from .parse import Deal
from .rules import Watch


def connect(retries: int = 2) -> psycopg.Connection:
    """Neon 休眠后首次连接要唤醒，超时后重试。"""
    last = None
    for attempt in range(retries + 1):
        try:
            return psycopg.connect(DATABASE_URL, connect_timeout=15, autocommit=True)
        except psycopg.OperationalError as e:
            last = e
            time.sleep(3 * (attempt + 1))
    raise last


def is_paused(conn) -> bool:
    row = conn.execute("SELECT value FROM settings WHERE key = 'paused'").fetchone()
    return bool(row and row[0] == "true")


def claim_slot(conn, slot: str) -> int | None:
    """登记本时段的运行；同一时段已成功运行过则返回 None。"""
    row = conn.execute(
        """INSERT INTO runs (slot) VALUES (%s)
           ON CONFLICT (slot) DO UPDATE SET started_at = now(), status = 'running', error = NULL
           WHERE runs.status <> 'ok'
           RETURNING id""",
        (slot,),
    ).fetchone()
    return row[0] if row else None


def finish_run(conn, run_id: int, status: str, fetched: int = 0, pushed: int = 0, error: str | None = None):
    conn.execute(
        "UPDATE runs SET finished_at = now(), status = %s, fetched = %s, pushed = %s, error = %s WHERE id = %s",
        (status, fetched, pushed, error, run_id),
    )


def load_watches(conn) -> list[Watch]:
    try:
        rows = conn.execute(
            "SELECT id, name, keywords, exclude, max_price, min_temp, web_query "
            "FROM watchlist WHERE active ORDER BY id"
        ).fetchall()
    except psycopg.errors.UndefinedColumn:  # 还没重跑新版 schema.sql 时，仍能正常推送 Dealabs
        rows = [r + (None,) for r in conn.execute(
            "SELECT id, name, keywords, exclude, max_price, min_temp FROM watchlist WHERE active ORDER BY id"
        ).fetchall()]
    return [Watch(r[0], r[1], list(r[2]), list(r[3] or []), float(r[4]) if r[4] is not None else None,
                  r[5], r[6]) for r in rows]


# ---- 全网补充线索 ----

def month_search_used(conn, source: str = "tavily") -> int:
    """本月某个搜索源的用量；旧库没有 source 列时退回按总量统计。"""
    try:
        row = conn.execute(
            "SELECT COALESCE(SUM(credits), 0)::int FROM search_log "
            "WHERE created_at >= date_trunc('month', now()) AND source = %s", (source,)
        ).fetchone()
    except psycopg.errors.UndefinedColumn:
        row = conn.execute(
            "SELECT COALESCE(SUM(credits), 0)::int FROM search_log WHERE created_at >= date_trunc('month', now())"
        ).fetchone()
    return row[0]


def day_search_used(conn, source: str) -> int:
    try:
        row = conn.execute(
            "SELECT COALESCE(SUM(credits), 0)::int FROM search_log "
            "WHERE created_at >= date_trunc('day', now()) AND source = %s", (source,)
        ).fetchone()
    except psycopg.errors.UndefinedColumn:
        return 0
    return row[0]


def log_search(conn, query: str, credits: int = 1, source: str = "tavily"):
    try:
        conn.execute("INSERT INTO search_log (query, credits, source) VALUES (%s, %s, %s)", (query, credits, source))
    except psycopg.errors.UndefinedColumn:  # 旧库还没升级结构
        conn.execute("INSERT INTO search_log (query, credits) VALUES (%s, %s)", (query, credits))


def recent_scan(conn, tag: str, hours: int) -> bool:
    row = conn.execute(
        "SELECT 1 FROM search_log WHERE query = %s AND created_at > now() - make_interval(hours => %s) LIMIT 1",
        (tag, hours),
    ).fetchone()
    return row is not None


def get_sites(conn, default: list[str]) -> list[str]:
    """用户用 /site 改过站点清单就用 settings 里的，否则用默认。"""
    row = conn.execute("SELECT value FROM settings WHERE key = 'sites'").fetchone()
    sites = [s for s in (row[0].split(",") if row else []) if s.strip()]
    return sites or list(default)


def lead_seen(conn, url: str) -> bool:
    return conn.execute("SELECT 1 FROM web_leads WHERE url = %s", (url,)).fetchone() is not None


def record_lead(conn, url: str, watch_id: int, title: str, price: float | None):
    conn.execute(
        "INSERT INTO web_leads (url, watch_id, title, price) VALUES (%s,%s,%s,%s) ON CONFLICT DO NOTHING",
        (url, watch_id, title, price),
    )


def upsert_deal(conn, d: Deal, watch_id: int | None) -> tuple[bool, bool]:
    """写入或更新折扣。返回 (是否新条目, 是否已推送过)。"""
    row = conn.execute(
        """INSERT INTO deals (guid, title, merchant, price, temperature, third_party, url, category,
                              product_key, watch_id, posted_at)
           VALUES (%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s)
           ON CONFLICT (guid) DO UPDATE SET
               last_seen = now(),
               price = COALESCE(EXCLUDED.price, deals.price),
               temperature = GREATEST(COALESCE(EXCLUDED.temperature, deals.temperature),
                                      COALESCE(deals.temperature, EXCLUDED.temperature)),
               watch_id = COALESCE(EXCLUDED.watch_id, deals.watch_id)
           RETURNING (xmax = 0) AS inserted, notified_at IS NOT NULL AS notified""",
        (d.guid, d.title, d.merchant, d.price, d.temperature, d.third_party, d.url, d.category,
         d.product_key, watch_id, d.posted_at),
    ).fetchone()
    return bool(row[0]), bool(row[1])


def price_history(conn, key: str, exclude_guid: str) -> list[tuple[date, float]]:
    rows = conn.execute(
        """SELECT observed_on, price FROM price_history
           WHERE product_key = %s AND (deal_guid IS DISTINCT FROM %s)
             AND observed_on >= CURRENT_DATE - 90""",
        (key, exclude_guid),
    ).fetchall()
    return [(r[0], float(r[1])) for r in rows]


def record_price(conn, d: Deal):
    if not d.product_key or d.price is None:
        return
    conn.execute(
        """INSERT INTO price_history (product_key, merchant, price, deal_guid)
           VALUES (%s,%s,%s,%s) ON CONFLICT DO NOTHING""",
        (d.product_key, d.merchant, d.price, d.guid),
    )


def mark_notified(conn, guid: str, verdict_text: str):
    conn.execute("UPDATE deals SET notified_at = now(), verdict = %s WHERE guid = %s", (verdict_text, guid))
