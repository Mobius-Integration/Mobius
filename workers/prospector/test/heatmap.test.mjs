import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { handleOps, loadSiteTraffic, renderSiteTraffic } from "../src/board.js";
import { boardPath } from "../src/tokens.js";
import { heatmapOptions, heatmapPaths, loadHeatmap, renderHeatmap, scrollBands, summarizeClicks } from "../src/heatmap.js";

function fixture(t) {
  const raw = new DatabaseSync(":memory:");
  t.after(() => raw.close());
  for (const file of ["0017_site_events.sql", "0018_site_heatmaps.sql"]) {
    raw.exec(readFileSync(new URL(`../migrations/${file}`, import.meta.url), "utf8"));
  }
  const db = {
    prepare(sql) {
      return { bind: (...args) => ({ all: () => ({ results: raw.prepare(sql).all(...args) }) }) };
    },
    async batch(statements) { return statements.map((statement) => statement.all()); },
  };
  const insert = raw.prepare(`INSERT INTO site_events
    (at, client_at, host, sid, name, path, label, section, extra, ref_host, country, device, likely_bot)
    VALUES (?, '2026-11-01 00:00:00', ?, 'session', ?, ?, '', '', ?, '', '', '', ?)`);
  function add(name, extra, { at = "2026-11-29 12:00:00", host = "mobiusintegration.com", path = "/", bot = 0 } = {}) {
    insert.run(at, host, name, path, JSON.stringify({ width: "s", ...extra }), bot);
  }
  return { db, add, raw };
}

test("heatmap queries filter by production, path, bucket and ingestion time, and cap plotted points only", async (t) => {
  const { db, add, raw } = fixture(t);
  const now = new Date("2026-11-30T12:00:00Z");
  const point = { sel: "main#home>p", x: 170, y: 355, rx: 500, ry: 200, vw: 390, rage: false, linkButton: false };
  add("pageview");
  add("pageview");
  add("pageview");
  add("pageview", { width: "l" });
  add("pageview", {}, { path: "/pricing/" });
  add("pageview", {}, { path: "//another.example/" });
  add("pageview", {}, { host: "preview.mobius-dq3.pages.dev", path: "/preview/" });
  for (const flags of [{ bot: 1 }, { host: "preview.mobius-dq3.pages.dev" }, { path: "/other/" },
    { at: "2026-11-08 12:00:00" }, { at: "2026-12-01 12:00:00" }]) {
    add("hm_click", point, flags);
  }
  add("hm_click", { ...point, width: "m" });
  raw.exec("BEGIN");
  for (let i = 0; i < 5000; i++) add("hm_click", point);
  add("hm_click", { ...point, sel: "a.cta", rage: true, linkButton: true });
  raw.exec("COMMIT");
  add("reach", { pct: 31 });
  add("reach", { pct: 91 });
  add("reach", { pct: 100, width: "m" });
  add("reach", { pct: 100 }, { bot: 1 });

  assert.deepEqual(await heatmapPaths(db, 7, now), ["/", "/pricing/"]);
  const options = heatmapOptions(new URLSearchParams("w=s"));
  const data = await loadHeatmap(db, options, now);
  assert.equal(data.views, 3);
  assert.equal(data.clicks, 5001);
  assert.equal(data.dead, 5000);
  assert.equal(data.points.length, 5000);
  assert.equal(data.points[0].sel, "a.cta");
  assert.equal(data.points[0].rage, 1);
  assert.deepEqual(data.elements.map(({ sel, n }) => [sel, n]), [[point.sel, 5000], ["a.cta", 1]]);
  assert.equal(data.scroll.views, 2);
  assert.equal(data.scroll.half, 91);
  assert.deepEqual(data.scroll.bands.filter(({ depth }) => depth % 25 === 0), [
    { depth: 0, share: 100 }, { depth: 25, share: 100 }, { depth: 50, share: 50 },
    { depth: 75, share: 50 }, { depth: 100, share: 0 },
  ]);
  assert.equal((await loadHeatmap(db, { ...options, days: 30 }, now)).clicks, 5002);
  assert.equal((await loadHeatmap(db, { ...options, width: "m" }, now)).scroll.half, 100);
  assert.equal(scrollBands([]).half, null);
  const traffic = await loadSiteTraffic(db, "30", new Date("2026-11-29T12:00:00Z"));
  const board = renderSiteTraffic(traffic, "30", "/ops/b/test");
  assert.match(board, /href="\/ops\/b\/test\/heatmap\?path=%2Fpricing%2F&amp;days=30" aria-label="Heatmap for \/pricing\/">Heatmap/);
  assert.doesNotMatch(board, /aria-label="Heatmap for \/\//);
});

test("heatmap routes require signed links and enable same-origin framing on the viewer", async (t) => {
  const { db } = fixture(t);
  const env = { ACTION_KEY: "heatmap test key for local fixtures", DB: db };
  const base = await boardPath(env);
  const fetch = (path, method = "GET") => handleOps(new Request("https://mobiusintegration.com" + path, { method }), env);
  assert.equal((await fetch(base.slice(0, -2) + "xx/heatmap.json")).status, 404);
  const expired = await boardPath(env, Date.now() - 60 * 86400000);
  assert.equal((await fetch(expired + "/heatmap.json")).status, 410);
  assert.equal((await fetch(base + "/heatmap.json", "POST")).status, 405);
  const viewer = await fetch(base + "/heatmap?path=%2Fpricing%2F&w=m&days=30&mode=scroll");
  assert.equal(viewer.status, 200);
  assert.equal(viewer.headers.get("Cache-Control"), "no-store");
  assert.match(viewer.headers.get("Content-Security-Policy"), /form-action 'self'; frame-src 'self'; frame-ancestors 'none'/);
  assert.match(await viewer.text(), /data-src="\/pricing\/" width="820"/);
  const response = await fetch(base + "/heatmap.json");
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("Cache-Control"), "no-store");
  assert.equal((await response.json()).clicks, 0);
  for (const path of ["//elsewhere.example", "/\\elsewhere.example", "/ops/link", "/a/../api/e", "/a%2fb"]) {
    assert.equal(heatmapOptions(new URLSearchParams({ path })).path, "/");
  }
});

test("heatmap text summary names the top regions, their main element and repeated-click spots", () => {
  const at = (x, y, sel, rage = false) => ({ x, y, sel, rage });
  const locations = [
    ...Array.from({ length: 4 }, () => at(200, 50, "a.btn")),
    at(210, 60, "p"),
    ...Array.from({ length: 2 }, () => at(10, 950, "footer>a", true)),
    at(390, 500, "main#home"),
    at(NaN, 10, "ignored"),
    at(5, 5, ""),
    at(80, 400, "html:nth-of-type(0)"),
    at(300, 999, "a.cta"),
  ];
  const { spots, rage } = summarizeClicks(locations, 390, 1000);
  assert.deepEqual(spots, [
    { region: "top third, centre", n: 5, sel: "a.btn" },
    { region: "bottom third, left", n: 2, sel: "footer>a" },
    { region: "bottom third, right", n: 1, sel: "a.cta" },
    { region: "middle third, left", n: 1, sel: "html:nth-of-type(0)" },
    { region: "middle third, right", n: 1, sel: "main#home" },
  ]);
  assert.deepEqual(rage, [{ region: "bottom third, left", n: 2 }]);
  assert.deepEqual(summarizeClicks([], 390, 1000), { spots: [], rage: [] });

  const page = renderHeatmap("/ops/b/test", heatmapOptions(new URLSearchParams("w=s")), ["/"]);
  assert.match(page.body, /<canvas id="heat-layer" aria-hidden="true"/);
  assert.match(page.body, /<ul id="heat-text">/);
  assert.match(page.script, /^const summarizeClicks = function summarizeClicks\(/);
  assert.doesNotThrow(() => new Function(page.script));
});
