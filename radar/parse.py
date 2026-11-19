"""解析 Dealabs RSS，并把标题整理成可比较的字段。纯函数，便于测试。"""
from __future__ import annotations

import re
import unicodedata
import xml.etree.ElementTree as ET
from dataclasses import dataclass, field
from datetime import datetime
from email.utils import parsedate_to_datetime

PEPPER_NS = "http://www.pepper.com/rss"
TEMP_RE = re.compile(r"^\s*(-?\d+)\s*°\s*-\s*")
THIRD_PARTY_RE = re.compile(r"\(\s*vendeurs?\s+tiers?\s*\)", re.I)


@dataclass
class Deal:
    guid: str
    title: str          # 去掉热度前缀后的标题
    url: str
    merchant: str | None
    price: float | None
    temperature: int | None
    third_party: bool
    category: str | None
    posted_at: datetime | None
    source: str = ""
    product_key: str | None = None
    extra: dict = field(default_factory=dict)


def normalize(text: str) -> str:
    """转小写、去重音、把标点换成空格，用于关键词匹配。"""
    text = unicodedata.normalize("NFKD", text)
    text = "".join(c for c in text if not unicodedata.combining(c))
    text = text.lower().replace("’", " ").replace("'", " ")
    text = re.sub(r"[^a-z0-9.,+ ]+", " ", text)
    return re.sub(r"\s+", " ", text).strip()


def parse_price(raw: str | None) -> float | None:
    """'1 299,99€' -> 1299.99；'GRATUIT' -> 0.0；无法识别 -> None"""
    if not raw:
        return None
    s = raw.strip().lower()
    if "gratuit" in s or s == "free":
        return 0.0
    s = s.replace(" ", "").replace("\xa0", "").replace(" ", "").replace("€", "")
    m = re.search(r"\d+(?:[.,]\d+)*", s)
    if not m:
        return None
    num = m.group(0)
    if "," in num:
        num = num.replace(".", "").replace(",", ".")
    elif num.count(".") > 1 or re.search(r"\.\d{3}$", num):
        num = num.replace(".", "")
    try:
        return round(float(num), 2)
    except ValueError:
        return None


def split_title(raw_title: str) -> tuple[int | None, str]:
    """'110° - Écran PC ...' -> (110, 'Écran PC ...')"""
    m = TEMP_RE.match(raw_title)
    if m:
        return int(m.group(1)), raw_title[m.end():].strip()
    return None, raw_title.strip()


# 标题开头的品类说明，生成型号键时去掉
_PREFIX_RE = re.compile(
    r"^(ecran pc|ecran gamer|ecran gaming|ecran|moniteur|smartphone|telephone|"
    r"montre connectee|montre gps connectee|montre gps|montre|smartwatch)\b"
    r"(?:\s*\d+(?:[.,]\d+)?\s*(?:pouces\b)?)*\s*",
)
_CAPACITY_RE = re.compile(r"\b(\d{2,4})\s?(go|to)\b")
_SIZE_MM_RE = re.compile(r"\b(\d{2})\s?mm\b")


def product_key(title: str) -> str | None:
    """把同一型号的不同写法归为一个键。
    'Smartphone 6,3'' Apple iPhone 17 - 256 Go, Sauge' -> 'apple-iphone-17-256go'
    'Écran PC 24" Samsung G31H - Full HD, 180 Hz'      -> 'samsung-g31h'
    """
    t = THIRD_PARTY_RE.sub("", title)
    t = re.sub(r"\(.*?\)", " ", t)
    t = t.replace('"', " pouces ").replace("''", " pouces ").replace("″", " pouces ")
    norm = normalize(t)
    raw_head, sep, _ = t.partition(" - ")
    head = normalize(raw_head) if sep else " ".join(norm.split()[:6])  # 无分隔时取前 6 个词
    head = _PREFIX_RE.sub("", head).strip()
    head = re.sub(r"\b(ram \d+ ?go|\d+ ?hz|pouces)\b", " ", head)
    tokens = [w for w in re.split(r"[\s,]+", head) if w and not re.fullmatch(r"\d+[.,]\d+", w)]
    if not tokens:
        return None
    key = tokens[:6]
    cap = _CAPACITY_RE.findall(norm)
    if cap:
        key.append(f"{cap[-1][0]}{cap[-1][1]}")  # 最后一个通常是存储容量（前面可能是 RAM）
    mm = _SIZE_MM_RE.search(norm)
    if mm:
        key.append(f"{mm.group(1)}mm")
    # 去重并保持顺序
    seen, out = set(), []
    for k in key:
        k = k.strip(".,+")
        if k and k not in seen:
            seen.add(k)
            out.append(k)
    return "-".join(out) or None


def parse_feed(xml_text: str, source: str = "") -> list[Deal]:
    root = ET.fromstring(xml_text)
    deals: list[Deal] = []
    for item in root.iter("item"):
        raw_title = (item.findtext("title") or "").strip()
        link = (item.findtext("link") or "").strip()
        guid = (item.findtext("guid") or link).strip()
        if not raw_title or not guid:
            continue
        temp, title = split_title(raw_title)
        merchant_el = item.find(f"{{{PEPPER_NS}}}merchant")
        merchant = merchant_el.get("name") if merchant_el is not None else None
        price = parse_price(merchant_el.get("price")) if merchant_el is not None else None
        posted = None
        pub = item.findtext("pubDate")
        if pub:
            try:
                posted = parsedate_to_datetime(pub)
            except (TypeError, ValueError):
                posted = None
        deals.append(Deal(
            guid=guid,
            title=title,
            url=link or guid,
            merchant=merchant,
            price=price,
            temperature=temp,
            third_party=bool(THIRD_PARTY_RE.search(title)),
            category=(item.findtext("category") or "").strip() or None,
            posted_at=posted,
            source=source,
            product_key=product_key(title),
        ))
    return deals
