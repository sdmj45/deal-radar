import assert from "node:assert/strict";
import { test } from "node:test";
import { dealabsFeedUrl, escapeHtml, formatSearch, normalize, parseAdd, parseCommand, parsePrice, splitMessage } from "../src/helpers.js";

test("parseCommand", () => {
  assert.deepEqual(parseCommand("/search iphone 17"), { cmd: "search", arg: "iphone 17" });
  assert.deepEqual(parseCommand("/Search@DealRadarBot  macdo"), { cmd: "search", arg: "macdo" });
  assert.deepEqual(parseCommand("/list"), { cmd: "list", arg: "" });
  assert.equal(parseCommand("bonjour"), null);
});

test("normalize matches python side", () => {
  assert.equal(normalize("Écran PC 24\" Samsung"), "ecran pc 24 samsung");
  assert.equal(normalize("Montre Connectée"), "montre connectee");
});

test("parseAdd with price", () => {
  assert.deepEqual(parseAdd("ecran 27 4k, moniteur 27 4k 300"), {
    keywords: ["ecran 27 4k", "moniteur 27 4k"],
    maxPrice: 300,
  });
  assert.deepEqual(parseAdd("Écran 4K 299,99€"), { keywords: ["ecran 4k"], maxPrice: 299.99 });
  assert.deepEqual(parseAdd("garmin forerunner"), { keywords: ["garmin forerunner"], maxPrice: null });
  assert.deepEqual(parseAdd("显示器 300"), { keywords: [], maxPrice: 300 });
});

test("parsePrice", () => {
  assert.equal(parsePrice("300"), 300);
  assert.equal(parsePrice("249,90€"), 249.9);
  assert.equal(parsePrice("none"), "none");
  assert.equal(parsePrice("abc"), null);
});

test("escape and format", () => {
  assert.equal(escapeHtml('<a href="x">&'), "&lt;a href=&quot;x&quot;&gt;&amp;");
  const out = formatSearch("q<", [{ title: "T", url: "https://e.com/?a=1&b=2" }], "摘要", null);
  assert.match(out, /q&lt;/);
  assert.match(out, /a=1&amp;b=2/);
});

test("dealabsFeedUrl only allows Dealabs RSS", () => {
  assert.equal(dealabsFeedUrl("/rss/hot"), "https://www.dealabs.com/rss/hot");
  assert.equal(dealabsFeedUrl("/rss/groupe/ecrans"), "https://www.dealabs.com/rss/groupe/ecrans");
  assert.equal(dealabsFeedUrl("/rss/../admin"), null);
  assert.equal(dealabsFeedUrl("/rss/https://evil.example"), null);
  assert.equal(dealabsFeedUrl("/rss/groupe/x?y"), null);
});

test("splitMessage", () => {
  const parts = splitMessage("a".repeat(3000) + "\n\n" + "b".repeat(3000));
  assert.equal(parts.length, 2);
});
