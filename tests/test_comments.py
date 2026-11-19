from radar import comments, config, main
from radar.comments import extract_price_mentions, summarize_without_llm

PAGE = """
Écran PC 24" Samsung G31H - Full HD, 180 Hz
129,99€ - Amazon
Voir le deal
Autres deals : Clé USB 64 Go à 9,99€ chez Fnac
Commentaires
jeanmi : Il était à 109€ pendant le Black Friday l'an dernier, pas un bon plan.
sophie : Déjà vu à 119,99 € chez Darty le mois dernier.
paul : Prix habituel 159 € donc ça reste correct.
lucas : Livraison à 4,99€ en plus, attention.
marc : Il y a 2 ans je l'ai payé 129,99€.
"""


def test_extract_only_past_price_sentences():
    found = extract_price_mentions(PAGE, 129.99)
    prices = [m["price"] for m in found]
    assert prices == [109.0, 119.99, 159.0]          # 运费 4,99 € 太小被过滤；与现价相同的忽略
    assert "Black Friday" in found[0]["snippet"]


def test_extract_without_current_price():
    assert [m["price"] for m in extract_price_mentions(PAGE, None)][:3] == [109.0, 119.99, 159.0]


def test_summary_without_llm():
    found = extract_price_mentions(PAGE, 129.99)
    s = summarize_without_llm(found, 129.99)
    assert "109 €" in s and "低于现价" in s
    assert summarize_without_llm([], 129.99) is None
    assert "都不低于现价" in summarize_without_llm([{"price": 150.0, "snippet": "x"}], 129.99)


def test_lookup_only_for_insufficient_data(monkeypatch):
    calls = []
    monkeypatch.setattr(comments, "fetch_page_text", lambda url: calls.append(url) or PAGE)
    monkeypatch.setattr(comments.time, "sleep", lambda s: None)
    cands = [
        {"url": "a", "price": 129.99, "verdict": "数据不足"},
        {"url": "b", "price": 129.99, "verdict": "近 30 天新低（此前最低 140.00 €）"},
        {"url": "c", "price": 129.99, "verdict": "数据不足（第三方卖家）"},
    ]
    comments.lookup(cands, max_lookups=1)
    assert calls == ["a"] and len(cands[0]["mentions"]) == 3 and "mentions" not in cands[2]


def test_lookup_survives_fetch_failure(monkeypatch):
    monkeypatch.setattr(comments, "fetch_page_text", lambda url: None)
    monkeypatch.setattr(comments.time, "sleep", lambda s: None)
    cands = [{"url": "a", "price": 10.0, "verdict": "数据不足"}]
    comments.lookup(cands, max_lookups=3)
    assert cands[0]["mentions"] == []


def test_enrich_verdict():
    cands = [{"price": 129.99, "verdict": "数据不足（非主流商家）",
              "mentions": [{"price": 109.0, "snippet": ""}, {"price": 159.0, "snippet": ""}]},
             {"price": 129.99, "verdict": "数据不足", "mentions": [{"price": 128.0, "snippet": ""}]}]
    main.enrich_verdicts(cands)
    assert cands[0]["verdict"] == "数据不足；评论称曾低至 109 €（非主流商家）"
    assert cands[1]["verdict"] == "数据不足"          # 只低 1.5%，不算明显更低


def test_proxy_url(monkeypatch):
    monkeypatch.setattr(config, "WORKER_URL", "")
    assert main.proxy_url("https://www.dealabs.com/rss/hot") is None
    monkeypatch.setattr(config, "WORKER_URL", "https://bot.example.workers.dev")
    monkeypatch.setattr(config, "WEBHOOK_SECRET", "s")
    assert main.proxy_url("https://www.dealabs.com/rss/groupe/ecrans") == \
        "https://bot.example.workers.dev/rss/groupe/ecrans"
    assert main.proxy_url("https://evil.example/rss/hot") is None


def test_fetch_falls_back_to_proxy(monkeypatch):
    monkeypatch.setattr(config, "WORKER_URL", "https://bot.example.workers.dev")
    monkeypatch.setattr(config, "WEBHOOK_SECRET", "s")
    monkeypatch.setattr(main.time, "sleep", lambda s: None)
    seen = []

    def fake_get(url, retries, **kw):
        seen.append(url)
        if "dealabs.com" in url:
            raise RuntimeError("HTTP 403")
        assert kw["params"] == {"key": "s"}
        return "<rss>ok</rss>"

    monkeypatch.setattr(main, "_get_rss", fake_get)
    assert main.fetch("https://www.dealabs.com/rss/hot") == "<rss>ok</rss>"
    assert seen == ["https://www.dealabs.com/rss/hot", "https://bot.example.workers.dev/rss/hot"]


def test_fetch_without_proxy_raises(monkeypatch):
    monkeypatch.setattr(config, "WORKER_URL", "")
    monkeypatch.setattr(main, "_get_rss", lambda url, retries, **kw: (_ for _ in ()).throw(RuntimeError("403")))
    try:
        main.fetch("https://www.dealabs.com/rss/hot")
        raise AssertionError("应当抛出异常")
    except RuntimeError as e:
        assert "403" in str(e)
