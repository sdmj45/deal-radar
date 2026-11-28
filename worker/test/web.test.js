import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import {
  evaluateResults,
  extractPrices,
  formatLeads,
  hasCjk,
  hostOf,
  classifyHost,
  normalizeDomain,
  pickPrice,
  siteOf,
  splitBudget,
  splitKeywords,
  recommend,
  shipFromText,
} from "../src/helpers.js";

// 与 Python 端共用同一份用例，保证两边行为一致
const CASES = JSON.parse(readFileSync(new URL("../../tests/fixtures/web_cases.json", import.meta.url), "utf8"));

test("extractPrices matches shared cases", () => {
  for (const c of CASES.extract) assert.deepEqual(extractPrices(c.text), c.prices, c.text);
});

test("pickPrice matches shared cases", () => {
  for (const c of CASES.pick) assert.equal(pickPrice(c.title, c.content), c.price, c.title);
});

test("site classification matches shared cases", () => {
  for (const c of CASES.sites) {
    const h = hostOf(c.url);
    assert.equal(siteOf(h), c.site, c.url);
    assert.equal(classifyHost(h), c.kind, c.url);
  }
});

test("evaluateResults matches shared cases", () => {
  for (const c of CASES.evaluate) {
    const { rows, summary } = evaluateResults(c.results, c.max_price);
    assert.deepEqual(
      rows.map((r) => ({ site: r.site, kind: r.kind, price: r.price, tags: r.tags })),
      c.rows,
    );
    assert.equal(summary, c.summary);
  }
});

test("recommend matches shared cases", () => {
  for (const c of CASES.recommend) assert.equal(recommend(c.rows, c.max_price), c.text);
});

test("shipFromText matches shared cases", () => {
  for (const c of CASES.ship) assert.equal(shipFromText(c.text), c.ship, c.text);
});

test("formatLeads escapes html and shows price", () => {
  const { rows, summary } = evaluateResults(
    [{ title: "A <b> & B", url: "https://www.cdiscount.com/x?a=1&b=2", content: "64,99 €" }],
    null,
  );
  const text = formatLeads("🛒 test", rows, summary);
  assert.match(text, /A &lt;b&gt; &amp; B/);
  assert.match(text, /64\.99 € · cdiscount\.com/);
  assert.match(text, /评价：/);
});

test("splitBudget needs an explicit marker", () => {
  assert.deepEqual(splitBudget("24寸办公显示器 ≤100"), { text: "24寸办公显示器", budget: 100 });
  assert.deepEqual(splitBudget("机械键盘 80€"), { text: "机械键盘", budget: 80 });
  assert.deepEqual(splitBudget("ecran 27 4k 299,99 eur"), { text: "ecran 27 4k", budget: 299.99 });
  assert.deepEqual(splitBudget("显示器 预算 300"), { text: "显示器", budget: 300 });
  // 型号里的数字不是价格
  assert.deepEqual(splitBudget("iphone 17"), { text: "iphone 17", budget: null });
  assert.deepEqual(splitBudget("garmin forerunner 255"), { text: "garmin forerunner 255", budget: null });
});

test("splitKeywords / hasCjk / normalizeDomain", () => {
  assert.deepEqual(splitKeywords("Écran PC 24 pouces, moniteur 24, é"), ["ecran pc 24 pouces", "moniteur 24"]);
  assert.equal(hasCjk("24寸显示器"), true);
  assert.equal(hasCjk("ecran 24"), false);
  assert.equal(normalizeDomain("https://www.Boulanger.com/c/ecran?x=1"), "boulanger.com");
  assert.equal(normalizeDomain("e.leclerc"), "e.leclerc");
  assert.equal(normalizeDomain("not a domain"), null);
  assert.equal(normalizeDomain("localhost"), null);
});
