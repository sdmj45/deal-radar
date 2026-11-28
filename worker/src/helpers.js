// 纯函数：命令解析与格式化（不依赖网络，便于测试）

export function escapeHtml(s) {
  return String(s ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

// 与 Python 端 normalize() 一致：小写、去重音、标点换空格
export function normalize(text) {
  return String(text ?? "")
    .normalize("NFKD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/[’']/g, " ")
    .replace(/[^a-z0-9.,+ ]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

// "/search@MyBot iphone 17" -> { cmd: "search", arg: "iphone 17" }
export function parseCommand(text) {
  const m = String(text ?? "").trim().match(/^\/([a-zA-Z_]+)(?:@\S+)?\s*([\s\S]*)$/);
  if (!m) return null;
  return { cmd: m[1].toLowerCase(), arg: m[2].trim() };
}

export function parsePrice(token) {
  if (token == null) return null;
  const t = String(token).trim().toLowerCase();
  if (["none", "无", "不限", "-"].includes(t)) return "none";
  const m = t.replace(/\s/g, "").replace("€", "").replace("eur", "").match(/^(\d+(?:[.,]\d{1,2})?)$/);
  return m ? Number(m[1].replace(",", ".")) : null;
}

// "/add ecran 27 4k, moniteur 27 4k 300" -> { keywords: [...], maxPrice: 300 }
// 规则：逗号分隔多个关键词短语；整条命令最后一个词若是价格，则作为心理价位。
export function parseAdd(arg) {
  let rest = String(arg ?? "").trim();
  let maxPrice = null;
  const last = rest.match(/\s(\d+(?:[.,]\d{1,2})?\s?€?)$/);
  if (last) {
    const p = parsePrice(last[1]);
    if (typeof p === "number") {
      maxPrice = p;
      rest = rest.slice(0, last.index).trim();
    }
  }
  const keywords = rest
    .split(/[,，;；]/)
    .map((k) => normalize(k))
    .filter((k) => k.length >= 2);
  return { keywords: [...new Set(keywords)], maxPrice };
}

// 按段落拆分，避免超过 Telegram 4096 字符上限
export function splitMessage(text, limit = 4000) {
  const parts = [];
  let cur = "";
  for (const block of String(text).split("\n\n")) {
    const candidate = cur ? `${cur}\n\n${block}` : block;
    if (candidate.length <= limit) cur = candidate;
    else {
      if (cur) parts.push(cur);
      cur = block.slice(0, limit);
    }
  }
  if (cur) parts.push(cur);
  return parts;
}

export function formatSearch(query, results, summary, answer) {
  const lines = [`🔎 <b>${escapeHtml(query)}</b>`];
  if (summary) lines.push(escapeHtml(summary));
  else if (answer) lines.push(escapeHtml(answer));
  if (results.length) {
    lines.push(
      results
        .map((r, i) => `${i + 1}. <a href="${escapeHtml(r.url)}">${escapeHtml(r.title || r.url)}</a>`)
        .join("\n"),
    );
  } else {
    lines.push("没有找到结果，换个关键词试试。");
  }
  return lines.join("\n\n");
}

// /rss/<feed> 中转只允许 Dealabs 的 RSS，防止被当成开放代理
export function dealabsFeedUrl(pathname) {
  const m = String(pathname ?? "").match(/^\/rss\/(hot|nouveaux|groupe\/[a-z0-9-]{1,60})$/);
  return m ? `https://www.dealabs.com/rss/${m[1]}` : null;
}

export const HELP = [
  "<b>DealRadar 命令</b>",
  "<b>找价格 / 加关注</b>",
  "/deal 产品 [预算] — 在法国商家和比价站里找价并给出评价，如 /deal 24寸办公显示器 ≤100",
  "/watch 产品 [预算] — 一句话加入每日关注（中文可用，会自动转成法语关键词），如 /watch 机械键盘 80€",
  "/best 品类 [预算] — 品类性价比排行 + 专业点评，如 /best 24寸显示器 ≤150（含“性价比/哪款好”的文字也会触发）",
  "直接发文字（如 24寸显示器 ≤100）等同 /deal",
  "/search 关键词 — 全网搜索任意内容，如 /search 麦当劳 巴黎 优惠",
  "<b>管理</b>",
  "/list — 查看关注清单    /remove 编号 — 删除",
  "/add 关键词1, 关键词2 [价格] — 手动加关注（法语或英文关键词），如 /add ecran 27 4k, moniteur 27 4k 300",
  "/price 编号 价格 — 心理价位（none 表示不限）",
  "/heat 编号 热度 — Dealabs 最低热度（默认 100）",
  "/web 编号 搜索词 — 设置每日全网扫描用的搜索词（none 关闭）",
  "/sites — 查看搜索站点    /site +域名 或 -域名 或 reset — 增删站点",
  "/pause /resume — 暂停或恢复每日推送",
  "/status — 运行状态和本月搜索额度",
  "/id — 显示你的 chat ID",
  "",
  "预算要写成 300€ 或 ≤300，避免把型号数字当成价格。",
  "关键词用法语或英文效果最好（Dealabs 标题是法语）。",
].join("\n");

// ---------- Dealabs 之外的全网线索（与 radar/web.py 保持一致，共用 tests/fixtures/web_cases.json）----------

export const SHOP_SITES = [
  "amazon.fr", "fnac.com", "darty.com", "boulanger.com", "ldlc.com", "materiel.net",
  "grosbill.com", "cybertek.fr", "topachat.com", "cdiscount.com", "rueducommerce.fr",
  "pccomponentes.fr", "ubaldi.com", "backmarket.fr", "rakuten.com", "carrefour.fr",
  "auchan.fr", "e.leclerc", "electrodepot.fr", "conforama.fr", "decathlon.fr",
  "samsung.com", "apple.com", "dell.com", "lenovo.com", "hp.com", "asus.com",
  "garmin.com", "bouyguestelecom.fr", "sfr.fr", "orange.fr", "sosh.fr",
];
export const EU_SITES = [
  "amazon.de", "amazon.es", "amazon.it", "amazon.nl", "amazon.com.be", "alternate.de",
    "notebooksbilliger.de", "mindfactory.de", "caseking.de", "cyberport.de", "computeruniverse.net",
    "mediamarkt.de", "mediamarkt.es", "mediamarkt.it", "mediamarkt.nl", "mediamarkt.be",
    "saturn.de", "pccomponentes.com", "coolblue.nl", "coolblue.be", "bol.com", "unieuro.it",
    "euronics.it", "expert.de",
];
export const INFO_SITES = [
  "dealabs.com", "idealo.fr", "lesnumeriques.com", "clubic.com", "frandroid.com",
  "phonandroid.com", "01net.com", "futura-sciences.com", "lcd-compare.com",
  "touslesprix.com", "bonne-promo.com", "comparez-malin.fr", "montre-cardio-gps.fr",
  "lesmobiles.com", "numerama.com", "generation-nt.com", "journaldugeek.com",
];
export const DEFAULT_SITES = [...SHOP_SITES, ...EU_SITES, ...INFO_SITES];

export const KIND_LABEL = {
  shop: "可信商家",
  eu: "欧盟商家，需加运费并核实售后",
  info: "比价/资讯站，需点进核实商家",
  other: "非主流站点，注意核实商家和保修",
};
// 欧盟商家寄法国的运费（欧元）兜底估算表：页面抓不到运费时才用，下单前以结账页为准（与 radar/web.py 的 SHIP_TABLE 一致）
export const SHIP_TABLE = {
  "amazon.de": 5.99, "amazon.es": 5.99, "amazon.it": 5.99, "amazon.nl": 5.99, "amazon.com.be": 5.99,
  "alternate.de": 14.99, "notebooksbilliger.de": 12.99, "mindfactory.de": 14.99, "caseking.de": 12.99,
  "cyberport.de": 12.99, "computeruniverse.net": 9.99, "mediamarkt.de": 14.99, "mediamarkt.es": 14.99,
  "mediamarkt.it": 14.99, "mediamarkt.nl": 14.99, "mediamarkt.be": 14.99, "saturn.de": 14.99,
  "pccomponentes.com": 9.99, "coolblue.nl": 9.99, "coolblue.be": 9.99, "bol.com": 9.99,
  "unieuro.it": 14.99, "euronics.it": 14.99, "expert.de": 14.99,
};
const ALT_COUNT = 3; // 首选之外再列几个备选
const RISK_NOTE = "海外退货、保修和运费请在结账页核实";
const MIN_PRICE = 15;

const SEP = "\\u00a0\\u202f ";
const INT = `\\d{1,3}(?:[${SEP}]\\d{3})+|\\d+`;
const RE_CENTS = /(?<![\d.,])(\d{1,4})€(\d{2})(?!\d)/g;
const RE_AFTER = new RegExp(`(?<![\\d.,])(${INT})(?:[.,](\\d{1,2}))?(?!\\d)\\s?(?:€|eur\\b|euros?\\b)`, "gi");
const RE_BEFORE = new RegExp(`(?:€|\\beur\\b)\\s?(${INT})(?:[.,](\\d{1,2}))?(?!\\d)`, "gi");
const BAD_BEFORE = new RegExp(
  "\\b(?:economi\\w*|remise|reduction|bonus|odr|code|livraison|frais|port|mois|mensu\\w*|" +
    "au lieu de|pvc|conseill\\w*|initial\\w*|origine|ancien\\w*|avant|hors|habituel\\w*|catalogue)\\W{0,3}$",
);
const BAD_AFTER = new RegExp(
  "^\\s?(?:(?:de\\s)?(?:reduction|remise|offert\\w*|bonus|economi\\w*|moins|frais|livraison|port)\\b" +
    "|(?:/|par\\s)\\s?mois|(?:en|x)\\s?\\d)",
);

function fold(s) {
  return String(s).normalize("NFKD").replace(/[̀-ͯ]/g, "").toLowerCase();
}

function toNumber(intPart, dec) {
  let n = parseFloat(intPart.replace(/[   ]/g, ""));
  if (dec) n += parseInt(dec.padEnd(2, "0"), 10) / 100;
  return n;
}

function mask(text, s, e) {
  return text.slice(0, s) + " ".repeat(e - s) + text.slice(e);
}

// 按出现顺序返回文本里的“售价”（欧元），排除旧价、折扣额、运费和分期
export function extractPrices(text) {
  text = String(text ?? "");
  const found = [];
  let masked = text;
  for (const m of text.matchAll(RE_CENTS)) {
    const s = m.index;
    const e = s + m[0].length;
    found.push([s, e, parseInt(m[1], 10) + parseInt(m[2], 10) / 100]);
    masked = mask(masked, s, e);
  }
  for (const rx of [RE_AFTER, RE_BEFORE]) {
    const spans = [];
    for (const m of masked.matchAll(rx)) {
      const s = m.index;
      const e = s + m[0].length;
      found.push([s, e, toNumber(m[1], m[2])]);
      spans.push([s, e]);
    }
    for (const [s, e] of spans) masked = mask(masked, s, e);
  }
  found.sort((a, b) => a[0] - b[0] || a[1] - b[1] || a[2] - b[2]);
  const out = [];
  for (const [start, end, value] of found) {
    if (value < 5 || value > 5000) continue;
    if (start > 0 && "-−".includes(text[start - 1])) continue;
    if (BAD_BEFORE.test(fold(text.slice(Math.max(0, start - 24), start)))) continue;
    if (BAD_AFTER.test(fold(text.slice(end, end + 24)))) continue;
    out.push(Math.round(value * 100) / 100);
  }
  return out;
}

// 搜索摘要里常有几个价格，取最低的合理价；摘要价只是线索，下单前要点开确认
export function pickPrice(title, content) {
  const prices = extractPrices(`${title ?? ""} ${content ?? ""}`).filter((p) => p >= MIN_PRICE);
  return prices.length ? Math.min(...prices) : null;
}

export function hostOf(url) {
  try {
    const h = new URL(url).hostname.toLowerCase();
    return h.startsWith("www.") ? h.slice(4) : h;
  } catch {
    return "";
  }
}

export function siteOf(host) {
  const sorted = [...DEFAULT_SITES].sort((a, b) => b.length - a.length);
  for (const d of sorted) if (host === d || host.endsWith("." + d)) return d;
  return host;
}

export function classifyHost(host) {
  const site = siteOf(host);
  if (SHOP_SITES.includes(site)) return "shop";
  if (EU_SITES.includes(site)) return "eu";
  if (INFO_SITES.includes(site)) return "info";
  return "other";
}

const roundHalfUp = (x) => Math.floor(x + 0.5);

function median(nums) {
  const a = [...nums].sort((x, y) => x - y);
  const n = a.length;
  return n % 2 ? a[(n - 1) / 2] : (a[n / 2 - 1] + a[n / 2]) / 2;
}

// results: [{title, url, content}] -> { rows, summary }；行按“有价格的从低到高、无价格的在后”排序
export function evaluateResults(results, maxPrice = null) {
  const rows = results.map((r) => {
    const host = hostOf(r.url || "");
    return {
      title: r.title || "",
      url: r.url || "",
      site: siteOf(host),
      kind: classifyHost(host),
      price: pickPrice(r.title, r.content),
      tags: [],
    };
  });
  const prices = rows.filter((r) => r.price != null).map((r) => r.price);
  const med = prices.length >= 3 ? median(prices) : null;
  for (const r of rows) {
    r.tags.push(KIND_LABEL[r.kind]);
    const p = r.price;
    if (p == null) {
      r.tags.push("摘要里没有价格");
      continue;
    }
    if (maxPrice != null) r.tags.push(p <= maxPrice ? "低于预算" : "超预算");
    if (med != null) {
      if (p <= med * 0.85) r.tags.push(`比同批中位价 ${roundHalfUp(med)} € 低 ${roundHalfUp((1 - p / med) * 100)}%`);
      else if (p >= med * 1.15) r.tags.push("高于同批中位价");
    }
  }
  rows.sort((a, b) => (a.price == null) - (b.price == null) || (a.price ?? 0) - (b.price ?? 0));

  const priced = rows.filter((r) => r.price != null);
  if (!priced.length) return { rows, summary: "摘要里都没有价格，请点开链接核实。" };
  const ok = priced.filter((r) => maxPrice == null || r.price <= maxPrice);
  const best = ok.find((r) => r.kind === "shop") || ok[0] || null;
  let first = `共 ${priced.length} 条带价格：最低 ${priced[0].price.toFixed(2)} €`;
  if (med != null) first += `，中位 ${roundHalfUp(med)} €`;
  const parts = [first];
  parts.push(best ? `相对最划算：${best.site} ${best.price.toFixed(2)} €（${KIND_LABEL[best.kind]}）` : "没有符合预算的结果");
  parts.push("价格取自搜索摘要，可能是起售价或旧价，下单前以商家页面为准");
  return { rows, summary: parts.join("。") + "。" };
}

const RE_SHIP =
  /(?:livraison|frais de port|versand|lieferung|envio|spedizione|verzending|shipping|delivery)\W{0,3}(?:[^\d\n]{0,25}?)(?:(gratuit\w*|gratis|kostenlos|free|offert\w*|gratuita)|(\d{1,3}(?:[.,]\d{1,2})?)\s?(?:€|eur))/;

const foldText = (s) => String(s || "").normalize("NFKD").replace(/[\u0300-\u036f]/g, "").toLowerCase();

// 从商品页文本里找运费：免费返回 0，金额返回金额，找不到返回 null
export function shipFromText(text) {
  const m = RE_SHIP.exec(foldText(text));
  if (!m) return null;
  if (m[1]) return 0;
  const v = parseFloat(m[2].replace(",", "."));
  return v <= 60 ? v : null;
}

export function shipOf(r) {
  if (r.ship != null) return [r.ship, "页面抓取"];
  if (r.kind === "shop") return [0, ""];
  if (r.site in SHIP_TABLE) return [SHIP_TABLE[r.site], "商家运费表估算"];
  return [null, "运费未知"];
}

// 比“商品价 + 寄法国运费”总价：只有外国商家总价低于法国最低价才推荐外国商家
export function recommend(rows, maxPrice = null) {
  const fr = [], eu = [], unknown = [];
  for (const r of rows) {
    if (r.price == null || !["shop", "eu"].includes(r.kind)) continue;
    if (maxPrice != null && r.price > maxPrice) continue;
    const [ship, src] = shipOf(r);
    if (ship == null) { unknown.push(r); continue; }
    (r.kind === "shop" ? fr : eu).push({ total: Math.round((r.price + ship) * 100) / 100, r, ship, src });
  }
  fr.sort((a, b) => a.total - b.total);
  eu.sort((a, b) => a.total - b.total);
  if (!fr.length && !eu.length) return null;
  let line, total;
  if (eu.length && (!fr.length || eu[0].total < fr[0].total)) {
    const c = eu[0];
    total = c.total;
    line = `首选：${c.r.site} 商品 ${c.r.price.toFixed(2)} € + 运费 ${c.ship.toFixed(2)} €（${c.src}）= ${total.toFixed(2)} €`;
    line += fr.length
      ? `，比法国最低 ${fr[0].total.toFixed(2)} €（${fr[0].r.site}）省 ${(fr[0].total - total).toFixed(2)} €`
      : "（没有可比的法国报价）";
    line += `。注意：${RISK_NOTE}`;
  } else {
    const c = fr[0];
    total = c.total;
    line = `首选：${c.r.site} ${total.toFixed(2)} €（法国商家）`;
    if (eu.length) line += `；国外最低 ${eu[0].r.site} 含运费 ${eu[0].total.toFixed(2)} €，没有更便宜`;
  }
  if (unknown.length) {
    const u = unknown.reduce((a, b) => (b.price < a.price ? b : a));
    if (u.price < total) line += `；另有 ${u.site} 商品价 ${u.price.toFixed(2)} €，运费未知，需自行核实`;
  }
  line += "。";
  const bestRow = eu.length && (!fr.length || eu[0].total < fr[0].total) ? eu[0].r : fr[0].r;
  const rest = [...fr, ...eu].filter((c) => c.r !== bestRow).sort((a, b) => a.total - b.total).slice(0, ALT_COUNT);
  if (rest.length) {
    line += "\n备选：";
    rest.forEach((c, i) => {
      line += c.r.kind === "shop"
        ? `\n${i + 2}. ${c.r.site} ${c.total.toFixed(2)} €（法国商家）`
        : `\n${i + 2}. ${c.r.site} 商品 ${c.r.price.toFixed(2)} € + 运费 ${c.ship.toFixed(2)} €（${c.src}）= ${c.total.toFixed(2)} €`;
    });
  }
  return line;
}

// 对价格最低的前 n 个可信商家线索抓商品页（Jina Reader，免费），补真实运费并核对摘要价；任何失败静默跳过
export async function verifyTop(rows, fetchFn = fetch, n = 3) {
  const cand = rows.filter((r) => r.price != null && ["shop", "eu"].includes(r.kind) && r.url)
    .sort((a, b) => a.price - b.price).slice(0, n);
  await Promise.all(cand.map(async (r) => {
    try {
      const resp = await fetchFn("https://r.jina.ai/" + r.url, { headers: { Accept: "text/plain" }, signal: AbortSignal.timeout(15000) });
      if (!resp.ok) return;
      const text = (await resp.text()).slice(0, 60000);
      const ship = shipFromText(text);
      if (ship != null) r.ship = ship;
      r.tags.push(extractPrices(text).includes(r.price) ? "页面已核实价格" : "页面未见该价格，以商家页为准");
    } catch (e) { /* 可选环节 */ }
  }));
}

export function formatLeads(heading, rows, summary, limit = 5, maxPrice = null) {
  const lines = [`<b>${escapeHtml(heading)}</b>`];
  rows.slice(0, limit).forEach((r, i) => {
    const price = r.price != null ? `${r.price.toFixed(2)} €` : "无价格";
    lines.push(
      `${i + 1}. <a href="${escapeHtml(r.url)}">${escapeHtml(r.title || r.url)}</a>\n` +
        `   ${price} · ${escapeHtml(r.site)} · ${escapeHtml(r.tags.join("，"))}`,
    );
  });
  lines.push(`评价：${escapeHtml(summary)}`);
  const rec = recommend(rows, maxPrice);
  if (rec) lines.push(`🏆 ${escapeHtml(rec)}`);
  return lines.join("\n");
}

// ---------- 新命令的解析 ----------

export const hasCjk = (s) => /[㐀-鿿]/.test(String(s ?? ""));

// "24寸办公显示器 ≤100" / "机械键盘 80€" / "ecran 27 4k 300 eur" -> { text, budget }
// 预算必须带标记（€ / eur / 欧 / ≤ / < / 预算），避免把 "iphone 17" 里的 17 当成价格
export function splitBudget(arg) {
  const s = String(arg ?? "").trim();
  const num = "(\\d+(?:[.,]\\d{1,2})?)";
  const cur = "(?:€|eur|euros?|欧元?)";
  const a = s.match(new RegExp(`^(.*?)\\s*(?:≤|<=|<|预算|budget)\\s?${num}\\s?${cur}?\\s*$`, "i"));
  const b = s.match(new RegExp(`^(.*?)\\s*${num}\\s?${cur}\\s*$`, "i"));
  const m = a || b;
  if (!m) return { text: s, budget: null };
  return { text: m[1].trim(), budget: Number(m[2].replace(",", ".")) };
}

// "ecran pc 24 pouces, moniteur 24" -> ["ecran pc 24 pouces", "moniteur 24"]（不处理价格）
export function splitKeywords(text) {
  const kws = String(text ?? "")
    .split(/[,，;；]/)
    .map((k) => normalize(k))
    .filter((k) => k.length >= 2);
  return [...new Set(kws)];
}

// "https://www.Boulanger.com/x" -> "boulanger.com"；不像域名返回 null
export function normalizeDomain(input) {
  let h = String(input ?? "").trim().toLowerCase().replace(/^[a-z]+:\/\//, "").split(/[/?#]/)[0];
  if (h.startsWith("www.")) h = h.slice(4);
  return /^[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(h) ? h : null;
}
