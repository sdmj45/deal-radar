"""每日推送主流程：python -m radar.main（由 GitHub Actions 定时调用）。"""
from __future__ import annotations

import logging
import os
import sys
import time
from datetime import datetime
from zoneinfo import ZoneInfo

import requests

from . import config, db, web
from .comments import lookup as comment_lookup
from .comments import summarize_without_llm
from .notify import format_deal, gemini_comments, ping_healthcheck, send_telegram
from .parse import Deal, parse_feed
from .rules import is_trusted, match_watch, should_push, verdict

logging.basicConfig(level=logging.INFO, format="%(levelname)s %(message)s")
log = logging.getLogger("radar")


def current_slot(now: datetime, force: bool) -> str | None:
    """GitHub 的 cron 只认 UTC，所以每天排 4 次，这里按巴黎时间只放行 7 点和 19 点那两次。"""
    if force:
        return f"manual-{now:%Y%m%d-%H%M%S}"
    name = config.SLOTS.get(now.hour)
    return f"{now:%Y-%m-%d}-{name}" if name else None


RSS_PREFIX = "https://www.dealabs.com/rss/"


def _get_rss(url: str, retries: int, **kw) -> str:
    last = None
    for i in range(retries):
        try:
            r = requests.get(url, headers={"User-Agent": config.USER_AGENT}, timeout=30, **kw)
            if r.ok and "<rss" in r.text[:500]:
                return r.text
            last = RuntimeError(f"HTTP {r.status_code}")
        except requests.RequestException as e:
            last = e
        if i < retries - 1:
            time.sleep(5 * (i + 1))
    raise last


def proxy_url(url: str) -> str | None:
    """把 Dealabs RSS 地址换成 Worker 中转地址；未配置或地址不符时返回 None。"""
    if not (config.WORKER_URL and config.WEBHOOK_SECRET and url.startswith(RSS_PREFIX)):
        return None
    return f"{config.WORKER_URL}/rss/{url[len(RSS_PREFIX):]}"


def fetch(url: str) -> str:
    """先直连 Dealabs；失败且配置了 WORKER_URL 时，自动改走 Cloudflare Worker 中转。"""
    try:
        return _get_rss(url, retries=3)
    except Exception as direct_err:  # noqa: BLE001
        alt = proxy_url(url)
        if not alt:
            raise
        log.warning("直连失败（%s），改走 Worker 中转", direct_err)
        return _get_rss(alt, retries=2, params={"key": config.WEBHOOK_SECRET})


def enrich_verdicts(candidates: list[dict]) -> None:
    """“数据不足”时，若评论提到明显更低的价格（低于现价 3% 以上），写进判断。"""
    for c in candidates:
        price = c.get("price")
        lows = [m["price"] for m in c.get("mentions") or [] if price and m["price"] < price * 0.97]
        if lows and str(c["verdict"]).startswith("数据不足"):
            c["verdict"] = c["verdict"].replace("数据不足", f"数据不足；评论称曾低至 {min(lows):g} €", 1)


def collect() -> tuple[list[Deal], list[str]]:
    deals: dict[str, Deal] = {}
    failed = []
    for name, url in config.FEEDS:
        try:
            for d in parse_feed(fetch(url), source=name):
                prev = deals.get(d.guid)
                # 同一条在热门和分类里都出现时，保留带热度的版本
                if prev is None or (d.temperature is not None and prev.temperature is None):
                    deals[d.guid] = d
        except Exception as e:  # noqa: BLE001
            log.warning("RSS %s 失败：%s", name, e)
            failed.append(name)
    return list(deals.values()), failed


def run(force: bool = False) -> int:
    now = datetime.now(ZoneInfo(config.TIMEZONE))
    slot = current_slot(now, force)
    if not slot:
        log.info("巴黎时间 %s 不在推送时段，跳过。", now.strftime("%H:%M"))
        return 0

    conn = db.connect()
    if db.is_paused(conn):
        log.info("推送已暂停（/pause），跳过。")
        ping_healthcheck(body="paused")
        return 0
    run_id = db.claim_slot(conn, slot)
    if run_id is None:
        log.info("时段 %s 已完成，跳过。", slot)
        return 0

    try:
        deals, failed = collect()
        if len(failed) == len(config.FEEDS):
            raise RuntimeError("所有 RSS 都无法读取")
        watches = db.load_watches(conn)
        today = now.date()

        candidates = []
        for d in deals:
            w = match_watch(d, watches)
            _, notified = db.upsert_deal(conn, d, w.id if w else None)
            hist = db.price_history(conn, d.product_key, d.guid) if d.product_key else []
            db.record_price(conn, d)
            if not w or notified:
                continue
            ok, reason = should_push(d, w, config.EXCLUDE_THIRD_PARTY)
            if not ok:
                continue
            candidates.append({
                "guid": d.guid, "name": w.name, "title": d.title, "price": d.price,
                "merchant": d.merchant, "temperature": d.temperature, "url": d.url,
                "verdict": verdict(d.price, hist, today, d.third_party, is_trusted(d.merchant)),
                "reason": reason,
            })

        candidates.sort(key=lambda c: (c["temperature"] or 0), reverse=True)
        candidates = candidates[: config.MAX_PUSH_PER_RUN]

        if candidates:
            try:
                comment_lookup(candidates)  # 数据不足的条目：读评论区找旧价
            except Exception as e:  # noqa: BLE001 —— 可选环节，失败不影响推送
                log.warning("评论旧价提取失败：%s", e)
            enrich_verdicts(candidates)
            comments = gemini_comments(candidates)
            for i, c in enumerate(candidates):
                c["comment"] = comments.get(str(i))
                if not c["comment"]:
                    c["community"] = summarize_without_llm(c.get("mentions") or [], c.get("price"))
            label = "早间" if "morning" in slot else "晚间" if "evening" in slot else "手动"
            header = f"<b>DealRadar · {label} {now:%m/%d}</b> · {len(candidates)} 条新折扣"
            send_telegram("\n\n".join([header] + [format_deal(c) for c in candidates]))
            for c in candidates:
                db.mark_notified(conn, c["guid"], c["verdict"])
        try:  # 可选环节：Dealabs 之外的站点线索，失败不影响上面的推送
            blocks = web.scan(conn, watches)
            if blocks:
                send_telegram("\n\n".join(["<b>DealRadar · 其他网站线索</b>"] + blocks))
        except Exception as e:  # noqa: BLE001
            log.warning("全网扫描失败：%s", e)
        if failed:
            send_telegram(f"⚠️ DealRadar：以下 RSS 本次读取失败：{', '.join(failed)}。其余正常处理。")

        db.finish_run(conn, run_id, "ok", fetched=len(deals), pushed=len(candidates))
        ping_healthcheck(body=f"{slot}: fetched {len(deals)}, pushed {len(candidates)}")
        log.info("完成：抓取 %d 条，推送 %d 条。", len(deals), len(candidates))
        return 0
    except Exception as e:  # noqa: BLE001
        log.exception("运行失败")
        db.finish_run(conn, run_id, "error", error=str(e)[:500])
        ping_healthcheck("/fail", body=str(e))
        try:
            send_telegram(f"⚠️ DealRadar 运行失败：{e}")
        except Exception:  # noqa: BLE001
            pass
        return 1


if __name__ == "__main__":
    sys.exit(run(force=os.getenv("FORCE_RUN", "false").lower() == "true"))
