"""对外通知：Telegram 推送、Gemini 总结（可选）、healthchecks.io 心跳。"""
from __future__ import annotations

import html
import json
import logging
import time

import requests

from . import config

log = logging.getLogger(__name__)
TG_LIMIT = 4000  # Telegram 单条上限 4096，留余量


def _post_with_retry(url: str, retries: int = 3, **kw) -> requests.Response:
    last = None
    for i in range(retries):
        try:
            r = requests.post(url, timeout=30, **kw)
            if r.status_code < 500 and r.status_code != 429:
                return r
            last = RuntimeError(f"HTTP {r.status_code}: {r.text[:200]}")
        except requests.RequestException as e:
            last = e
        time.sleep(2 ** i * 2)
    raise last


def send_telegram(text: str) -> None:
    """发送 HTML 格式消息，过长时按段落拆分。"""
    if not (config.TELEGRAM_BOT_TOKEN and config.TELEGRAM_CHAT_ID):
        log.warning("未配置 Telegram，消息内容：\n%s", text)
        return
    url = f"https://api.telegram.org/bot{config.TELEGRAM_BOT_TOKEN}/sendMessage"
    for chunk in split_message(text):
        r = _post_with_retry(url, json={
            "chat_id": config.TELEGRAM_CHAT_ID,
            "text": chunk,
            "parse_mode": "HTML",
            "disable_web_page_preview": True,
        })
        if not r.ok:
            raise RuntimeError(f"Telegram 发送失败：{r.status_code} {r.text[:300]}")


def split_message(text: str, limit: int = TG_LIMIT) -> list[str]:
    parts, cur = [], ""
    for block in text.split("\n\n"):
        candidate = f"{cur}\n\n{block}" if cur else block
        if len(candidate) <= limit:
            cur = candidate
        else:
            if cur:
                parts.append(cur)
            cur = block[:limit]
    if cur:
        parts.append(cur)
    return parts


def format_deal(item: dict) -> str:
    """item: name, title, price, merchant, temperature, verdict, url"""
    e = html.escape
    price = f"{item['price']:.2f} €" if item.get("price") is not None else "价格见链接"
    temp = f" · 热度 {item['temperature']}°" if item.get("temperature") is not None else ""
    lines = [
        f"<b>[{e(item['name'])}]</b> {e(item['title'])}",
        f"{price} · {e(item.get('merchant') or '未知商家')}{temp}",
        f"判断：{e(item['verdict'])}",
    ]
    if item.get("comment"):
        lines.append(f"点评：{e(item['comment'])}")
    elif item.get("community"):
        lines.append(f"评论：{e(item['community'])}")
    lines.append(f'<a href="{e(item["url"], quote=True)}">查看 Dealabs</a>')
    return "\n".join(lines)


def gemini_comments(items: list[dict]) -> dict[str, str]:
    """一次请求为所有条目各写一句中文点评。失败返回空字典（降级为纯规则推送）。"""
    if not config.GEMINI_API_KEY or not items:
        return {}
    payload_items = []
    for i, it in enumerate(items):
        entry = {"id": str(i), "title": it["title"], "price_eur": it.get("price"),
                 "merchant": it.get("merchant"), "heat": it.get("temperature"),
                 "rule_verdict": it["verdict"]}
        if it.get("mentions"):
            entry["comment_snippets"] = [m["snippet"] for m in it["mentions"][:6]]
        payload_items.append(entry)
    prompt = (
        "你是一个谨慎的购物助手。下面是法国 Dealabs 上的折扣（JSON）。"
        "请为每一条写一句不超过 50 字的中文点评：这是什么产品、值不值得关注、需要注意什么。"
        "如果有 comment_snippets（网友评论原文，法语），请据此说明网友提到的过去价格，"
        "以及现价是否真的划算；评论若与本商品无关就忽略。"
        "只依据给出的信息，不要编造价格或参数；不确定就说不确定。"
        "只输出 JSON 对象，格式为 {\"id\": \"点评\"}。\n\n"
        + json.dumps(payload_items, ensure_ascii=False)
    )
    url = (f"https://generativelanguage.googleapis.com/v1beta/models/"
           f"{config.GEMINI_MODEL}:generateContent")
    try:
        r = requests.post(
            url,
            headers={"x-goog-api-key": config.GEMINI_API_KEY},
            json={
                "contents": [{"parts": [{"text": prompt}]}],
                "generationConfig": {"responseMimeType": "application/json", "temperature": 0.2},
            },
            timeout=60,
        )
        if not r.ok:
            log.warning("Gemini 不可用（%s），改用纯规则推送", r.status_code)
            return {}
        text = r.json()["candidates"][0]["content"]["parts"][0]["text"]
        data = json.loads(text)
        return {str(k): str(v)[:150] for k, v in data.items()} if isinstance(data, dict) else {}
    except Exception as e:  # noqa: BLE001 —— 任何问题都降级，不影响推送
        log.warning("Gemini 调用失败（%s），改用纯规则推送", e)
        return {}


def ping_healthcheck(suffix: str = "", body: str = "") -> None:
    if not config.HEALTHCHECK_URL:
        return
    try:
        requests.post(config.HEALTHCHECK_URL.rstrip("/") + suffix, data=body.encode()[:10000], timeout=10)
    except requests.RequestException as e:
        log.warning("心跳发送失败：%s", e)
