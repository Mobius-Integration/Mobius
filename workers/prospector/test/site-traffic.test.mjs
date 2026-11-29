import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { loadSiteTraffic, renderSiteTraffic, siteTrafficTotals } from "../src/board.js";
import { eveningSummaryText } from "../src/office.js";

test("site traffic aggregates bounded production traffic and renders escaped labels", async () => {
  const raw = new DatabaseSync(":memory:");
  raw.exec(readFileSync(new URL("../migrations/0017_site_events.sql", import.meta.url), "utf8"));
  const db = {
    prepare(sql) {
      return { bind: (...args) => ({
        first: () => raw.prepare(sql).get(...args),
        all: () => ({ results: raw.prepare(sql).all(...args) }),
      }) };
    },
    async batch(statements) { return statements.map((statement) => statement.all()); },
  };
  const insert = raw.prepare(`INSERT INTO site_events
    (at, client_at, host, sid, name, path, label, section, extra, ref_host, country, device, likely_bot)
    VALUES (?, ?, ?, ?, ?, ?, ?, '', ?, ?, 'US', 'mobile', ?)`);
  const add = (sid, name, opts = {}) => insert.run(
    opts.at ?? "2026-11-29 12:00:00", opts.clientAt ?? "2026-11-29 12:00:00",
    opts.host ?? "mobiusintegration.com", sid, name,
    opts.path ?? "/", opts.label ?? "", JSON.stringify(opts.extra ?? {}), opts.ref ?? "", opts.bot ?? 0,
  );
  const click = { label: "Get a plan", extra: { kind: "anchor", href: "#setup" } };
  add("a", "pageview", { at: "2026-11-30 05:00:00", ref: "search.example", extra: { utm_source: "newsletter" } });
  add("a", "click", { ...click, clientAt: "2026-11-29 12:00:02" });
  add("a", "expand", { label: "<Dental>", clientAt: "2026-11-29 12:00:01" });
  add("a", "form_start", { clientAt: "2026-11-29 12:00:03" });
  add("a", "form_submit", { clientAt: "2026-11-29 12:00:03" });
  add("a", "scroll", { extra: { depth: 25 } });
  add("a", "scroll", { extra: { depth: 25 } });
  add("a", "chip", { label: "Square", extra: { on: true } });
  add("a", "chip", { label: "Square", extra: { on: false } });
  add("a", "industry_pick", { label: "Dentist" });
  add("a", "leave", { extra: { secs: 22 } });
  add("a", "leave", { extra: { secs: 8 } });
  add("b", "pageview");
  add("b", "expand", { label: "<Dental>", clientAt: "2026-11-29 12:00:01" });
  add("b", "click", click);
  add("b", "form_start");
  add("b", "leave", { extra: { secs: 10 } });
  add("bot", "pageview", { bot: 1 });
  add("preview", "pageview", { host: "test.mobius-dq3.pages.dev" });
  add("earlier", "pageview", { clientAt: "2026-11-29 04:59:59", path: "/contact/" });
  add("outside", "pageview", { at: "2026-10-01 12:00:00", clientAt: "2026-10-01 12:00:00" });

  const now = new Date("2026-11-29T17:00:00Z");
  const today = await loadSiteTraffic(db, "today", now);
  const entries = (rows) => rows.map((row) => [row.label, row.n]);
  assert.deepEqual({ ...today.totals }, { visitors: 2, views: 2, starts: 2, submits: 1, avg_secs: 20 });
  assert.deepEqual(today.pages.map((row) => ({ ...row })), [{ label: "/", n: 2, visitors: 2 }]);
  assert.deepEqual(entries(today.referrers), [["search.example", 1]]);
  assert.deepEqual(entries(today.sources), [["newsletter", 1]]);
  assert.deepEqual(entries(today.devices), [["mobile", 2]]);
  assert.deepEqual(entries(today.countries), [["US", 2]]);
  assert.deepEqual(entries(today.expands), [["<Dental>", 2]]);
  assert.deepEqual(today.clicks.map((row) => ({ ...row })), [{ label: "Get a plan", kind: "anchor", n: 2 }]);
  assert.deepEqual(entries(today.industries), [["Dentist", 1]]);
  assert.deepEqual(entries(today.chips), [["Square", 1]]);
  assert.deepEqual({ ...today.steps }, { s0: 2, s1: 2, s2: 1, s3: 1, s4: 1 });
  assert.deepEqual(today.scroll.map((row) => ({ ...row })), [{ depth: 25, n: 1 }]);
  assert.equal((await loadSiteTraffic(db, "7", now)).totals.visitors, 3);
  assert.equal((await loadSiteTraffic(db, "30", now)).totals.visitors, 3);
  const html = renderSiteTraffic(today, "today", "/ops/b/test");
  assert.match(html, /traffic=today#site-traffic" aria-current="true"/);
  assert.match(html, /&lt;Dental&gt;/);
  assert.match(html, /Homepage funnel/);
  assert.match(html, /<th scope="row">100%<\/th><td>0<\/td>/);
  const summary = await siteTrafficTotals(db, "2026-11-29 05:00:00", "2026-11-30 05:00:00");
  assert.equal(eveningSummaryText({ site: summary }), "Site: 2 visitors, 2 page views, 2 form starts, 1 submits (today)");
  assert.equal(eveningSummaryText(), "Nothing new today.");
  raw.close();
});
