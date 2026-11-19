from datetime import date, timedelta
from pathlib import Path

from radar.parse import parse_feed, parse_price, product_key, split_title
from radar.rules import Watch, is_trusted, match_watch, should_push, verdict

FIX = Path(__file__).parent / "fixtures" / "hot.xml"

WATCHES = [
    Watch(1, "显示器", ["ecran pc", "moniteur", "monitor"],
          ["station d accueil", "dock", "hub", "tv"], None, 100),
    Watch(2, "手机", ["smartphone", "iphone", "galaxy s", "pixel"],
          ["coque", "protection", "chargeur", "buds", "pixel watch"], None, 100),
    Watch(3, "手表", ["montre", "apple watch", "garmin"], ["protection", "cadran"], None, 100),
]


def deals_by_guid():
    return {d.guid.rsplit("-", 1)[-1]: d for d in parse_feed(FIX.read_text(), "hot")}


def test_parse_feed_fields():
    d = deals_by_guid()
    assert len(d) == 6
    s = d["1"]
    assert s.temperature == 230 and s.price == 129.99 and s.merchant == "Amazon"
    assert s.title.startswith("Écran PC 24")
    assert d["2"].third_party is True
    assert d["3"].price == 1079.0
    assert d["6"].temperature == -12 and d["6"].price == 0.0


def test_parse_price_variants():
    assert parse_price("9,99€") == 9.99
    assert parse_price("1 299,99€") == 1299.99
    assert parse_price("1.299,00 €") == 1299.0
    assert parse_price("89€") == 89.0
    assert parse_price("GRATUIT") == 0.0
    assert parse_price("") is None


def test_split_title():
    assert split_title("110° - Pistolet") == (110, "Pistolet")
    assert split_title("Pistolet") == (None, "Pistolet")


def test_product_keys():
    assert product_key('Écran PC 24" Samsung G31H - Full HD, 180 Hz, 1 ms - Noir') == "samsung-g31h"
    assert product_key("Smartphone 6,3'' Apple iPhone 17 - 256 Go, Sauge") == "apple-iphone-17-256go"
    assert product_key("Smartphone 6,3'' Apple iPhone 17 Pro - RAM 12 Go, 256 Go, Sauge") == "apple-iphone-17-pro-256go"
    assert product_key("Montre Connectée Apple Watch Series 11 GPS - 46mm, Boîtier Aluminium") \
        == "apple-watch-series-11-gps-46mm"


def test_matching_and_exclusions():
    d = deals_by_guid()
    assert match_watch(d["1"], WATCHES).name == "显示器"
    assert match_watch(d["3"], WATCHES).name == "手机"
    assert match_watch(d["4"], WATCHES) is None          # 手机壳被排除
    assert match_watch(d["5"], WATCHES).name == "手表"
    assert match_watch(d["6"], WATCHES) is None          # 扩展坞不算显示器
    assert match_watch(d["2"], WATCHES) is None


def test_should_push():
    d = deals_by_guid()
    w = WATCHES[0]
    assert should_push(d["1"], w, True) == (True, "热度达标")
    capped = Watch(1, "显示器", ["ecran pc"], [], 100.0, 100)
    assert should_push(d["1"], capped, True)[0] is False
    d["1"].temperature = None
    assert should_push(d["1"], w, True) == (False, "等待热度")
    priced = Watch(1, "显示器", ["ecran pc"], [], 150.0, 100)
    assert should_push(d["1"], priced, True) == (True, "低于心理价位（新帖）")


def test_third_party_excluded():
    d = deals_by_guid()
    w = Watch(9, "开关", ["sonoff"], [], None, 100)
    assert should_push(d["2"], w, True) == (False, "第三方卖家")
    assert should_push(d["2"], w, False)[0] is True


def test_trusted_merchants_word_boundary():
    assert is_trusted("Amazon") and is_trusted("Boulanger") and is_trusted("Free Mobile")
    assert not is_trusted("Shopix")   # 不应因为包含 "hp" 而被当作 HP
    assert not is_trusted(None)


def test_verdicts():
    today = date(2026, 11, 19)
    d = lambda n: today - timedelta(days=n)  # noqa: E731
    assert verdict(100, [(d(1), 120)], today).startswith("数据不足")
    hist = [(d(25), 130), (d(18), 125), (d(5), 140)]
    assert verdict(110, hist, today).startswith("近 30 天新低")
    assert verdict(126, hist, today).startswith("接近")
    assert verdict(135, hist, today).startswith("不是新低")
    pump = [(d(40), 100), (d(30), 100), (d(20), 100), (d(10), 140), (d(5), 140)]
    assert verdict(105, pump, today).startswith("疑似先涨后降")
    assert "第三方卖家" in verdict(105, pump, today, third_party=True)
