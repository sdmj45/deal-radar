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
  classifyHost,
  hostOf,
  siteOf,
  normalize,
  normalizeDomain,
  parseAdd,
  parseCommand,
  parsePrice,
  splitBudget,
  splitKeywords,
  splitMessage,
} from "./helpers.js";
import { applyTranslations, cleanCandidates, fallbackVerdict, formatBest, isRankingIntent, linkDead, needsTranslation, offersFor, rankProducts, safeHref } from "./best.js";

const TAVILY_MONTHLY_LIMIT = 1000;
const TAVILY_WARN_AT = 50;
const BRAVE_MONTHLY_LIMIT = 1900; // Brave 免费档约 2000 次/月，留余量
const GOOGLE_DAILY_LIMIT = 95; // Google CSE 免费 100 次/天
const CACHE_HOURS = 12; // 同一查询的缓存时间
const BEST_CACHE_DAYS = 7; // /best 排行结果的缓存时间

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

async function reply(env, chatId, text, markup = null) {
  const chunks = splitMessage(text);
  for (const [i, chunk] of chunks.entries()) {
    const res = await tg(env, "sendMessage", {
      chat_id: chatId,
      text: chunk,
      parse_mode: "HTML",
      disable_web_page_preview: true,
      ...(markup && i === chunks.length - 1 ? { reply_markup: markup } : {}),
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
    allowed_updates: ["message", "callback_query"],
    drop_pending_updates: true,
  });
  const cmds = await tg(env, "setMyCommands", {
    commands: [
      { command: "deal", description: "找价并评价：产品 [预算]" },
      { command: "best", description: "品类性价比排行：品类 [预算]" },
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
  if (update.callback_query) return handleCallback(update.callback_query, env);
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
    // 不带斜杠的普通文字，当作“找价”（和 /deal 一样，可带预算，如 “24寸显示器 ≤100”）
    try {
      const { text, budget } = splitBudget(msg.text.trim());
      if (isRankingIntent(text)) return await bestSearch(env, sql, chatId, text, budget);
      return await dealSearch(env, sql, chatId, text || msg.text.trim(), budget);
    } catch (e) {
      console.error(e);
      return reply(env, chatId, `出错了：${escapeHtml(e.message || e)}`);
    }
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
      case "best":
        if (!arg) return await reply(env, chatId, "用法：/best 品类 [预算]，例：/best 24寸显示器 ≤150");
        return await bestSearch(env, sql, chatId, splitBudget(arg).text, splitBudget(arg).budget);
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

// 内联按钮：/deal 结果下方的“加入每日关注”
async function handleCallback(cb, env) {
  const chatId = String(cb.message?.chat?.id ?? "");
  const answer = (text) => tg(env, "answerCallbackQuery", { callback_query_id: cb.id, text });
  if (chatId !== String(env.TELEGRAM_CHAT_ID)) return answer("无权操作");
  const m = /^w:(\d+)$/.exec(cb.data || "");
  if (!m) return answer("未知操作");
  const sql = neon(env.DATABASE_URL);
  try {
    const [q] = await sql.query("SELECT query_key, budget::float AS budget FROM query_prices WHERE id = $1", [m[1]]);
    if (!q) return answer("记录已过期，请重新搜索");
    const keywords = splitKeywords(q.query_key);
    if (!keywords.length) return answer("无法生成关键词");
    const [dup] = await sql.query("SELECT id FROM watchlist WHERE web_query = $1 AND active LIMIT 1", [q.query_key]);
    if (dup) return answer(`已在关注清单 #${dup.id}`);
    const [row] = await sql.query(
      "INSERT INTO watchlist (name, keywords, max_price, web_query) VALUES ($1, $2, $3, $4) RETURNING id",
      [keywords[0].slice(0, 30), keywords, q.budget, q.query_key],
    );
    await answer(`已加入关注 #${row.id}`);
    return reply(env, chatId, `已加入关注 <b>#${row.id} ${escapeHtml(keywords[0])}</b>${q.budget != null ? `（≤ ${q.budget} €）` : ""}。/list 查看。`);
  } catch (e) {
    console.error(e);
    return answer("出错了，稍后再试");
  }
}

// ---------- 搜索 ----------

async function search(env, sql, chatId, query) {
  const { tavily: used } = await sourceUsage(sql);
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
  const usage = await sourceUsage(sql);
  const [paused] = await sql.query("SELECT value FROM settings WHERE key = 'paused'");
  const [{ n }] = await sql.query("SELECT count(*)::int AS n FROM watchlist WHERE active");
  const [{ hist }] = await sql.query("SELECT count(*)::int AS hist FROM price_history");
  const fmt = (d) =>
    d ? new Date(d).toLocaleString("zh-CN", { timeZone: "Europe/Paris", hour12: false }) : "—";
  let fails = "";
  try {
    const f = await sql.query(
      "SELECT replace(source, '_fail', '') AS s, count(*)::int AS n FROM search_log WHERE source LIKE '%\\_fail' AND created_at > now() - interval '7 days' GROUP BY 1 ORDER BY 1",
    );
    if (f.length) fails = `近 7 天搜索失败：${f.map((x) => `${x.s} ${x.n} 次`).join("，")}`;
  } catch (e) { /* 可选 */ }
  const lines = [
    "<b>DealRadar 状态</b>",
    `每日推送：${paused?.value === "true" ? "已暂停" : "运行中"}`,
    run
      ? `上次运行：${escapeHtml(run.slot)} · ${run.status === "ok" ? "成功" : escapeHtml(run.status)} · ${fmt(run.finished_at)}\n抓取 ${run.fetched} 条，推送 ${run.pushed} 条${run.error ? `\n错误：${escapeHtml(run.error)}` : ""}`
      : "上次运行：还没有记录",
    `关注项：${n} 个 · 价格记录：${hist} 条`,
    `本月搜索：Tavily ${usage.tavily} / ${TAVILY_MONTHLY_LIMIT} · Brave ${usage.brave} / ${BRAVE_MONTHLY_LIMIT} · Google 今日 ${usage.google} / ${GOOGLE_DAILY_LIMIT}`,
    ...(fails ? [fails] : []),
  ];
  return reply(env, chatId, lines.join("\n"));
}

// ---------- 找价、加关注、站点管理（Dealabs 之外的网站）----------

async function getSites(sql) {
  const [row] = await sql.query("SELECT value FROM settings WHERE key = 'sites'");
  const sites = (row?.value || "").split(",").map((s) => s.trim()).filter(Boolean);
  return sites.length ? sites : DEFAULT_SITES;
}

// 各搜索源：失败返回 null（不记额度）；domains 只对 Tavily 生效，null 时搜全网
async function tavilySearch(env, query, domains) {
  if (!env.TAVILY_API_KEY) return null;
  const body = { query, search_depth: "basic", max_results: 8 };
  if (domains) body.include_domains = domains.slice(0, 300);
  const r = await fetch("https://api.tavily.com/search", {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${env.TAVILY_API_KEY}` },
    body: JSON.stringify(body),
  });
  if (!r.ok) return null;
  const data = await r.json();
  return (data.results || []).map((x) => ({ title: x.title, url: x.url, content: x.content }));
}

async function braveSearch(env, query) {
  if (!env.BRAVE_API_KEY) return null;
  const u = new URL("https://api.search.brave.com/res/v1/web/search");
  u.search = new URLSearchParams({ q: query, country: "fr", search_lang: "fr", count: "10" }).toString();
  const r = await fetch(u, { headers: { "X-Subscription-Token": env.BRAVE_API_KEY, accept: "application/json" } });
  if (!r.ok) return null;
  const data = await r.json();
  return ((data.web || {}).results || []).map((x) => ({ title: x.title, url: x.url, content: x.description }));
}

async function googleSearch(env, query) {
  if (!env.GOOGLE_CSE_KEY || !env.GOOGLE_CSE_CX) return null;
  const u = new URL("https://www.googleapis.com/customsearch/v1");
  u.search = new URLSearchParams({
    key: env.GOOGLE_CSE_KEY, cx: env.GOOGLE_CSE_CX, q: query, num: "10", gl: "fr", lr: "lang_fr",
  }).toString();
  const r = await fetch(u);
  if (!r.ok) return null;
  const data = await r.json();
  return (data.items || []).map((x) => ({ title: x.title, url: x.link, content: x.snippet }));
}

// 各来源本月/今日用量（按来源分别记账）
async function sourceUsage(sql) {
  const rows = await sql.query(
    `SELECT source, SUM(credits)::int AS m,
            COALESCE(SUM(credits) FILTER (WHERE created_at >= date_trunc('day', now())), 0)::int AS d
     FROM search_log WHERE created_at >= date_trunc('month', now()) GROUP BY source`,
  );
  const get = (k) => rows.find((r) => r.source === k) || { m: 0, d: 0 };
  return { tavily: get("tavily").m, brave: get("brave").m, google: get("google").d };
}

function exhaustedSources(env, usage) {
  const out = new Set();
  if (usage.tavily >= TAVILY_MONTHLY_LIMIT) out.add("tavily");
  if (usage.brave >= BRAVE_MONTHLY_LIMIT) out.add("brave");
  if (usage.google >= GOOGLE_DAILY_LIMIT) out.add("google");
  return out;
}

function configuredSources(env) {
  const out = [];
  if (env.TAVILY_API_KEY) out.push("tavily");
  if (env.BRAVE_API_KEY) out.push("brave");
  if (env.GOOGLE_CSE_KEY && env.GOOGLE_CSE_CX) out.push("google");
  return out;
}

// 所有可用来源各搜一次，按链接去重合并；12 小时内相同查询直接用缓存，不耗额度。
// 全部失败返回 null。返回 { results, used, cached }。
async function multiSearch(env, sql, query, domains, skip = new Set(), maxSources = Infinity) {
  const key = `${query.trim().toLowerCase()}|${domains ? domains.length : "all"}`;
  const [hit] = await sql.query(
    "SELECT results FROM search_cache WHERE cache_key = $1 AND created_at > now() - make_interval(hours => $2)",
    [key, CACHE_HOURS],
  );
  if (hit) return { results: hit.results, used: [], cached: true };

  const fns = { tavily: () => tavilySearch(env, query, domains), brave: () => braveSearch(env, query), google: () => googleSearch(env, query) };
  const merged = [];
  const seen = new Set();
  const used = [];
  for (const name of configuredSources(env)) {
    if (skip.has(name)) continue;
    if (used.length >= maxSources) break;
    let res = null;
    try {
      res = await fns[name]();
    } catch (e) {
      console.error("search source", name, e);
    }
    if (res === null) {
      // 失败记一笔（不耗额度），/status 里按来源汇总
      await sql.query("INSERT INTO search_log (query, credits, source) VALUES ($1, 0, $2)", [query, `${name}_fail`]).catch(() => {});
      continue;
    }
    used.push(name);
    await sql.query("INSERT INTO search_log (query, credits, source) VALUES ($1, 1, $2)", [query, name]);
    for (const x of res) {
      const k = (x.url || "").split("#")[0].replace(/\/+$/, "");
      if (k && !seen.has(k)) {
        seen.add(k);
        merged.push(x);
      }
    }
  }
  if (!used.length) return null;
  if (merged.length) {
    await sql.query(
      `INSERT INTO search_cache (cache_key, results) VALUES ($1, $2::jsonb)
       ON CONFLICT (cache_key) DO UPDATE SET results = $2::jsonb, created_at = now()`,
      [key, JSON.stringify(merged)],
    );
  }
  return { results: merged, used, cached: false };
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

// 记录本次最低商品价，并和此前记录对比（可选环节，失败不影响搜索）
async function priceMemo(sql, query, rows, cached, budget = null) {
  try {
    const key = query.trim().toLowerCase();
    const cand = rows.filter((r) => r.price != null && ["shop", "eu"].includes(r.kind));
    if (!cand.length) return { text: "", id: null };
    const best = cand.reduce((a, b) => (b.price < a.price ? b : a));
    const [prev] = await sql.query(
      "SELECT best_price::float AS p, observed_on FROM query_prices WHERE query_key = $1 ORDER BY best_price ASC, observed_on DESC LIMIT 1",
      [key],
    );
    const [ins] = await sql.query(
      "INSERT INTO query_prices (query_key, best_price, site, budget) VALUES ($1, $2, $3, $4) RETURNING id",
      [key, best.price, best.site, budget],
    );
    if (!prev) return { text: "", id: ins.id };
    const day = new Date(prev.observed_on).toISOString().slice(0, 10);
    const text = best.price < prev.p
      ? `\n\n📉 比此前记录的最低价 ${prev.p.toFixed(2)} €（${day}）还低。`
      : `\n\n此前记录的最低价：${prev.p.toFixed(2)} €（${day}），现在最低 ${best.price.toFixed(2)} €。`;
    return { text, id: ins.id };
  } catch (e) {
    return { text: "", id: null };
  }
}

async function dealSearch(env, sql, chatId, text, budget) {
  const usage = await sourceUsage(sql);
  const skip = exhaustedSources(env, usage);
  const configured = configuredSources(env);
  if (configured.length && configured.every((n) => skip.has(n))) {
    return reply(env, chatId, "搜索额度都用完了（Tavily 月度、Brave 月度、Google 当日），额度恢复后自动可用。");
  }
  await tg(env, "sendChatAction", { chat_id: chatId, action: "typing" });

  let query = text;
  let note = "";
  if (hasCjk(text)) {
    const spec = await geminiProduct(env, text);
    if (spec) query = spec.webQuery;
    else note = "\n\n<i>没有可用的 Gemini，中文搜索词在法国站点上效果可能很差，建议改用法语或英文。</i>";
  }

  let found = await multiSearch(env, sql, query, await getSites(sql), skip);
  if (found === null) return reply(env, chatId, "搜索失败（所有搜索源都不可用），稍后再试。");
  let results = found.results;
  let widened = false;
  const used = [...found.used];
  if (results.length < 2 && !found.cached) {
    const more = await multiSearch(env, sql, `${query} prix promo`, null, skip);
    if (more?.results.length) {
      results = more.results;
      widened = true;
      used.push(...more.used);
    }
  }
  if (!results.length) return reply(env, chatId, "没有找到结果，换个关键词试试。");

  const { rows, summary } = evaluateResults(results, budget);
  const head = `🛒 ${query}${budget != null ? `（预算 ≤ ${budget} €）` : ""}`;
  await verifyTop(rows);
  let out = formatLeads(head, rows, summary, 6, budget);
  if (widened) out += "\n\n<i>指定站点里结果太少，已放宽到全网。</i>";
  const memo = await priceMemo(sql, query, rows, found.cached, budget);
  out += memo.text;
  const advice = await geminiAdvice(env, query, budget, rows);
  if (advice) out += `\n\n点评：${escapeHtml(advice)}`;
  out += note;
  out += found.cached
    ? `\n\n<i>${CACHE_HOURS} 小时内的相同搜索，使用缓存结果，未消耗额度。</i>`
    : `\n\n<i>搜索来源：${[...new Set(used)].join("、")}</i>`;
  const left = TAVILY_MONTHLY_LIMIT - usage.tavily - used.filter((n) => n === "tavily").length;
  if (configured.includes("tavily") && left <= TAVILY_WARN_AT) out += `\n<i>本月 Tavily 额度剩余 ${left} 次。</i>`;
  const markup = memo.id ? { inline_keyboard: [[{ text: "⭐ 加入每日关注", callback_data: `w:${memo.id}` }]] } : null;
  return reply(env, chatId, out, markup);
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

// ---------- /best：品类性价比排行 ----------

const PAGE_CHARS = 9000;

async function readPage(url) {
  try {
    const r = await fetch("https://r.jina.ai/" + url, { headers: { Accept: "text/plain" }, signal: AbortSignal.timeout(15000) });
    if (!r.ok) return "";
    return (await r.text()).slice(0, PAGE_CHARS);
  } catch {
    return "";
  }
}

async function geminiCandidates(env, category, pages) {
  const blocks = pages.map((p, i) => `【资料${i + 1}｜${p.site}】\n${p.text}`).join("\n\n");
  return geminiCall(
    env,
    "下面是几篇评测/榜单资料。用户想买的品类：「" + category + "」。只依据这些资料，挑出被推荐的具体型号（最多 6 个，被多篇资料提到的优先），只输出 JSON：" +
      '{"models":[{"name":"品牌+完整型号，必须是资料中出现的写法","rating_10":资料里明确给出的评分换算成 0-10 的数字，没有则 null,' +
      '"specs":"关键参数，简体中文，30 字内，只写资料里出现的","pros":["最多 3 条优点，必须翻译成简体中文，不要保留法语原文"],"cons":["最多 3 条缺点，必须翻译成简体中文"],' +
      '"sources":["出处站名，如 Rtings，必须是上面资料的站名"],"mentions":被几篇资料提到}]}。' +
      "严禁编造型号、参数、评分；资料没有的写 null 或空数组；没有出处的型号不要列。\n\n" + blocks,
    true,
  );
}

async function geminiVerdict(env, category, budget, ranked) {
  const items = ranked.filter((x) => x.value != null).slice(0, 4).map((x) => ({
    name: x.name, total_eur: x.offer.total, rating_10: x.rating, specs: x.specs, pros: x.pros, cons: x.cons, over_budget: x.over,
  }));
  if (!items.length) return null;
  return geminiCall(
    env,
    "你是谨慎的购物顾问。下面是按性价比从高到低排好的型号（JSON，价格含运费，评分来自评测）。用中文写 2–3 句最终推荐：选哪一款、为什么，并说明预算更低或更高时可以改选哪一款。" +
      "直接给结论，不要自我介绍，不要使用 Markdown 符号（如 **）。只依据给出的信息，不要编造参数。\n\n" + JSON.stringify({ category, budget_eur: budget, ranked: items }),
    false,
  ).then((t) => (t ? t.slice(0, 500) : null));
}

async function bestSearch(env, sql, chatId, text, budget) {
  if (!text) return reply(env, chatId, "用法：/best 品类 [预算]，例：/best 24寸显示器 ≤150");
  const usage = await sourceUsage(sql);
  const skip = exhaustedSources(env, usage);
  const configured = configuredSources(env);
  if (!configured.length || configured.every((n) => skip.has(n))) {
    return reply(env, chatId, "搜索额度都用完了（Tavily 月度、Brave 月度、Google 当日），额度恢复后自动可用。");
  }

  const cacheKey = `best2|${normalize(text)}|${budget ?? ""}`;
  const [hit] = await sql.query(
    "SELECT results FROM search_cache WHERE cache_key = $1 AND created_at > now() - make_interval(days => $2)",
    [cacheKey, BEST_CACHE_DAYS],
  );
  if (hit?.results?.html) {
    return reply(env, chatId, hit.results.html + `\n<i>${BEST_CACHE_DAYS} 天内的相同排行，使用缓存，未消耗额度。</i>`);
  }

  await reply(env, chatId, `🔎 正在分析「${escapeHtml(text)}」：找榜单、读评测、比价，大约需要 1 分钟……`);
  const spec = await geminiProduct(env, text);
  if (!spec) return reply(env, chatId, "排行需要 Gemini 来读评测，但它现在不可用（未配置或额度用完）。可以先用 /deal 找价。");

  // 1) 找榜单和评测页，读正文
  const year = new Date().getFullYear();
  const found = await multiSearch(env, sql, `meilleur ${spec.webQuery} test comparatif ${year}`, null, skip, 2);
  if (!found?.results.length) return reply(env, chatId, "没有找到评测榜单，换个说法试试。");
  const pageLinks = found.results.filter((r) => r.url && classifyHost(hostOf(r.url)) !== "shop").slice(0, 3);
  const picked = (pageLinks.length ? pageLinks : found.results.slice(0, 3)).slice(0, 3);
  const pages = await Promise.all(
    picked.map(async (r) => {
      const body = await readPage(r.url);
      return { site: siteOf(hostOf(r.url)), url: r.url, text: body || String(r.content || "").slice(0, 2000) };
    }),
  );
  for (const r of found.results.slice(0, 8)) {
    if (!pages.some((p) => p.url === r.url) && r.content) pages.push({ site: siteOf(hostOf(r.url)), url: r.url, text: String(r.content).slice(0, 800) });
  }
  const pageSites = [...new Set(pages.map((p) => p.site))];
  const links = pages.filter((p) => safeHref(p.url)).slice(0, 3).map((p) => `• <a href="${escapeHtml(p.url)}">${escapeHtml(p.site)}</a>`).join("\n");

  // 2) 抽取候选型号、评分、优缺点（只依据资料）
  const cands = cleanCandidates(await geminiCandidates(env, spec.name, pages));
  if (!cands.length) {
    return reply(env, chatId, `没能从评测资料里可靠地抽出型号（资料不足或 Gemini 不可用）。可以直接读这几篇：\n${links}`);
  }

  // 3) 逐个型号比价（每个只用一个搜索源，控制子请求数）
  const sites = await getSites(sql);
  const items = await Promise.all(
    cands.map(async (c) => {
      let offer = null;
      try {
        const res = await multiSearch(env, sql, `${c.name} prix`, sites, skip, 1);
        if (res?.results.length) {
          const offers = offersFor(evaluateResults(res.results, null).rows, c.name, budget);
          for (const o of offers.slice(0, 2)) {
            if (!(await linkDead(o.url))) { offer = o; break; } // 跳过明确失效（404/410）的链接
          }
        }
      } catch (e) {
        console.error("best price", c.name, e);
      }
      return { ...c, offer };
    }),
  );

  // 4) 打分、点评、输出（优缺点若仍是外文，统一再翻译一次）
  const foreign = [...new Set(items.flatMap((x) => [...x.pros, ...x.cons]).filter(needsTranslation))];
  if (foreign.length) {
    const tr = await geminiCall(env, "把下面 JSON 数组里的每条短语翻译成简体中文，保持顺序和条数，只输出 JSON 字符串数组：" + JSON.stringify(foreign), true);
    if (Array.isArray(tr) && tr.length === foreign.length) applyTranslations(items, new Map(foreign.map((f, i) => [f, String(tr[i])])));
  }
  const ranked = rankProducts(items, budget);
  const verdict = (await geminiVerdict(env, spec.name, budget, ranked)) || fallbackVerdict(ranked);
  const html = formatBest(`${spec.name} 性价比排行`, ranked, verdict, pageSites, budget);
  await sql.query(
    `INSERT INTO search_cache (cache_key, results) VALUES ($1, $2::jsonb)
     ON CONFLICT (cache_key) DO UPDATE SET results = $2::jsonb, created_at = now()`,
    [cacheKey, JSON.stringify({ html })],
  ).catch(() => {});
  return reply(env, chatId, html);
}
