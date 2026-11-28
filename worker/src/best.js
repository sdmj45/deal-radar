// /best：按品类给出性价比排行。这里只放纯函数（打分、格式化、校验），便于测试；
// 搜索、抓页、调用 Gemini 的流程在 index.js。
import { escapeHtml, normalize, shipOf } from "./helpers.js";

// 不带斜杠的文字里出现这些词，按“品类排行”处理而不是普通找价
export const isRankingIntent = (text) => /性价比|排行|哪款|哪个好|哪一款|值得买|推荐一款|最好的/.test(String(text ?? ""));

// 型号里最有区分度的词（含数字的词，如 "27gp850"），用来过滤配件和不相关的搜索结果
export function modelToken(name) {
  const words = normalize(name).split(" ").filter(Boolean);
  const withDigit = words.filter((w) => /\d/.test(w) && w.length >= 3);
  return (withDigit.sort((a, b) => b.length - a.length)[0]) || words[words.length - 1] || "";
}

// 校验 Gemini 抽取的候选型号：只保留有名称且至少有一个来源的，评分限制在 0–10
export function cleanCandidates(data, max = 5) {
  const list = Array.isArray(data?.models) ? data.models : [];
  const out = [];
  const seen = new Set();
  for (const m of list) {
    const name = String(m?.name || "").trim().slice(0, 60);
    const key = normalize(name);
    if (!name || key.length < 3 || seen.has(key)) continue;
    const sources = (Array.isArray(m.sources) ? m.sources : []).map((s) => String(s).trim().slice(0, 30)).filter(Boolean).slice(0, 4);
    if (!sources.length) continue; // 没有出处的不要
    let rating = Number(m.rating_10);
    rating = Number.isFinite(rating) && rating > 0 && rating <= 10 ? rating : null;
    const strs = (v) => (Array.isArray(v) ? v : []).map((s) => String(s).trim().slice(0, 80)).filter(Boolean).slice(0, 3);
    seen.add(key);
    out.push({ name, rating, specs: String(m.specs || "").slice(0, 120), pros: strs(m.pros), cons: strs(m.cons), sources, mentions: Number(m.mentions) || sources.length });
  }
  out.sort((a, b) => b.mentions - a.mentions);
  return out.slice(0, max);
}

// 从比价结果行里取该型号的含运费最低总价；标题/链接里必须出现型号特征词
const RE_ACCESSORY = /\b(support|bras|pied|housse|coque|film|protection|cable|adaptateur|telecommande|socle|remplacement|dalle|pieces?|zubehor|halterung)\b/;

export function offersFor(rows, model, budget = null) {
  const token = modelToken(model);
  const offers = [];
  for (const r of rows) {
    if (r.price == null || !["shop", "eu"].includes(r.kind)) continue;
    if (token && !normalize(`${r.title} ${r.url}`).replace(/ /g, "").includes(token.replace(/ /g, ""))) continue;
    if (RE_ACCESSORY.test(normalize(r.title))) continue;
    const [ship] = shipOf(r);
    if (ship == null) continue;
    const total = Math.round((r.price + ship) * 100) / 100;
    offers.push({ total, price: r.price, ship, site: r.site, url: r.url, kind: r.kind, over: budget != null && total > budget });
  }
  return offers.sort((a, b) => a.total - b.total);
}

export const cheapestTotal = (rows, model, budget = null) => offersFor(rows, model, budget)[0] || null;

// 链接是否明确失效（404/410）；403、超时等不算失效（商家常拦截机器人）
export async function linkDead(url, fetchFn = fetch) {
  try {
    const r = await fetchFn(url, { method: "GET", redirect: "follow", signal: AbortSignal.timeout(6000), headers: { "User-Agent": "Mozilla/5.0" } });
    return r.status === 404 || r.status === 410;
  } catch {
    return false;
  }
}

// Gemini 偶尔留着法语原文：找出没有中文的优缺点，供二次翻译
export const needsTranslation = (s) => !/[㐀-鿿]/.test(s);

export function applyTranslations(items, map) {
  for (const x of items) for (const k of ["pros", "cons"]) x[k] = x[k].map((t) => map.get(t) || t);
}

// 模型有时输出 Markdown：**粗体** 转成 Telegram 的 <b>，其余星号去掉
export function mdToHtml(escaped) {
  return escaped.replace(/\*\*(.+?)\*\*/g, "<b>$1</b>").replace(/\*/g, "").replace(/^作为[^，。]{0,20}(顾问|助手)[，,]\s*/, "");
}

// 性价比 = 性能分 × (同组中位价 / 总价)^0.7；性能分 = 评测评分 × 10。分数由代码算，不让模型打分
export function rankProducts(items, budget = null) {
  const priced = items.filter((x) => x.offer).map((x) => x.offer.total).sort((a, b) => a - b);
  const n = priced.length;
  const med = n ? (n % 2 ? priced[(n - 1) / 2] : (priced[n / 2 - 1] + priced[n / 2]) / 2) : null;
  const scored = items.map((x) => {
    const ok = x.rating != null && x.offer;
    const value = ok ? x.rating * 10 * Math.pow(med / x.offer.total, 0.7) : null;
    const over = !!(ok && budget != null && x.offer.total > budget);
    return { ...x, value, over };
  });
  const group = (x) => (x.value == null ? 2 : x.over ? 1 : 0);
  scored.sort((a, b) => group(a) - group(b) || (b.value ?? 0) - (a.value ?? 0));
  const max = Math.max(0, ...scored.filter((x) => x.value != null).map((x) => x.value));
  for (const x of scored) x.stars = x.value == null ? 0 : Math.max(1, Math.round((5 * x.value) / max));
  return scored;
}

// 只有完整 http(s) 地址才生成链接，否则只显示文字
export const safeHref = (u) => {
  try {
    const x = new URL(String(u ?? "").trim());
    return x.protocol === "https:" || x.protocol === "http:" ? x.href : null;
  } catch { return null; }
};
// 中文标点紧贴域名时 Telegram 会把“：域名”误识别成链接（打开 xn--… 空白页），所以来源之间、标签后都留空格
const joinSources = (arr) => arr.map(escapeHtml).join(" · ");

const star = (n) => "★".repeat(n) + "☆".repeat(5 - n);

export function formatBest(heading, ranked, verdict, pageSources, budget = null, limit = 4) {
  const lines = [`<b>🏆 ${escapeHtml(heading)}${budget != null ? `（预算 ≤ ${budget} €）` : ""}</b>`];
  ranked.slice(0, limit).forEach((x, i) => {
    const price = x.offer ? `${x.offer.total.toFixed(2)} €` : "没找到报价";
    const href = x.offer ? safeHref(x.offer.url) : null;
    const head = href ? `<a href="${escapeHtml(href)}">${escapeHtml(x.name)}</a>` : escapeHtml(x.name);
    const rate = x.value == null ? "数据不足，未排名" : `${star(x.stars)}${x.over ? " 超预算" : ""}`;
    lines.push(`\n${i + 1}. ${head} · ${price}${x.offer ? `（${escapeHtml(x.offer.site)}，含运费${x.offer.kind === "eu" ? "估算" : ""}）` : ""} · ${rate}`);
    const bits = [];
    if (x.rating != null) bits.push(`评测评分 ${x.rating}/10`);
    if (x.specs) bits.push(escapeHtml(x.specs));
    if (bits.length) lines.push(`   ${bits.join("，")}`);
    if (x.pros.length) lines.push(`   👍 ${escapeHtml(x.pros.join("；"))}`);
    if (x.cons.length) lines.push(`   👎 ${escapeHtml(x.cons.join("；"))}`);
    lines.push(`   来源： ${joinSources(x.sources)}`);
  });
  if (verdict) lines.push(`\n✅ ${mdToHtml(escapeHtml(verdict))}`);
  lines.push(`\n<i>性价比 = 评测评分 × (同组中位价 ÷ 含运费总价)^0.7，仅供参考；评分与点评取自： ${pageSources.length ? joinSources(pageSources) : "搜索摘要"}。价格以商家页为准。</i>`);
  return lines.join("\n");
}

// 代码生成的兜底结论（Gemini 不可用时用）
export function fallbackVerdict(ranked) {
  const top = ranked.find((x) => x.value != null && !x.over) || ranked.find((x) => x.value != null);
  if (!top) return "";
  return `推荐：${top.name}，含运费约 ${top.offer.total.toFixed(2)} €，评测评分 ${top.rating}/10，同组里性价比最高。`;
}
