"""筛选规则与假折扣判定。纯函数，不连数据库，便于测试。"""
from __future__ import annotations

import re
from dataclasses import dataclass
from datetime import date, timedelta
from statistics import median

from .config import TRUSTED_MERCHANTS
from .parse import Deal, normalize


@dataclass
class Watch:
    id: int
    name: str
    keywords: list[str]
    exclude: list[str]
    max_price: float | None
    min_temp: int
    web_query: str | None = None  # 全网扫描用的搜索词（法语），None = 不扫


def _has_phrase(text: str, phrase: str) -> bool:
    p = normalize(phrase)
    if not p:
        return False
    return re.search(r"(?<![a-z0-9])" + re.escape(p), text) is not None


def match_watch(deal: Deal, watches: list[Watch]) -> Watch | None:
    """返回命中关键词、且没被排除词挡掉的关注项；多个都命中时，命中的关键词最长（最具体）的优先，
    这样新加的“ecran pc 24 pouces”能压过宽泛的“ecran pc”；一样具体时取编号小的。"""
    text = normalize(deal.title)
    best, best_len = None, 0
    for w in watches:
        hits = [len(normalize(k)) for k in w.keywords if _has_phrase(text, k)]
        if hits and not any(_has_phrase(text, x) for x in w.exclude) and max(hits) > best_len:
            best, best_len = w, max(hits)
    return best


def is_trusted(merchant: str | None) -> bool:
    if not merchant:
        return False
    m = normalize(merchant)
    return any(re.search(r"(?<![a-z0-9])" + re.escape(t) + r"(?![a-z0-9])", m) for t in TRUSTED_MERCHANTS)


def should_push(deal: Deal, watch: Watch, exclude_third_party: bool) -> tuple[bool, str]:
    """决定是否推送，并给出原因（用于日志）。

    - 带热度（来自热门 RSS）：热度达标 + 价格不超心理价位
    - 不带热度（分类 RSS）：只有设置了心理价位、价格达标、且是可信商家时才提前推送
    """
    if exclude_third_party and deal.third_party:
        return False, "第三方卖家"
    if deal.price is not None and watch.max_price is not None and deal.price > watch.max_price:
        return False, "超过心理价位"
    if deal.temperature is not None:
        if deal.temperature >= watch.min_temp:
            return True, "热度达标"
        return False, "热度不足"
    if watch.max_price is not None and deal.price is not None and is_trusted(deal.merchant):
        return True, "低于心理价位（新帖）"
    return False, "等待热度"


def verdict(price: float | None, history: list[tuple[date, float]], today: date,
            third_party: bool = False, trusted: bool = True) -> str:
    """假折扣判定。history = 同型号此前的 (日期, 价格)，不含本条。

    返回给人看的中文标签。
    """
    notes = []
    if third_party:
        notes.append("第三方卖家")
    if not trusted:
        notes.append("非主流商家")
    suffix = f"（{'，'.join(notes)}）" if notes else ""

    if price is None:
        return "价格未知" + suffix
    days = {d for d, _ in history if d < today}
    if len(days) < 3:
        return "数据不足" + suffix

    last30 = [p for d, p in history if today - timedelta(days=30) <= d < today]
    last14 = [p for d, p in history if today - timedelta(days=14) <= d < today]
    older = [p for d, p in history if today - timedelta(days=60) <= d < today - timedelta(days=14)]

    if last14 and older:
        base = median(older)
        if max(last14) > base * 1.10 and price >= min(older) * 0.98:
            return f"疑似先涨后降：两周前常见价约 {base:.0f} €" + suffix
    if last30:
        low = min(last30)
        if price < low:
            return f"近 30 天新低（此前最低 {low:.2f} €）" + suffix
        if price <= low * 1.02:
            return f"接近近 30 天低价（{low:.2f} €）" + suffix
        return f"不是新低：30 天内曾到 {low:.2f} €" + suffix
    return "近 30 天无记录" + suffix
