"""Neon Postgres 读写。"""
from __future__ import annotations

import time
from datetime import date

import psycopg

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
    rows = conn.execute(
        "SELECT id, name, keywords, exclude, max_price, min_temp FROM watchlist WHERE active ORDER BY id"
    ).fetchall()
    return [Watch(r[0], r[1], list(r[2]), list(r[3] or []), float(r[4]) if r[4] is not None else None, r[5])
            for r in rows]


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
