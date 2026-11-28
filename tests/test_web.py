"""全网补充线索（radar/web.py）的测试。纯函数部分与 worker/test/web.test.js 共用 fixtures/web_cases.json。"""
import json
import os
import re
from pathlib import Path

import pytest

from radar import web

ROOT = Path(__file__).parent.parent
CASES = json.loads((Path(__file__).parent / "fixtures" / "web_cases.json").read_text())
DB = os.getenv("TEST_DATABASE_URL")


def test_extract_prices_shared_cases():
    for c in CASES["extract"]:
        assert web.extract_prices(c["text"]) == c["prices"], c["text"]


def test_pick_price_shared_cases():
    for c in CASES["pick"]:
        assert web.pick_price(c["title"], c["content"]) == c["price"], c["title"]


def test_site_classification_shared_cases():
    for c in CASES["sites"]:
        h = web.host_of(c["url"])
        assert (web.site_of(h), web.classify(h)) == (c["site"], c["kind"]), c["url"]


def test_evaluate_shared_cases():
    for c in CASES["evaluate"]:
        rows, summary = web.evaluate(c["results"], c["max_price"])
        assert [{k: r[k] for k in ("site", "kind", "price", "tags")} for r in rows] == c["rows"]
        assert summary == c["summary"]


def test_evaluate_budget_and_no_price():
    rows, summary = web.evaluate([{"title": "x", "url": "https://www.boulanger.com/a", "content": "rien"}], 100)
    assert rows[0]["price"] is None and "摘要里没有价格" in rows[0]["tags"]
    assert "都没有价格" in summary
    rows, summary = web.evaluate([{"title": "x 200 €", "url": "https://www.boulanger.com/a", "content": ""}], 100)
    assert "超预算" in rows[0]["tags"] and "没有符合预算的结果" in summary


def test_format_leads_escapes_html():
    rows, summary = web.evaluate(
        [{"title": "A <b> & B", "url": "https://www.cdiscount.com/x?a=1&b=2", "content": "64,99 €"}])
    out = web.format_leads("🛒 test", rows, summary)
    assert "A &lt;b&gt; &amp; B" in out and "64.99 € · cdiscount.com" in out and "评价：" in out


def test_site_lists_match_worker():
    """Python 和 Worker 的站点清单必须一致（改一边要改另一边）。"""
    js = (ROOT / "worker" / "src" / "helpers.js").read_text()

    def js_list(name):
        body = re.search(rf"export const {name} = \[(.*?)\];", js, re.S).group(1)
        return re.findall(r'"([^"]+)"', body)

    assert js_list("SHOP_SITES") == web.SHOP_SITES
    assert js_list("INFO_SITES") == web.INFO_SITES
    assert js_list("EU_SITES") == web.EU_SITES


def test_match_watch_prefers_more_specific():
    from radar.parse import Deal
    from radar.rules import Watch, match_watch
    generic = Watch(1, "显示器", ["ecran pc", "moniteur"], [], None, 100)
    specific = Watch(2, "24寸", ["ecran pc 24 pouces"], [], 90.0, 100)
    def mk(title):
        return Deal(guid=title, title=title, url="u", merchant=None, price=None, temperature=None,
                    third_party=False, category=None, posted_at=None)
    d = mk("Écran PC 24 pouces Dell")
    assert match_watch(d, [generic, specific]).id == 2
    d2 = mk("Écran PC 27 pouces")
    assert match_watch(d2, [generic, specific]).id == 1
    # 同样具体时，编号小的优先
    twin = Watch(3, "同", ["ecran pc"], [], None, 100)
    assert match_watch(d2, [generic, twin]).id == 1


# ---------- 需要数据库的部分 ----------

needs_db = pytest.mark.skipif(not DB, reason="需要 TEST_DATABASE_URL")


@pytest.fixture
def conn(monkeypatch):
    import psycopg

    from radar import config, db
    c = psycopg.connect(DB, autocommit=True)
    c.execute("TRUNCATE web_leads, search_log")
    c.execute("DELETE FROM settings WHERE key = 'sites'")
    monkeypatch.setattr(config, "TAVILY_API_KEY", "test-key")
    monkeypatch.setattr(config, "WEB_SCANS_PER_RUN", 3)
    monkeypatch.setattr(config, "WEB_SCAN_INTERVAL_HOURS", 12)
    monkeypatch.setattr(config, "WEB_SCAN_BUDGET", 800)
    yield c, db
    c.close()


def _results(tag="a"):
    return [
        {"title": "MSI Pro MP252L 24,5\"", "url": f"https://www.cdiscount.com/{tag}", "content": "64,99 €"},
        {"title": "Dell SE2426H", "url": f"https://www.amazon.fr/{tag}", "content": "81,31 €"},
        {"title": "Écran cher", "url": f"https://www.fnac.com/{tag}", "content": "199 €"},
        {"title": "Sans prix", "url": f"https://www.darty.com/{tag}", "content": "rien"},
    ]


@needs_db
def test_scan_pushes_cheap_new_leads_once_and_throttles(conn, monkeypatch):
    c, db = conn
    calls = []
    monkeypatch.setattr(web, "tavily_search", lambda q, d=None, time_range=None, **k: calls.append((q, d)) or _results(q.replace(" ", "-")))
    watches = [w for w in db.load_watches(c) if w.web_query]
    assert watches, "schema.sql 应该给种子关注项设置 web_query"

    blocks = web.scan(c, watches)
    assert len(blocks) == len(watches)  # 每个关注项各一段
    first = blocks[0]
    assert "cdiscount.com" in first and "64.99" in first and "评价：" in first
    assert "darty.com" not in first  # 没价格的不推
    assert all("dealabs.com" not in domains for _, domains in calls)  # 全网扫描不重复搜 Dealabs
    n_calls = len(calls)

    # 12 小时内不会重复扫描
    assert web.scan(c, watches) == []
    assert len(calls) == n_calls

    # 过了间隔再扫：同样的链接已推过，不再重复
    c.execute("UPDATE search_log SET created_at = now() - interval '13 hours'")
    assert web.scan(c, watches) == []


@needs_db
def test_scan_respects_budget_and_max_price(conn, monkeypatch):
    from radar import config
    c, db = conn
    monkeypatch.setattr(web, "tavily_search", lambda *a, **k: _results())
    watches = [w for w in db.load_watches(c) if w.web_query][:1]
    watches[0].max_price = 70.0  # 只剩 64.99 的符合
    blocks = web.scan(c, watches)
    assert len(blocks) == 1 and "64.99" in blocks[0] and "81.31" not in blocks[0]

    # 本月额度超预算：停止扫描
    c.execute("TRUNCATE web_leads, search_log")
    c.execute("INSERT INTO search_log (query, credits) VALUES ('manual', 801)")
    assert web.scan(c, watches) == []


@needs_db
def test_scan_failure_is_silent_and_not_charged(conn, monkeypatch):
    c, db = conn
    monkeypatch.setattr(web, "tavily_search", lambda *a, **k: None)  # Tavily 失败
    monkeypatch.setattr(web, "brave_search", lambda *a, **k: None)
    monkeypatch.setattr(web, "google_search", lambda *a, **k: None)
    assert web.scan(c, [w for w in db.load_watches(c) if w.web_query]) == []
    assert c.execute("SELECT count(*) FROM search_log").fetchone()[0] == 0


def test_scan_off_without_key(monkeypatch):
    from radar import config
    monkeypatch.setattr(config, "TAVILY_API_KEY", "")
    assert web.scan(None, []) == []


@needs_db
def test_custom_sites_setting(conn):
    c, db = conn
    assert db.get_sites(c, ["a.fr"]) == ["a.fr"]
    c.execute("INSERT INTO settings (key, value) VALUES ('sites', 'x.fr,y.fr')")
    assert db.get_sites(c, ["a.fr"]) == ["x.fr", "y.fr"]


@needs_db
def test_load_watches_works_before_schema_upgrade(conn):
    """还没重跑新版 schema.sql（watchlist 没有 web_query 列）时，每日推送仍能读关注清单。"""
    c, db = conn
    c.execute("ALTER TABLE watchlist DROP COLUMN web_query")
    try:
        ws = db.load_watches(c)
        assert ws and all(w.web_query is None for w in ws)
    finally:
        c.execute("ALTER TABLE watchlist ADD COLUMN web_query TEXT")
        c.execute("UPDATE watchlist SET web_query = 'ecran pc 24 pouces promo' WHERE name = '显示器'")
        c.execute("UPDATE watchlist SET web_query = 'smartphone promo' WHERE name = '手机'")
        c.execute("UPDATE watchlist SET web_query = 'montre connectee promo' WHERE name = '手表'")


def test_multi_search_merges_and_dedupes(monkeypatch):
    a = [{"title": "A", "url": "https://x.fr/a/", "content": "10 €"}]
    b = [{"title": "A2", "url": "https://x.fr/a", "content": "10 €"}, {"title": "B", "url": "https://y.fr/b", "content": ""}]
    monkeypatch.setattr(web, "tavily_search", lambda *x, **k: a)
    monkeypatch.setattr(web, "brave_search", lambda *x, **k: b)
    monkeypatch.setattr(web, "google_search", lambda *x, **k: None)
    assert [r["url"] for r in web.multi_search("q")] == ["https://x.fr/a/", "https://y.fr/b"]


def test_multi_search_all_fail_returns_none(monkeypatch):
    for n in ("tavily_search", "brave_search", "google_search"):
        monkeypatch.setattr(web, n, lambda *x, **k: None)
    assert web.multi_search("q") is None


def test_recommend_matches_shared_cases():
    for c in CASES["recommend"]:
        assert web.recommend(c["rows"], c["max_price"]) == c["text"]


def test_ship_from_text_shared_cases():
    for c in CASES["ship"]:
        assert web.ship_from_text(c["text"]) == c["ship"], c["text"]


def test_ship_table_matches_worker():
    js = (ROOT / "worker" / "src" / "helpers.js").read_text()
    body = re.search(r"export const SHIP_TABLE = \{(.*?)\};", js, re.S).group(1)
    table = {k: float(v) for k, v in re.findall(r'"([^"]+)":\s*([\d.]+)', body)}
    assert table == web.SHIP_TABLE
    assert set(web.SHIP_TABLE) == set(web.EU_SITES)


def test_multi_search_skip_and_used(monkeypatch):
    monkeypatch.setattr(web, "tavily_search", lambda *a, **k: [{"title": "a", "url": "https://x.fr/a"}])
    monkeypatch.setattr(web, "brave_search", lambda *a, **k: [{"title": "b", "url": "https://y.fr/b"}])
    monkeypatch.setattr(web, "google_search", lambda *a, **k: None)
    used = []
    res = web.multi_search("q", skip={"brave"}, used=used)
    assert [r["url"] for r in res] == ["https://x.fr/a"] and used == ["tavily"]
