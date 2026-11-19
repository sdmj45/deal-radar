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
  "/search 关键词 — 全网搜索，如 /search 麦当劳 巴黎 优惠",
  "/list — 查看关注清单",
  "/add 关键词1, 关键词2 [价格] — 新增关注，如 /add ecran 27 4k, moniteur 27 4k 300",
  "/price 编号 价格 — 设置心理价位（none 表示不限）",
  "/heat 编号 热度 — 设置最低热度（默认 100）",
  "/remove 编号 — 删除关注项",
  "/pause /resume — 暂停或恢复每日推送",
  "/status — 运行状态和本月搜索额度",
  "/id — 显示你的 chat ID",
  "",
  "提示：关键词用法语或英文效果最好（Dealabs 标题是法语）。",
].join("\n");
