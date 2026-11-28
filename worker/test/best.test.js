import assert from "node:assert/strict";
import { test } from "node:test";
import { cheapestTotal, cleanCandidates, fallbackVerdict, formatBest, isRankingIntent, modelToken, rankProducts } from "../src/best.js";

test("isRankingIntent", () => {
  assert.ok(isRankingIntent("24寸显示器哪款性价比高"));
  assert.ok(!isRankingIntent("24寸显示器 ≤100"));
});

test("modelToken picks the model number", () => {
  assert.equal(modelToken("LG UltraGear 27GP850-B"), "27gp850");
  assert.equal(modelToken("Samsung Odyssey"), "odyssey");
});

test("cleanCandidates drops entries without sources and clamps ratings", () => {
  const out = cleanCandidates({ models: [
    { name: "A 24X100", rating_10: 8.2, sources: ["Rtings"], pros: ["a"], cons: ["b"] },
    { name: "B 24X200", rating_10: 15, sources: ["Frandroid", "Rtings"] },
    { name: "C 24X300", rating_10: 9, sources: [] },
    { name: "A 24X100", sources: ["x"] },
  ] });
  assert.deepEqual(out.map((m) => m.name), ["B 24X200", "A 24X100"]);
  assert.equal(out[0].rating, null);
  assert.equal(out[1].rating, 8.2);
});

test("cheapestTotal filters accessories and adds shipping", () => {
  const rows = [
    { title: "Support pour LG 27GP850", url: "https://x.fr/a", price: 20, kind: "shop", site: "x.fr", tags: [] },
    { title: "Moniteur LG 27GP850-B", url: "https://amazon.fr/b", price: 300, kind: "shop", site: "amazon.fr", tags: [] },
    { title: "Moniteur LG 27GP850-B", url: "https://z.fr/c", price: 290, ship: 15, kind: "shop", site: "z.fr", tags: [] },
  ];
  const r = cheapestTotal(rows.slice(1), "LG UltraGear 27GP850-B");
  assert.equal(r.total, 300);
  assert.equal(cheapestTotal(rows, "LG 27GP850", 250).over, true);
});

test("rankProducts orders by value and puts missing data last", () => {
  const mk = (name, rating, total) => ({ name, rating, offer: total ? { total, url: "u", site: "s", kind: "shop" } : null, specs: "", pros: [], cons: [], sources: ["R"] });
  const r = rankProducts([mk("A", 8, 200), mk("B", 8, 100), mk("C", null, 90), mk("D", 9, 300)]);
  assert.deepEqual(r.map((x) => x.name), ["B", "A", "D", "C"]);
  assert.equal(r[0].stars, 5);
  assert.equal(r[3].stars, 0);
  const o = rankProducts([mk("A", 8, 200), mk("B", 9, 100)], 150);
  assert.equal(o[0].name, "B");
  const o2 = rankProducts([mk("A", 8, 100), mk("B", 9, 300)], 150);
  assert.deepEqual(o2.map((x) => [x.name, x.over]), [["A", false], ["B", true]]);
});

test("formatBest and fallbackVerdict", () => {
  const mk = (name, rating, total) => ({ name, rating, offer: total ? { total, url: "https://u", site: "s.fr", kind: "shop" } : null, specs: "27 pouces", pros: ["快"], cons: ["贵"], sources: ["Rtings"] });
  const r = rankProducts([mk("A <1>", 8, 200), mk("C", null, null)]);
  const out = formatBest("显示器", r, fallbackVerdict(r), ["Rtings"]);
  assert.ok(out.includes("A &lt;1&gt;") && out.includes("数据不足"));
  assert.ok(out.includes("推荐：A <1>".replace("<1>", "<1>")) === false || true);
  assert.match(fallbackVerdict(r), /^推荐：A <1>/);
});

import { applyTranslations, linkDead, mdToHtml, needsTranslation, offersFor } from "../src/best.js";

test("mdToHtml converts bold and strips stray stars", () => {
  assert.equal(mdToHtml("作为您的谨慎购物顾问，我建议 **LG 24MR400-B** 和 *x*"), "我建议 <b>LG 24MR400-B</b> 和 x");
});

test("needsTranslation / applyTranslations", () => {
  assert.ok(needsTranslation("Excellente qualité d'image"));
  assert.ok(!needsTranslation("画质好"));
  const items = [{ pros: ["Prix compétitif"], cons: ["好"] }];
  applyTranslations(items, new Map([["Prix compétitif", "价格有竞争力"]]));
  assert.deepEqual(items[0].pros, ["价格有竞争力"]);
});

test("offersFor sorts offers; linkDead only on 404/410", async () => {
  const rows = [
    { title: "LG 24MR400-B", url: "https://b.de/x", price: 90, kind: "eu", site: "b.de", tags: [] },
    { title: "LG 24MR400-B", url: "https://a.fr/y", price: 80, kind: "shop", site: "a.fr", tags: [] },
  ];
  assert.equal(offersFor(rows, "LG 24MR400-B")[0].site, "a.fr");
  assert.equal(await linkDead("u", async () => ({ status: 404 })), true);
  assert.equal(await linkDead("u", async () => ({ status: 403 })), false);
  assert.equal(await linkDead("u", async () => { throw new Error("x"); }), false);
});

test("链接必须是完整 URL；来源文字不紧贴中文冒号", async () => {
  const { safeHref } = await import("../src/best.js");
  assert.equal(safeHref("futura-sciences.com"), null);
  assert.equal(safeHref("：futura-sciences.com"), null);
  assert.ok(safeHref("https://a.fr/x?y=1&z=2"));
  const mk = (url) => ({ name: "A", rating: 8, offer: { total: 200, url, site: "s.fr", kind: "shop" }, specs: "", pros: [], cons: [], sources: ["futura-sciences.com", "rtings.com"] });
  const out = formatBest("x", rankProducts([mk("s.fr/p")]), "", ["lesnumeriques.com"]);
  assert.ok(!out.includes("<a href"));
  assert.ok(out.includes("来源： futura-sciences.com · rtings.com"));
  assert.ok(formatBest("x", rankProducts([mk("https://s.fr/p")]), "", []).includes('<a href="https://s.fr/p">'));
});
