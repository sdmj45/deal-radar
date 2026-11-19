"""端到端测试：需要一个真实的 Postgres（设置 TEST_DATABASE_URL），否则自动跳过。"""
import os
from datetime import datetime
from pathlib import Path
from zoneinfo import ZoneInfo

import pytest

DB = os.getenv("TEST_DATABASE_URL")
pytestmark = pytest.mark.skipif(not DB, reason="需要 TEST_DATABASE_URL")
FIX = (Path(__file__).parent / "fixtures" / "hot.xml").read_text()


@pytest.fixture
def env(monkeypatch):
    import psycopg

    from radar import config, db, main, notify

    with psycopg.connect(DB, autocommit=True) as c:
        c.execute("TRUNCATE deals, price_history, runs RESTART IDENTITY")
        c.execute("UPDATE settings SET value='false' WHERE key='paused'")
    monkeypatch.setattr(config, "DATABASE_URL", DB)
    monkeypatch.setattr(db, "DATABASE_URL", DB)
    monkeypatch.setattr(config, "FEEDS", [("hot", "x")])
    monkeypatch.setattr(main, "fetch", lambda url: FIX)
    sent = []
    monkeypatch.setattr(main, "send_telegram", lambda text: sent.append(text))
    monkeypatch.setattr(main, "gemini_comments", lambda items: {"0": "测试点评"})
    monkeypatch.setattr(main, "ping_healthcheck", lambda *a, **k: None)
    return main, sent


def test_full_run_pushes_once(env):
    main, sent = env
    assert main.run(force=True) == 0
    assert len(sent) == 1
    msg = sent[0]
    assert "Samsung G31H" in msg and "iPhone 17 Pro" in msg and "Apple Watch" in msg
    assert "Coque" not in msg and "SONOFF" not in msg and "Station" not in msg
    assert "测试点评" in msg and "数据不足" in msg

    # 同样的数据再跑一次：不能重复推送
    assert main.run(force=True) == 0
    assert len(sent) == 1


def test_slot_logic():
    from radar.main import current_slot
    tz = ZoneInfo("Europe/Paris")
    assert current_slot(datetime(2026, 11, 19, 7, 20, tzinfo=tz), False) == "2026-11-19-morning"
    assert current_slot(datetime(2026, 11, 19, 19, 40, tzinfo=tz), False) == "2026-11-19-evening"
    assert current_slot(datetime(2026, 11, 19, 6, 17, tzinfo=tz), False) is None
    assert current_slot(datetime(2026, 11, 19, 6, 17, tzinfo=tz), True).startswith("manual-")
