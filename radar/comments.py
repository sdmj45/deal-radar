"""从 Dealabs 帖子页面（主要是评论区）提取网友提到的历史价格。

用途：本库价格历史不足（“数据不足”）时，给推送补一条参考。
流程：Jina Reader 读页面文本（失败则直连）→ 用规则挑出“提到过去价格”的句子 →
      交给每日那一次 Gemini 请求一起点评；没有 Gemini 时直接列出价格。
任何失败都返回空结果，不影响推送。
"""
from __future__ import annotations

import html
import logging
import re
import time

import requests

from . import config
from .parse import normalize

log = logging.getLogger(__name__)

# 评论里暗示“过去价格”的词（已去重音、小写）
HINTS = [
    "avant", "etait", "deja", "historique", "plus bas", "moins cher", "habituel",
    "normalement", "black friday", "prime day", "french days", "soldes", "il y a",
    "le mois", "la semaine", "l annee", "keepa", "idealo", "ledenicheur", "camel",
    "vu a", "passe", "remonte", "gonfle", "augmente", "hausse", "record", "mini",
    "meilleur prix", "prix de base", "prix normal", "barre", "arnaque", "fausse promo",
]
_EURO_RE = re.compile(r"(?<![\d.,])(\d{1,5}(?:[.,]\d{1,2})?)\s?(?:€|eur\b|euros?\b)", re.I)
_TAG_RE = re.compile(r"<[^>]+>")


def fetch_page_text(url: str) -> str | None:
    """优先用 Jina Reader（返回干净文本），失败再直连取 HTML 并去标签。"""
    headers = {"X-Return-Format": "text"}
    if config.JINA_API_KEY:
        headers["Authorization"] = f"Bearer {config.JINA_API_KEY}"
    try:
        r = requests.get(f"https://r.jina.ai/{url}", headers=headers, timeout=45)
        if r.ok and len(r.text) > 500:
            return r.text
    except requests.RequestException as e:
        log.info("Jina 读取失败：%s", e)
    try:
        r = requests.get(url, headers={"User-Agent": config.USER_AGENT}, timeout=30)
        if r.ok:
            text = re.sub(r"<(script|style)[^>]*>.*?</\1>", " ", r.text, flags=re.S | re.I)
            return html.unescape(_TAG_RE.sub("\n", text))
    except requests.RequestException as e:
        log.info("直连读取失败：%s", e)
    return None


def _to_float(raw: str) -> float | None:
    try:
        return float(raw.replace(",", "."))
    except ValueError:
        return None


def extract_price_mentions(text: str, current: float | None, limit: int = 8) -> list[dict]:
    """挑出同时含“过去价格提示词”和欧元金额的句子。

    返回 [{"price": 89.0, "snippet": "..."}]，按出现顺序，去重。
    金额限制在现价的 0.3–3 倍之间，过滤掉配件、运费等无关数字；与现价几乎相同的忽略。
    """
    out, seen = [], set()
    # 按行和句号切分，评论通常一行一条
    for raw in re.split(r"[\n\r]+|(?<=[.!?])\s+", text):
        line = raw.strip()
        if not (8 <= len(line) <= 400):
            continue
        norm = normalize(line)
        if not any(h in norm for h in HINTS):
            continue
        for m in _EURO_RE.finditer(line):
            p = _to_float(m.group(1))
            if p is None or p <= 0:
                continue
            if current:
                if not (current * 0.3 <= p <= current * 3):
                    continue
                if abs(p - current) <= current * 0.005:
                    continue
            key = (round(p, 2), norm[:60])
            if key in seen:
                continue
            seen.add(key)
            out.append({"price": round(p, 2), "snippet": line[:200]})
            break
        if len(out) >= limit:
            break
    return out


def summarize_without_llm(mentions: list[dict], current: float | None) -> str | None:
    """没有 Gemini 时的简短说明。"""
    if not mentions:
        return None
    prices = sorted({m["price"] for m in mentions})
    lower = [p for p in prices if current and p < current]
    shown = "、".join(f"{p:g} €" for p in prices[:5])
    if lower:
        return f"评论提到过 {shown}，其中 {min(lower):g} € 低于现价"
    return f"评论提到过 {shown}，都不低于现价"


def lookup(candidates: list[dict], max_lookups: int | None = None) -> None:
    """为“数据不足”的候选条目补充评论信息（原地写入 c['mentions']）。"""
    max_lookups = config.COMMENT_LOOKUPS_PER_RUN if max_lookups is None else max_lookups
    done = 0
    for c in candidates:
        if done >= max_lookups:
            break
        if not str(c.get("verdict", "")).startswith("数据不足"):
            continue
        done += 1
        text = fetch_page_text(c["url"])
        c["mentions"] = extract_price_mentions(text, c.get("price")) if text else []
        time.sleep(3)  # Jina 免 key 限速 20 次/分钟
