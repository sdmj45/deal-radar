"""全网补充线索：Dealabs 之外，用 Tavily 在法国商家和比价站里搜索，提取价格并给出评价。

纯函数部分（extract_prices / evaluate / format_leads）必须和 worker/src/helpers.js 里的同名函数保持一致，
两边共用 tests/fixtures/web_cases.json 做一致性测试。
"""
from __future__ import annotations

import html
import logging
import re
import unicodedata
from statistics import median
from urllib.parse import urlparse

import requests

from . import config, db

log = logging.getLogger(__name__)

# 可信的法国零售商和品牌官网；用户自己加的站点不在这里，会被标成“非主流站点”
SHOP_SITES = [
    "amazon.fr", "fnac.com", "darty.com", "boulanger.com", "ldlc.com", "materiel.net",
    "grosbill.com", "cybertek.fr", "topachat.com", "cdiscount.com", "rueducommerce.fr",
    "pccomponentes.fr", "ubaldi.com", "backmarket.fr", "rakuten.com", "carrefour.fr",
    "auchan.fr", "e.leclerc", "electrodepot.fr", "conforama.fr", "decathlon.fr",
    "samsung.com", "apple.com", "dell.com", "lenovo.com", "hp.com", "asus.com",
    "garmin.com", "bouyguestelecom.fr", "sfr.fr", "orange.fr", "sosh.fr",
]
# 欧盟邻国（德/西/意/荷/比）的主流商家：欧元计价，寄法国要另算运费，售后和保修要自己核实
EU_SITES = [
    "amazon.de", "amazon.es", "amazon.it", "amazon.nl", "amazon.com.be", "alternate.de",
    "notebooksbilliger.de", "mindfactory.de", "caseking.de", "cyberport.de", "computeruniverse.net",
    "mediamarkt.de", "mediamarkt.es", "mediamarkt.it", "mediamarkt.nl", "mediamarkt.be",
    "saturn.de", "pccomponentes.com", "coolblue.nl", "coolblue.be", "bol.com", "unieuro.it",
    "euronics.it", "expert.de",
]
# 比价站、社区和科技媒体：能给线索，但要点进去确认真正的卖家
INFO_SITES = [
    "dealabs.com", "idealo.fr", "lesnumeriques.com", "clubic.com", "frandroid.com",
    "phonandroid.com", "01net.com", "futura-sciences.com", "lcd-compare.com",
    "touslesprix.com", "bonne-promo.com", "comparez-malin.fr", "montre-cardio-gps.fr",
    "lesmobiles.com", "numerama.com", "generation-nt.com", "journaldugeek.com",
]
DEFAULT_SITES = SHOP_SITES + EU_SITES + INFO_SITES
SCAN_EXCLUDE = {"dealabs.com"}  # 每日推送已经读 Dealabs RSS，全网扫描不再重复

KIND_LABEL = {
    "shop": "可信商家",
    "eu": "欧盟商家，需加运费并核实售后",
    "info": "比价/资讯站，需点进核实商家",
    "other": "非主流站点，注意核实商家和保修",
}
# 欧盟商家寄法国的运费（欧元）。这是代码里的兜底估算表：页面抓不到运费时才用，下单前以结账页为准
SHIP_TABLE = {
    "amazon.de": 5.99, "amazon.es": 5.99, "amazon.it": 5.99, "amazon.nl": 5.99, "amazon.com.be": 5.99,
    "alternate.de": 14.99, "notebooksbilliger.de": 12.99, "mindfactory.de": 14.99, "caseking.de": 12.99,
    "cyberport.de": 12.99, "computeruniverse.net": 9.99, "mediamarkt.de": 14.99, "mediamarkt.es": 14.99,
    "mediamarkt.it": 14.99, "mediamarkt.nl": 14.99, "mediamarkt.be": 14.99, "saturn.de": 14.99,
    "pccomponentes.com": 9.99, "coolblue.nl": 9.99, "coolblue.be": 9.99, "bol.com": 9.99,
    "unieuro.it": 14.99, "euronics.it": 14.99, "expert.de": 14.99,
}
ALT_COUNT = 3  # 首选之外再列几个备选
RISK_NOTE = "海外退货、保修和运费请在结账页核实"
MIN_PRICE = 15  # 低于这个数的多半是配件或运费

# ---------- 价格提取 ----------

_SEP = "   "
_INT = rf"\d{{1,3}}(?:[{_SEP}]\d{{3}})+|\d+"
_RE_CENTS = re.compile(r"(?<![\d.,])(\d{1,4})€(\d{2})(?!\d)")  # 64€99
_RE_AFTER = re.compile(rf"(?<![\d.,])({_INT})(?:[.,](\d{{1,2}}))?(?!\d)\s?(?:€|eur\b|euros?\b)", re.I)
_RE_BEFORE = re.compile(rf"(?:€|\beur\b)\s?({_INT})(?:[.,](\d{{1,2}}))?(?!\d)", re.I)
# 价格前面出现这些词：它是旧价、折扣额、运费、分期，不是售价
_BAD_BEFORE = re.compile(
    r"\b(?:economi\w*|remise|reduction|bonus|odr|code|livraison|frais|port|mois|mensu\w*|"
    r"au lieu de|pvc|conseill\w*|initial\w*|origine|ancien\w*|avant|hors|habituel\w*|catalogue)\W{0,3}$"
)
_BAD_AFTER = re.compile(
    r"^\s?(?:(?:de\s)?(?:reduction|remise|offert\w*|bonus|economi\w*|moins|frais|livraison|port)\b"
    r"|(?:/|par\s)\s?mois|(?:en|x)\s?\d)"
)


def _fold(s: str) -> str:
    s = unicodedata.normalize("NFKD", s)
    return re.sub(r"[̀-ͯ]", "", s).lower()


def _to_number(int_part: str, dec: str | None) -> float:
    n = float(re.sub(r"[   ]", "", int_part))
    if dec:
        n += int(dec.ljust(2, "0")) / 100
    return n


def extract_prices(text: str) -> list[float]:
    """按出现顺序返回文本里的“售价”（欧元），排除旧价、折扣额、运费和分期。"""
    text = text or ""
    found: list[tuple[int, int, float]] = []
    masked = text
    for m in _RE_CENTS.finditer(text):
        found.append((m.start(), m.end(), int(m.group(1)) + int(m.group(2)) / 100))
        masked = masked[: m.start()] + " " * (m.end() - m.start()) + masked[m.end():]
    for rx in (_RE_AFTER, _RE_BEFORE):
        spans = []
        for m in rx.finditer(masked):
            found.append((m.start(), m.end(), _to_number(m.group(1), m.group(2))))
            spans.append((m.start(), m.end()))
        for s, e in spans:
            masked = masked[:s] + " " * (e - s) + masked[e:]
    out = []
    for start, end, value in sorted(found):
        if not 5 <= value <= 5000:
            continue
        if start > 0 and text[start - 1] in "-−":
            continue
        if _BAD_BEFORE.search(_fold(text[max(0, start - 24): start])):
            continue
        if _BAD_AFTER.search(_fold(text[end: end + 24])):
            continue
        out.append(round(value, 2))
    return out


def pick_price(title: str, content: str) -> float | None:
    """搜索摘要里常有几个价格，取最低的合理价；摘要价只是线索，下单前要点开确认。"""
    prices = [p for p in extract_prices(f"{title} {content}") if p >= MIN_PRICE]
    return min(prices) if prices else None


# ---------- 站点分类与评价 ----------

def host_of(url: str) -> str:
    h = (urlparse(url or "").hostname or "").lower()
    return h[4:] if h.startswith("www.") else h


def site_of(host: str) -> str:
    """把 www.boulanger.com / m.boulanger.com 归到 boulanger.com。"""
    for d in sorted(DEFAULT_SITES, key=len, reverse=True):
        if host == d or host.endswith("." + d):
            return d
    return host


def classify(host: str) -> str:
    site = site_of(host)
    if site in SHOP_SITES:
        return "shop"
    if site in EU_SITES:
        return "eu"
    if site in INFO_SITES:
        return "info"
    return "other"


def _round_half_up(x: float) -> int:
    return int(x + 0.5)


def evaluate(results: list[dict], max_price: float | None = None) -> tuple[list[dict], str]:
    """results: [{title, url, content}]。返回 (行, 摘要)。行按“有价格的从低到高、无价格的在后”排序。"""
    rows = []
    for r in results:
        title = r.get("title") or ""
        host = host_of(r.get("url") or "")
        rows.append({
            "title": title, "url": r.get("url") or "", "site": site_of(host), "kind": classify(host),
            "price": pick_price(title, r.get("content") or ""), "tags": [],
        })
    prices = [r["price"] for r in rows if r["price"] is not None]
    med = median(prices) if len(prices) >= 3 else None
    for r in rows:
        r["tags"].append(KIND_LABEL[r["kind"]])
        p = r["price"]
        if p is None:
            r["tags"].append("摘要里没有价格")
            continue
        if max_price is not None:
            r["tags"].append("低于预算" if p <= max_price else "超预算")
        if med is not None:
            if p <= med * 0.85:
                r["tags"].append(f"比同批中位价 {_round_half_up(med)} € 低 {_round_half_up((1 - p / med) * 100)}%")
            elif p >= med * 1.15:
                r["tags"].append("高于同批中位价")
    rows.sort(key=lambda r: (r["price"] is None, r["price"] or 0))

    priced = [r for r in rows if r["price"] is not None]
    if not priced:
        return rows, "摘要里都没有价格，请点开链接核实。"
    ok = [r for r in priced if max_price is None or r["price"] <= max_price]
    best = next((r for r in ok if r["kind"] == "shop"), None) or (ok[0] if ok else None)
    parts = [f"共 {len(priced)} 条带价格：最低 {priced[0]['price']:.2f} €"]
    if med is not None:
        parts[0] += f"，中位 {_round_half_up(med)} €"
    if best:
        parts.append(f"相对最划算：{best['site']} {best['price']:.2f} €（{KIND_LABEL[best['kind']]}）")
    else:
        parts.append("没有符合预算的结果")
    parts.append("价格取自搜索摘要，可能是起售价或旧价，下单前以商家页面为准")
    return rows, "。".join(parts) + "。"


_RE_SHIP = re.compile(
    r"(?:livraison|frais de port|versand|lieferung|envio|spedizione|verzending|shipping|delivery)\W{0,3}"
    r"(?:[^\d\n]{0,25}?)(?:(gratuit\w*|gratis|kostenlos|free|offert\w*|gratuita)|(\d{1,3}(?:[.,]\d{1,2})?)\s?(?:€|eur))")


def ship_from_text(text: str) -> float | None:
    """从商品页文本里找“运费”：写着免费返回 0，写着金额返回金额，找不到返回 None。"""
    m = _RE_SHIP.search(_fold(text or ""))
    if not m:
        return None
    if m.group(1):
        return 0.0
    v = float(m.group(2).replace(",", "."))
    return v if v <= 60 else None


def ship_of(row: dict) -> tuple[float | None, str]:
    """返回 (运费, 来源)：页面抓取 > 商家运费表 > 未知。法国商家没抓到就按 0 算。"""
    if row.get("ship") is not None:
        return row["ship"], "页面抓取"
    if row["kind"] == "shop":
        return 0.0, ""
    if row["site"] in SHIP_TABLE:
        return SHIP_TABLE[row["site"]], "商家运费表估算"
    return None, "运费未知"


def recommend(rows: list[dict], max_price: float | None = None) -> str | None:
    """比“商品价 + 寄法国运费”的总价。只有外国商家总价低于法国最低价才推荐外国商家；没有可推荐的返回 None。"""
    fr, eu, unknown = [], [], []
    for r in rows:
        if r["price"] is None or r["kind"] not in ("shop", "eu"):
            continue
        if max_price is not None and r["price"] > max_price:
            continue
        ship, src = ship_of(r)
        if ship is None:
            unknown.append(r)
            continue
        (fr if r["kind"] == "shop" else eu).append((round(r["price"] + ship, 2), r, ship, src))
    fr.sort(key=lambda c: c[0])
    eu.sort(key=lambda c: c[0])
    if not fr and not eu:
        return None
    line = ""
    if eu and (not fr or eu[0][0] < fr[0][0]):
        total, r, ship, src = eu[0]
        line = f"首选：{r['site']} 商品 {r['price']:.2f} € + 运费 {ship:.2f} €（{src}）= {total:.2f} €"
        if fr:
            line += f"，比法国最低 {fr[0][0]:.2f} €（{fr[0][1]['site']}）省 {fr[0][0] - total:.2f} €"
        else:
            line += "（没有可比的法国报价）"
        line += f"。注意：{RISK_NOTE}"
    else:
        total, r, ship, src = fr[0]
        line = f"首选：{r['site']} {total:.2f} €（法国商家）"
        if eu:
            line += f"；国外最低 {eu[0][1]['site']} 含运费 {eu[0][0]:.2f} €，没有更便宜"
    if unknown:
        u = min(unknown, key=lambda x: x["price"])
        if total is not None and u["price"] < total:
            line += f"；另有 {u['site']} 商品价 {u['price']:.2f} €，运费未知，需自行核实"
    line += "。"
    best_row = r
    rest = sorted((c for c in fr + eu if c[1] is not best_row), key=lambda c: c[0])[:ALT_COUNT]
    if rest:
        line += "\n备选："
        for i, (t, rr, sh, sr) in enumerate(rest, 2):
            if rr["kind"] == "shop":
                line += f"\n{i}. {rr['site']} {t:.2f} €（法国商家）"
            else:
                line += f"\n{i}. {rr['site']} 商品 {rr['price']:.2f} € + 运费 {sh:.2f} €（{sr}）= {t:.2f} €"
    return line


def verify_top(rows: list[dict], n: int = 3) -> None:
    """对价格最低的前 n 个可信商家线索抓商品页（Jina Reader，免费免密钥），补上真实运费并核对摘要价。任何失败静默跳过。"""
    cand = [r for r in rows if r["price"] is not None and r["kind"] in ("shop", "eu") and r["url"]]
    for r in sorted(cand, key=lambda r: r["price"])[:n]:
        try:
            resp = requests.get("https://r.jina.ai/" + r["url"], timeout=25, headers={"Accept": "text/plain"})
            if not resp.ok:
                continue
            text = resp.text[:60000]
            ship = ship_from_text(text)
            if ship is not None:
                r["ship"] = ship
            if r["price"] in extract_prices(text):
                r["tags"].append("页面已核实价格")
            else:
                r["tags"].append("页面未见该价格，以商家页为准")
        except Exception as e:  # 页面抓取是可选环节
            log.warning("抓取页面失败：%s", e)


def format_leads(heading: str, rows: list[dict], summary: str, limit: int = 5,
                 max_price: float | None = None) -> str:
    e = html.escape
    lines = [f"<b>{e(heading)}</b>"]
    for i, r in enumerate(rows[:limit], 1):
        price = f"{r['price']:.2f} €" if r["price"] is not None else "无价格"
        lines.append(
            f'{i}. <a href="{e(r["url"], quote=True)}">{e(r["title"] or r["url"])}</a>\n'
            f"   {price} · {e(r['site'])} · {e('，'.join(r['tags']))}"
        )
    lines.append(f"评价：{e(summary)}")
    rec = recommend(rows, max_price)
    if rec:
        lines.append(f"🏆 {e(rec)}")
    return "\n".join(lines)


# ---------- 联网：Tavily 搜索与每日扫描 ----------

def tavily_search(query: str, domains: list[str] | None = None, time_range: str | None = None,
                  max_results: int = 6) -> list[dict] | None:
    """失败返回 None（调用方据此跳过，不记额度）。"""
    if not config.TAVILY_API_KEY:
        return None
    body = {"query": query, "search_depth": "basic", "max_results": max_results}
    if domains:
        body["include_domains"] = domains[:300]
    if time_range:
        body["time_range"] = time_range
    try:
        r = requests.post(
            "https://api.tavily.com/search",
            headers={"Authorization": f"Bearer {config.TAVILY_API_KEY}"},
            json=body, timeout=40,
        )
        if not r.ok:
            log.warning("Tavily 返回 %s", r.status_code)
            return None
        return [{"title": x.get("title"), "url": x.get("url"), "content": x.get("content")}
                for x in r.json().get("results", [])]
    except requests.RequestException as e:
        log.warning("Tavily 请求失败：%s", e)
        return None


def brave_search(query: str, time_range: str | None = None, max_results: int = 10) -> list[dict] | None:
    """Brave Search（免费档）。不限站点，结果交给 classify 标注可信度；失败返回 None。"""
    if not config.BRAVE_API_KEY:
        return None
    params = {"q": query, "country": "fr", "search_lang": "fr", "count": max_results}
    if time_range == "week":
        params["freshness"] = "pw"
    try:
        r = requests.get(
            "https://api.search.brave.com/res/v1/web/search",
            headers={"X-Subscription-Token": config.BRAVE_API_KEY, "Accept": "application/json"},
            params=params, timeout=40,
        )
        if not r.ok:
            log.warning("Brave 返回 %s", r.status_code)
            return None
        items = (r.json().get("web") or {}).get("results", [])
        return [{"title": x.get("title"), "url": x.get("url"), "content": x.get("description")} for x in items]
    except (requests.RequestException, ValueError) as e:
        log.warning("Brave 请求失败：%s", e)
        return None


def google_search(query: str, time_range: str | None = None, max_results: int = 10) -> list[dict] | None:
    """Google Programmable Search（免费 100 次/天）。需要 GOOGLE_CSE_KEY 和 GOOGLE_CSE_CX；失败返回 None。"""
    if not (config.GOOGLE_CSE_KEY and config.GOOGLE_CSE_CX):
        return None
    params = {"key": config.GOOGLE_CSE_KEY, "cx": config.GOOGLE_CSE_CX, "q": query,
              "num": min(max_results, 10), "gl": "fr", "lr": "lang_fr"}
    if time_range == "week":
        params["dateRestrict"] = "w1"
    try:
        r = requests.get("https://www.googleapis.com/customsearch/v1", params=params, timeout=40)
        if not r.ok:
            log.warning("Google CSE 返回 %s", r.status_code)
            return None
        return [{"title": x.get("title"), "url": x.get("link"), "content": x.get("snippet")}
                for x in r.json().get("items", [])]
    except (requests.RequestException, ValueError) as e:
        log.warning("Google CSE 请求失败：%s", e)
        return None


def multi_search(query: str, domains: list[str] | None = None, time_range: str | None = None,
                 skip: set[str] | None = None, used: list[str] | None = None) -> list[dict] | None:
    """所有已配置的搜索源各搜一次，按链接去重合并。全部失败/都没配置返回 None（调用方据此跳过）。
    skip：额度用完的来源名；used：返回时填入实际成功的来源名（用于分来源记账）。"""
    skip = skip or set()
    merged, seen, ok = [], set(), False
    for name, fn in (("tavily", lambda: tavily_search(query, domains, time_range=time_range)),
                     ("brave", lambda: brave_search(query, time_range)),
                     ("google", lambda: google_search(query, time_range))):
        if name in skip:
            continue
        try:
            res = fn()
        except Exception as e:  # 任何一个来源出错都不影响其他来源
            log.warning("搜索源异常：%s", e)
            res = None
        if res is None:
            continue
        ok = True
        if used is not None:
            used.append(name)
        for x in res:
            key = (x.get("url") or "").split("#")[0].rstrip("/")
            if key and key not in seen:
                seen.add(key)
                merged.append(x)
    return merged if ok else None


def exhausted_sources(conn) -> set[str]:
    """额度已用完的来源（按各自的免费额度分别判断）。"""
    out = set()
    if db.month_search_used(conn, "tavily") >= config.WEB_SCAN_BUDGET:
        out.add("tavily")
    if db.month_search_used(conn, "brave") >= config.BRAVE_MONTHLY_LIMIT:
        out.add("brave")
    if db.day_search_used(conn, "google") >= config.GOOGLE_DAILY_LIMIT:
        out.add("google")
    return out


def _worth_showing(row: dict, max_price: float | None, med: float | None) -> bool:
    """有预算：价格不超预算；没预算：不高于同批中位价（同批不足 3 条时不过滤）。"""
    if row["price"] is None:
        return False
    if max_price is not None:
        return row["price"] <= max_price
    return med is None or row["price"] <= med


def scan(conn, watches, now_label: str = "") -> list[str]:
    """对每个有 web_query 的关注项做一次全网搜索，返回要推送的 HTML 段落。

    节流全靠数据库：同一关注项 WEB_SCAN_INTERVAL_HOURS 小时内只扫一次；本月额度超过 WEB_SCAN_BUDGET 就停，
    给手动 /search 留余量。任何失败都只记日志，不影响 Dealabs 推送。
    """
    if not (config.TAVILY_API_KEY or config.BRAVE_API_KEY or config.GOOGLE_CSE_KEY) or config.WEB_SCANS_PER_RUN <= 0:
        return []
    skip = exhausted_sources(conn)
    if len(skip) >= sum(map(bool, (config.TAVILY_API_KEY, config.BRAVE_API_KEY,
                                   config.GOOGLE_CSE_KEY and config.GOOGLE_CSE_CX))):
        log.info("所有搜索源的额度都已用完（%s），跳过全网扫描", ",".join(sorted(skip)))
        return []
    domains = [d for d in db.get_sites(conn, DEFAULT_SITES) if d not in SCAN_EXCLUDE]
    blocks, done = [], 0
    for w in watches:
        if done >= config.WEB_SCANS_PER_RUN:
            break
        if not w.web_query:
            continue
        tag = f"webscan:{w.id}"
        if db.recent_scan(conn, tag, config.WEB_SCAN_INTERVAL_HOURS):
            continue
        used: list[str] = []
        results = multi_search(w.web_query, domains, time_range="week", skip=skip, used=used)
        if results is None:
            continue
        done += 1
        for src in used:
            db.log_search(conn, tag, source=src)
        rows, summary = evaluate(results, w.max_price)
        prices = [r["price"] for r in rows if r["price"] is not None]
        med = median(prices) if len(prices) >= 3 else None
        fresh = [r for r in rows
                 if _worth_showing(r, w.max_price, med) and not db.lead_seen(conn, r["url"])][:3]
        if not fresh:
            continue
        for r in fresh:
            db.record_lead(conn, r["url"], w.id, r["title"], r["price"])
        verify_top(fresh)
        blocks.append(format_leads(f"🌐 [{w.name}] 其他网站线索", fresh, summary, max_price=w.max_price))
    return blocks
