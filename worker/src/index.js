// DealRadar Telegram 机器人（Cloudflare Worker）
// 路由：POST /telegram  —— Telegram webhook
//       GET  /setup?key=WEBHOOK_SECRET —— 一次性注册 webhook 和命令菜单
import { neon } from "@neondatabase/serverless";
import {
  DEFAULT_SITES,
  HELP,
  dealabsFeedUrl,
  escapeHtml,
  evaluateResults,
  verifyTop,
  formatLeads,
  formatSearch,
  hasCjk,
  normalize,
  normalizeDomain,
  parseAdd,
  parseCommand,
  parsePrice,
  splitBudget,
  splitKeywords,
  splitMessage,
} from "./helpers.js";

const TAVILY_MONTHLY_LIMIT = 1000;
const TAVILY_WARN_AT = 50;

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);

    if (request.method === "POST" && url.pathname === "/telegram") {
      if (request.headers.get("X-Telegram-Bot-Api-Secret-Token") !== env.WEBHOOK_SECRET) {
        return new Response("forbidden", { status: 403 });
      }
      const update = await request.json();
      // 先回 200，避免 Telegram 因等待超时而重发；真正的处理放到后台
      ctx.waitUntil(handleUpdate(update, env).catch((e) => console.error("handleUpdate", e)));
      return new Response("ok");
    }

    if (request.method === "GET" && url.pathname === "/setup") {
      if (url.searchParams.get("key") !== env.WEBHOOK_SECRET) {
        return new Response("forbidden", { status: 403 });
      }
      return Response.json(await setup(env, `${url.origin}/telegram`));
    }

    // 备用通道：GitHub 直连 Dealabs 失败时，由每日任务改从这里读取 RSS
    if (request.method === "GET" && url.pathname.startsWith("/rss/")) {
      if (url.searchParams.get("key") !== env.WEBHOOK_SECRET) {
        return new Response("forbidden", { status: 403 });
      }
      const target = dealabsFeedUrl(url.pathname);
      if (!target) return new Response("feed not allowed", { status: 400 });
      const r = await fetch(target, {
        headers: { "User-Agent": "DealRadar/1.0 (personal RSS reader)" },
        cf: { cacheTtl: 600, cacheEverything: true },
      });
      return new Response(await r.text(), {
        status: r.status,
        headers: { "content-type": "application/rss+xml; charset=utf-8" },
      });
    }

    return new Response("DealRadar bot is running.", { status: 200 });
  },
};

// ---------- Telegram ----------

async function tg(env, method, body) {
  const r = await fetch(`https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}/${method}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  return r.json();
}

async function reply(env, chatId, text) {
  for (const chunk of splitMessage(text)) {
    const res = await tg(env, "sendMessage", {
      chat_id: chatId,
      text: chunk,
      parse_mode: "HTML",
      disable_web_page_preview: true,
    });
    if (res && res.ok === false) {
      // HTML 解析失败等：降级为纯文本重发，保证一定有回复
      console.error("sendMessage failed", res.error_code, res.description);
      const plain = chunk
        .replace(/<[^>]*>/g, "")
        .replace(/&lt;/g, "<")
        .replace(/&gt;/g, ">")
        .replace(/&quot;/g, '"')
        .replace(/&amp;/g, "&");
      const retry = await tg(env, "sendMessage", {
        chat_id: chatId,
        text: plain.slice(0, 4096) || "（空）",
        disable_web_page_preview: true,
      });
      if (retry && retry.ok === false) console.error("plain retry failed", retry.description);
    }
  }
}

async function setup(env, webhookUrl) {
  const hook = await tg(env, "setWebhook", {
    url: webhookUrl,
    secret_token: env.WEBHOOK_SECRET,
    allowed_updates: ["message"],
    drop_pending_updates: true,
  });
  const cmds = await tg(env, "setMyCommands", {
    commands: [
      { command: "deal", description: "找价并评价：产品 [预算]" },
      { command: "watch", description: "一句话加入每日关注：产品 [预算]" },
      { command: "search", description: "全网搜索任意关键词" },
      { command: "list", description: "查看关注清单" },
      { command: "add", description: "新增关注：关键词1, 关键词2 [价格]" },
      { command: "price", description: "设置心理价位：编号 价格" },
      { command: "remove", description: "删除关注项：编号" },
      { command: "status", description: "运行状态和本月额度" },
      { command: "pause", description: "暂停每日推送" },
      { command: "resume", description: "恢复每日推送" },
      { command: "help", description: "使用说明" },
    ],
  });
  return { webhook: hook, commands: cmds, url: webhookUrl };
}

// ---------- 主处理 ----------

async function handleUpdate(update, env) {
  const msg = update.message;
  if (!msg || typeof msg.text !== "string") return;
  const chatId = String(msg.chat.id);
  const parsed = parseCommand(msg.text);

  // /id 对任何人开放，用于首次配置时拿到自己的 chat ID
  if (parsed?.cmd === "id") {
    return reply(env, chatId, `你的 chat ID：<code>${escapeHtml(chatId)}</code>`);
  }
  // 白名单：只响应你本人
  if (chatId !== String(env.TELEGRAM_CHAT_ID)) return;

  const sql = neon(env.DATABASE_URL);
  const fresh = await sql.query(
    "INSERT INTO processed_updates (update_id) VALUES ($1) ON CONFLICT DO NOTHING RETURNING update_id",
    [update.update_id],
  );
  if (fresh.length === 0) return; // Telegram 重发的同一条消息

  if (!parsed) {
    // 不带斜杠的普通文字，当作搜索
    return search(env, sql, chatId, msg.text.trim());
  }
  const { cmd, arg } = parsed;
  try {
    switch (cmd) {
      case "start":
      case "help":
        return await reply(env, chatId, HELP);
      case "search":
        if (!arg) return await reply(env, chatId, "用法：/search 关键词");
        return await search(env, sql, chatId, arg);
      case "deal":
        if (!arg) return await reply(env, chatId, "用法：/deal 产品 [预算]，例：/deal 24寸办公显示器 ≤100");
        return await deal(env, sql, chatId, arg);
      case "watch":
        return await watchProduct(env, sql, chatId, arg);
      case "web":
        return await setWebQuery(env, sql, chatId, arg);
      case "sites":
        return await showSites(env, sql, chatId);
      case "site":
        return await editSites(env, sql, chatId, arg);
      case "list":
        return await listWatches(env, sql, chatId);
      case "add":
        return await addWatch(env, sql, chatId, arg);
      case "remove":
        return await removeWatch(env, sql, chatId, arg);
      case "price":
        return await setPrice(env, sql, chatId, arg);
      case "heat":
        return await setHeat(env, sql, chatId, arg);
      case "pause":
      case "resume": {
        const paused = cmd === "pause" ? "true" : "false";
        await sql.query(
          "INSERT INTO settings (key, value) VALUES ('paused', $1) ON CONFLICT (key) DO UPDATE SET value = $1",
          [paused],
        );
        return await reply(env, chatId, cmd === "pause" ? "已暂停每日推送。/resume 恢复。" : "已恢复每日推送。");
      }
      case "status":
        return await status(env, sql, chatId);
      default:
        return await reply(env, chatId, "不认识这个命令。/help 查看用法。");
    }
  } catch (e) {
    console.error(e);
    return reply(env, chatId, `出错了：${escapeHtml(e.message || e)}`);
  }
}

// ---------- 搜索 ----------

async function search(env, sql, chatId, query) {
  const [{ used }] = await sql.query(
    "SELECT COALESCE(SUM(credits), 0)::int AS used FROM search_log WHERE created_at >= date_trunc('month', now())",
  );
  if (used >= TAVILY_MONTHLY_LIMIT) {
    return reply(env, chatId, "本月 Tavily 免费额度已用完，下个月 1 日自动恢复。");
  }
  await tg(env, "sendChatAction", { chat_id: chatId, action: "typing" });

  const r = await fetch("https://api.tavily.com/search", {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${env.TAVILY_API_KEY}` },
    body: JSON.stringify({ query, search_depth: "basic", max_results: 5, include_answer: true }),
  });
  if (!r.ok) {
    return reply(env, chatId, `搜索失败（Tavily ${r.status}），稍后再试。`);
  }
  const data = await r.json();
  const results = (data.results || []).map((x) => ({ title: x.title, url: x.url, content: x.content }));
  await sql.query("INSERT INTO search_log (query, credits) VALUES ($1, 1)", [query]);

  const summary = await geminiSummary(env, query, results);
  let text = formatSearch(query, results, summary, data.answer);
  const left = TAVILY_MONTHLY_LIMIT - used - 1;
  if (left <= TAVILY_WARN_AT) text += `\n\n<i>本月搜索额度剩余 ${left} 次。</i>`;
  return reply(env, chatId, text);
}

async function geminiSummary(env, query, results) {
  const key = (env.GEMINI_API_KEY || "").trim();
  if (!key || key.toLowerCase() === "none" || results.length === 0) return null;
  const prompt =
    "根据下面的搜索结果，用中文回答用户的问题，不超过 8 行。" +
    "重点写价格、优惠、活动时间和适用条件；用 [1] [2] 标注出处编号；" +
    "搜索结果里没有的信息不要编造，没有就直说。\n\n" +
    `问题：${query}\n\n搜索结果：\n` +
    results.map((r, i) => `[${i + 1}] ${r.title}\n${(r.content || "").slice(0, 800)}`).join("\n\n");
  try {
    const model = env.GEMINI_MODEL || "gemini-flash-lite-latest";
    const r = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-goog-api-key": key },
      body: JSON.stringify({
        contents: [{ parts: [{ text: prompt }] }],
        generationConfig: { temperature: 0.2 },
      }),
    });
    if (!r.ok) return null; // 额度用完或不可用：降级为只列链接
    const data = await r.json();
    return data.candidates?.[0]?.content?.parts?.map((p) => p.text).join("").trim() || null;
  } catch {
    return null;
  }
}

// ---------- 关注清单 ----------

async function listWatches(env, sql, chatId) {
  const rows = await sql.query(
    "SELECT id, name, keywords, max_price, min_temp, active, web_query FROM watchlist ORDER BY id",
  );
  if (!rows.length) return reply(env, chatId, "关注清单是空的。用 /add 添加。");
  const lines = rows.map((w) => {
    const price = w.max_price == null ? "价格不限" : `≤ ${Number(w.max_price)} €`;
    const kws = w.keywords.slice(0, 6).join(", ") + (w.keywords.length > 6 ? " …" : "");
    const web = w.web_query ? `全网搜索：${escapeHtml(w.web_query)}` : "全网搜索：关闭";
    return `<b>#${w.id} ${escapeHtml(w.name)}</b>${w.active ? "" : "（已停用）"}\n${price} · 热度 ≥ ${w.min_temp}°\n关键词：${escapeHtml(kws)}\n${web}`;
  });
  return reply(env, chatId, lines.join("\n\n"));
}

async function addWatch(env, sql, chatId, arg) {
  const { keywords, maxPrice } = parseAdd(arg);
  if (!keywords.length) {
    return reply(
      env,
      chatId,
      "用法：/add 关键词1, 关键词2 [价格]\n例：/add ecran 27 4k, moniteur 27 4k 300\n关键词请用法语或英文。",
    );
  }
  const [row] = await sql.query(
    "INSERT INTO watchlist (name, keywords, max_price, web_query) VALUES ($1, $2, $3, $4) RETURNING id",
    [keywords[0], keywords, maxPrice, keywords[0]],
  );
  const price = maxPrice == null ? "价格不限" : `≤ ${maxPrice} €`;
  return reply(env, chatId, `已添加 #${row.id}：${escapeHtml(keywords.join(", "))}（${price}）。下次推送生效，也会加入每日全网扫描。`);
}

async function removeWatch(env, sql, chatId, arg) {
  const id = parseInt(arg, 10);
  if (!id) return reply(env, chatId, "用法：/remove 编号（编号见 /list）");
  const rows = await sql.query("DELETE FROM watchlist WHERE id = $1 RETURNING name", [id]);
  return reply(env, chatId, rows.length ? `已删除 #${id} ${escapeHtml(rows[0].name)}。` : `没有找到 #${id}。`);
}

async function setPrice(env, sql, chatId, arg) {
  const [idRaw, priceRaw] = arg.split(/\s+/);
  const id = parseInt(idRaw, 10);
  const p = parsePrice(priceRaw);
  if (!id || p == null) return reply(env, chatId, "用法：/price 编号 价格，例：/price 1 300（none 表示不限）");
  const value = p === "none" ? null : p;
  const rows = await sql.query("UPDATE watchlist SET max_price = $1 WHERE id = $2 RETURNING name", [value, id]);
  if (!rows.length) return reply(env, chatId, `没有找到 #${id}。`);
  return reply(env, chatId, `#${id} ${escapeHtml(rows[0].name)} 的心理价位：${value == null ? "不限" : `${value} €`}。`);
}

async function setHeat(env, sql, chatId, arg) {
  const [idRaw, heatRaw] = arg.split(/\s+/);
  const id = parseInt(idRaw, 10);
  const heat = parseInt(heatRaw, 10);
  if (!id || Number.isNaN(heat)) return reply(env, chatId, "用法：/heat 编号 热度，例：/heat 2 200");
  const rows = await sql.query("UPDATE watchlist SET min_temp = $1 WHERE id = $2 RETURNING name", [heat, id]);
  if (!rows.length) return reply(env, chatId, `没有找到 #${id}。`);
  return reply(env, chatId, `#${id} ${escapeHtml(rows[0].name)} 的最低热度：${heat}°。`);
}

async function status(env, sql, chatId) {
  const [run] = await sql.query(
    "SELECT slot, status, finished_at, fetched, pushed, error FROM runs ORDER BY started_at DESC LIMIT 1",
  );
  const [{ used }] = await sql.query(
    "SELECT COALESCE(SUM(credits), 0)::int AS used FROM search_log WHERE created_at >= date_trunc('month', now())",
  );
  const [paused] = await sql.query("SELECT value FROM settings WHERE key = 'paused'");
  const [{ n }] = await sql.query("SELECT count(*)::int AS n FROM watchlist WHERE active");
  const [{ hist }] = await sql.query("SELECT count(*)::int AS hist FROM price_history");
  const fmt = (d) =>
    d ? new Date(d).toLocaleString("zh-CN", { timeZone: "Europe/Paris", hour12: false }) : "—";
  const lines = [
    "<b>DealRadar 状态</b>",
    `每日推送：${paused?.value === "true" ? "已暂停" : "运行中"}`,
    run
      ? `上次运行：${escapeHtml(run.slot)} · ${run.status === "ok" ? "成功" : escapeHtml(run.status)} · ${fmt(run.finished_at)}\n抓取 ${run.fetched} 条，推送 ${run.pushed} 条${run.error ? `\n错误：${escapeHtml(run.error)}` : ""}`
      : "上次运行：还没有记录",
    `关注项：${n} 个 · 价格记录：${hist} 条`,
    `本月搜索：${used} / ${TAVILY_MONTHLY_LIMIT}`,
  ];
  return reply(env, chatId, lines.join("\n"));
}

// ---------- 找价、加关注、站点管理（Dealabs 之外的网站）----------

async function getSites(sql) {
  const [row] = await sql.query("SELECT value FROM settings WHERE key = 'sites'");
  const sites = (row?.value || "").split(",").map((s) => s.trim()).filter(Boolean);
  return sites.length ? sites : DEFAULT_SITES;
}

// 失败返回 null（不记额度）；domains 为 null 时搜全网
async function tavilyShop(env, sql, query, domains) {
  const body = { query, search_depth: "basic", max_results: 8 };
  if (domains) body.include_domains = domains.slice(0, 300);
  const r = await fetch("https://api.tavily.com/search", {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${env.TAVILY_API_KEY}` },
    body: JSON.stringify(body),
  });
  if (!r.ok) return null;
  const data = await r.json();
  await sql.query("INSERT INTO search_log (query, credits) VALUES ($1, 1)", [query]);
  return (data.results || []).map((x) => ({ title: x.title, url: x.url, content: x.content }));
}

// Gemini 只是可选环节：没配置、额度用完或输出不合格都返回 null
async function geminiCall(env, prompt, asJson) {
  const key = (env.GEMINI_API_KEY || "").trim();
  if (!key || key.toLowerCase() === "none") return null;
  try {
    const model = env.GEMINI_MODEL || "gemini-flash-lite-latest";
    const r = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-goog-api-key": key },
      body: JSON.stringify({
        contents: [{ parts: [{ text: prompt }] }],
        generationConfig: { temperature: 0.2, ...(asJson ? { responseMimeType: "application/json" } : {}) },
      }),
    });
    if (!r.ok) return null;
    const data = await r.json();
    const text = data.candidates?.[0]?.content?.parts?.map((p) => p.text).join("").trim();
    if (!text) return null;
    return asJson ? JSON.parse(text) : text;
  } catch {
    return null;
  }
}

// 把用户说的商品（可以是中文）转成法国购物站常用的法语关键词
async function geminiProduct(env, text) {
  const data = await geminiCall(
    env,
    "用户想在法国购买或监控这个商品：「" + text + "」。只输出 JSON：" +
      '{"name":"中文简称，8 个字以内","keywords":["最多 5 个法语购物关键词短语，用来匹配 Dealabs 标题，如 ecran pc 24 pouces"],' +
      '"web_query":"一句法语搜索词，含关键规格，不含价格"}。不要编造型号；用户没提的品牌不要加。',
    true,
  );
  if (!data || typeof data !== "object") return null;
  const keywords = [...new Set((Array.isArray(data.keywords) ? data.keywords : []).map((k) => normalize(k)).filter((k) => k.length >= 2))].slice(0, 5);
  const webQuery = String(data.web_query || "").trim().slice(0, 120);
  const name = String(data.name || "").trim().slice(0, 30) || text.slice(0, 30);
  if (!keywords.length || !webQuery) return null;
  return { name, keywords, webQuery };
}

async function geminiAdvice(env, query, budget, rows) {
  const items = rows.slice(0, 6).map((r) => ({ title: r.title, site: r.site, price_eur: r.price, tags: r.tags }));
  return geminiCall(
    env,
    "你是谨慎的购物助手。下面是在法国站点搜到的商品线索（JSON，价格来自搜索摘要，可能是旧价或起售价）。" +
      "用中文写 2–3 句建议：哪条最值得点开、为什么、要注意什么。只依据给出的信息，不要编造参数或价格；信息不足就直说。\n\n" +
      JSON.stringify({ query, budget_eur: budget, results: items }),
    false,
  ).then((t) => (t ? t.slice(0, 400) : null));
}

async function deal(env, sql, chatId, arg) {
  const { text, budget } = splitBudget(arg);
  if (!text) return reply(env, chatId, "用法：/deal 产品 [预算]，例：/deal 24寸办公显示器 ≤100");
  return dealSearch(env, sql, chatId, text, budget);
}

async function dealSearch(env, sql, chatId, text, budget) {
  const [{ used }] = await sql.query(
    "SELECT COALESCE(SUM(credits), 0)::int AS used FROM search_log WHERE created_at >= date_trunc('month', now())",
  );
  if (used >= TAVILY_MONTHLY_LIMIT) {
    return reply(env, chatId, "本月 Tavily 免费额度已用完，下个月 1 日自动恢复。");
  }
  await tg(env, "sendChatAction", { chat_id: chatId, action: "typing" });

  let query = text;
  let note = "";
  if (hasCjk(text)) {
    const spec = await geminiProduct(env, text);
    if (spec) query = spec.webQuery;
    else note = "\n\n<i>没有可用的 Gemini，中文搜索词在法国站点上效果可能很差，建议改用法语或英文。</i>";
  }

  let results = await tavilyShop(env, sql, query, await getSites(sql));
  if (results === null) return reply(env, chatId, "搜索失败（Tavily），稍后再试。");
  let spent = 1;
  let widened = false;
  if (results.length < 2 && used + 1 < TAVILY_MONTHLY_LIMIT) {
    const more = await tavilyShop(env, sql, `${query} prix promo`, null);
    if (more) {
      results = more;
      widened = true;
      spent = 2;
    }
  }
  if (!results.length) return reply(env, chatId, "没有找到结果，换个关键词试试。");

  const { rows, summary } = evaluateResults(results, budget);
  const head = `🛒 ${query}${budget != null ? `（预算 ≤ ${budget} €）` : ""}`;
  await verifyTop(rows);
  let out = formatLeads(head, rows, summary, 6, budget);
  if (widened) out += "\n\n<i>指定站点里结果太少，已放宽到全网。</i>";
  const advice = await geminiAdvice(env, query, budget, rows);
  if (advice) out += `\n\n点评：${escapeHtml(advice)}`;
  out += note;
  const left = TAVILY_MONTHLY_LIMIT - used - spent;
  if (left <= TAVILY_WARN_AT) out += `\n\n<i>本月搜索额度剩余 ${left} 次。</i>`;
  return reply(env, chatId, out);
}

async function watchProduct(env, sql, chatId, arg) {
  const { text, budget } = splitBudget(arg);
  if (!text) return reply(env, chatId, "用法：/watch 产品 [预算]，例：/watch 机械键盘 80€（预算要带 € 或 ≤）");
  let spec = await geminiProduct(env, text);
  if (!spec) {
    if (hasCjk(text)) {
      return reply(
        env,
        chatId,
        "现在没法把中文名自动转成法语关键词（Gemini 未配置或不可用）。\n请改用：/add 法语关键词1, 关键词2 [价格]\n例：/add clavier mecanique 80",
      );
    }
    const keywords = splitKeywords(text);
    if (!keywords.length) return reply(env, chatId, "用法：/watch 产品 [预算]");
    spec = { name: keywords[0].slice(0, 30), keywords, webQuery: keywords[0] };
  }
  const [row] = await sql.query(
    "INSERT INTO watchlist (name, keywords, max_price, web_query) VALUES ($1, $2, $3, $4) RETURNING id",
    [spec.name, spec.keywords, budget, spec.webQuery],
  );
  const price = budget == null ? "价格不限" : `≤ ${budget} €`;
  await reply(
    env,
    chatId,
    `已加入关注 <b>#${row.id} ${escapeHtml(spec.name)}</b>（${price}）\nDealabs 关键词：${escapeHtml(spec.keywords.join(", "))}\n` +
      `全网搜索词：${escapeHtml(spec.webQuery)}\n之后每次推送会同时看 Dealabs 和其他网站。先帮你查一次：`,
  );
  return dealSearch(env, sql, chatId, spec.webQuery, budget);
}

async function setWebQuery(env, sql, chatId, arg) {
  const m = arg.match(/^(\d+)\s+([\s\S]+)$/);
  if (!m) return reply(env, chatId, "用法：/web 编号 法语搜索词（none 关闭），例：/web 1 ecran pc 24 pouces promo");
  const off = ["none", "无", "关闭"].includes(m[2].trim().toLowerCase());
  const value = off ? "" : m[2].trim().slice(0, 120);
  const rows = await sql.query("UPDATE watchlist SET web_query = $1 WHERE id = $2 RETURNING name", [value, Number(m[1])]);
  if (!rows.length) return reply(env, chatId, `没有找到 #${m[1]}。`);
  return reply(env, chatId, `#${m[1]} ${escapeHtml(rows[0].name)} 的全网搜索词：${off ? "已关闭" : escapeHtml(value)}。`);
}

async function showSites(env, sql, chatId) {
  const sites = await getSites(sql);
  const custom = sites.filter((s) => !DEFAULT_SITES.includes(s));
  const lines = [`<b>搜索站点（${sites.length} 个）</b>`, escapeHtml(sites.join(", "))];
  if (custom.length) lines.push(`你自己加的：${escapeHtml(custom.join(", "))}`);
  lines.push("增删：/site +域名  /site -域名  恢复默认：/site reset");
  return reply(env, chatId, lines.join("\n\n"));
}

async function editSites(env, sql, chatId, arg) {
  if (arg.trim().toLowerCase() === "reset") {
    await sql.query("DELETE FROM settings WHERE key = 'sites'");
    return reply(env, chatId, "已恢复默认站点。");
  }
  const m = arg.trim().match(/^([+-])\s*(\S+)$/);
  const domain = m && normalizeDomain(m[2]);
  if (!m || !domain) return reply(env, chatId, "用法：/site +域名 或 /site -域名 或 /site reset，例：/site +hardware.fr");
  let sites = await getSites(sql);
  if (m[1] === "+") {
    if (sites.includes(domain)) return reply(env, chatId, `${escapeHtml(domain)} 已经在清单里。`);
    sites = [...sites, domain];
  } else {
    if (!sites.includes(domain)) return reply(env, chatId, `${escapeHtml(domain)} 不在清单里。`);
    sites = sites.filter((s) => s !== domain);
    if (!sites.length) return reply(env, chatId, "至少要保留一个站点。");
  }
  await sql.query(
    "INSERT INTO settings (key, value) VALUES ('sites', $1) ON CONFLICT (key) DO UPDATE SET value = $1",
    [sites.join(",")],
  );
  return reply(env, chatId, `${m[1] === "+" ? "已添加" : "已移除"} ${escapeHtml(domain)}，现在共 ${sites.length} 个站点。`);
}
