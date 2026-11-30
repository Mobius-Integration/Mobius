import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import worker from "../src/index.js";
import { handleOps } from "../src/board.js";
import { runDeepSearch } from "../src/deep-search.js";
import { COMPLIANCE_PREFIX, footerText } from "../src/digest.js";
import { fillQueue, metaSet } from "../src/outbox.js";
import { routeContacts, sendToDeepSearch } from "../src/routes.js";
import { boardPath } from "../src/tokens.js";

const MONDAY = new Date("2026-11-30T13:00:00Z");

function fixture(t) {
  const sqlite = new DatabaseSync(":memory:");
  t.after(() => sqlite.close());
  const migrations = new URL("../migrations/", import.meta.url);
  for (const file of readdirSync(migrations).sort()) sqlite.exec(readFileSync(new URL(file, migrations), "utf8"));
  const DB = {
    prepare(sql) {
      const stmt = sqlite.prepare(sql);
      let args = [];
      return {
        bind(...values) { args = values; return this; },
        first() { return stmt.get(...args); },
        async all() { return this.execute(); },
        execute() { return { results: stmt.all(...args) }; },
        run() { return { meta: stmt.run(...args) }; },
      };
    },
    batch(stmts) {
      sqlite.exec("BEGIN");
      try {
        const res = stmts.map((stmt) => stmt.execute());
        sqlite.exec("COMMIT");
        return res;
      } catch (e) {
        sqlite.exec("ROLLBACK");
        throw e;
      }
    },
  };
  const messages = [];
  const env = {
    DB, AGENT_ALLOW_LOCAL: "true", ACTION_KEY: "fixture-only-action-key-with-32-characters",
    FOUNDER_TO: "owner@example.test", FROM_ADDRESS: "board@example.test",
    MAILER: { async send(message) { messages.push(message); } },
  };
  function prospect(name, { auto = 0, form = 0, hidden = 0, status = "checked", website, category = "retail" } = {}) {
    const domain = name.toLowerCase().replaceAll(" ", "-") + ".test";
    const site = website || "https://" + domain;
    const { lastInsertRowid: id } = sqlite.prepare(`INSERT INTO prospects
      (osm_key, domain, website, name, category, status, score, c_checked_at, c_auto, c_email, c_form, c_url, c_hidden)
      VALUES (?, ?, ?, ?, ?, ?, 80, datetime('now'), ?, ?, ?, ?, ?)`)
      .run(name, domain, site, name, category, status, auto, auto ? "info@" + domain : null, form, form ? site + "/contact" : null, hidden);
    sqlite.prepare("INSERT INTO checks (prospect_id, ok, final_url, issues_json, good_json, imgs_total, viewport) VALUES (?, 1, ?, '[]', '[]', 1, 1)").run(id, site);
    return id;
  }
  function outreach(id, { auto = null, email = null, url = null } = {}) {
    return sqlite.prepare(`INSERT INTO outreach (prospect_id, digest_date, draft_subject, draft_body, auto_state, contact_email, contact_url, contact_form)
      VALUES (?, date('now'), 'Saved draft', ?, ?, ?, ?, ?)`)
      .run(id, "Existing body\n\n" + footerText(env), auto, email, url, url ? 1 : 0).lastInsertRowid;
  }
  async function connect() {
    await metaSet(DB, "agent_url", "http://localhost:8099");
    await metaSet(DB, "agent_token", "fixture-token");
  }
  async function board(path = "", method = "GET") {
    return handleOps(new Request("https://example.test" + await boardPath(env) + path, {
      method, ...(method === "POST" ? { headers: { "content-type": "application/json" }, body: "{}" } : {}),
    }), env);
  }
  const row = (sql, ...args) => sqlite.prepare(sql).get(...args);
  return { env, sqlite, messages, prospect, outreach, connect, board, row };
}

test("route selection preserves usable email and queues only plausible, unsuppressed contacts", async (t) => {
  const { env, sqlite, prospect, outreach, row } = fixture(t);
  const own = prospect("Own Email", { auto: 1, form: 1 });
  const form = prospect("Form", { form: 1 });
  const deep = prospect("No Form");
  const hidden = prospect("Hidden", { form: 1, hidden: 1 });
  const legacy = prospect("Legacy Form", { status: "digested" });
  const existing = outreach(legacy, { url: "https://legacy-form.test/contact" });
  sqlite.prepare("UPDATE prospects SET c_checked_at = NULL, c_form = NULL WHERE id = ?").run(legacy);
  const offsite = prospect("Offsite", { website: "https://other.test" });
  const suppressed = prospect("Suppressed");
  sqlite.exec("INSERT INTO suppression (value) VALUES ('suppressed.test')");
  const restaurant = prospect("Restaurant", { category: "restaurants", form: 1 });
  const now = new Date("2026-11-24T13:00:00Z");
  await Promise.all([routeContacts(env, { now }), routeContacts(env, { now })]);
  await routeContacts(env, { now });

  const route = (id) => row("SELECT c_route FROM prospects WHERE id = ?", id).c_route;
  for (const id of [own, offsite, suppressed, restaurant]) assert.equal(route(id), null);
  for (const id of [form, legacy]) {
    assert.equal(route(id), "form");
    const job = row("SELECT * FROM form_jobs WHERE prospect_id = ?", id);
    assert.equal(job.state, "queued");
    const draft = row("SELECT * FROM outreach WHERE id = ?", job.outreach_id);
    assert.equal(draft.auto_state, "form");
    assert.ok(!draft.draft_body.includes(COMPLIANCE_PREFIX));
    assert.equal(row("SELECT COUNT(*) AS n FROM outreach WHERE prospect_id = ?", id).n, 1);
  }
  assert.equal(row("SELECT outreach_id FROM form_jobs WHERE prospect_id = ?", legacy).outreach_id, existing);
  assert.equal(row("SELECT COUNT(*) AS n FROM form_jobs").n, 2);
  for (const id of [deep, hidden]) {
    assert.equal(route(id), "deep");
    assert.equal(row("SELECT why FROM deep_search WHERE prospect_id = ?", id).why, "no_form");
  }
  await sendToDeepSearch(env.DB, legacy, "captcha");
  assert.equal(route(legacy), "deep");
  assert.equal(row("SELECT why FROM deep_search WHERE prospect_id = ?", legacy).why, "captcha");
});

test("deep search finalizes three jobs per tick and fillQueue adopts a found draft", async (t) => {
  const { env, prospect, outreach, row, connect } = fixture(t);
  const found = prospect("Find Shop", { status: "digested", form: 1 });
  const oid = outreach(found);
  const misses = ["First Miss", "Second Miss", "Third Miss"].map((name) => prospect(name));
  await routeContacts(env, { now: MONDAY });
  await sendToDeepSearch(env.DB, found, "fields");

  const fetchImpl = async (value) => {
    const url = new URL(value);
    if (url.hostname === "cloudflare-dns.com") return Response.json({ Answer: [{ type: 15, data: "10 mx.find-shop.test." }] });
    if (url.pathname !== "/") return new Response(null, { status: 404 });
    const email = url.hostname === "find-shop.test" ? "info@find-shop.test" : "";
    return new Response("<p>" + email + "</p>", { headers: { "content-type": "text/html" } });
  };
  const mayFind = () => runDeepSearch(env, { now: MONDAY, fetchImpl });
  await mayFind();
  assert.equal(row("SELECT COUNT(*) AS n FROM deep_search WHERE tries = 1").n, 3);
  await mayFind();
  await mayFind();
  for (const id of misses) {
    const result = row("SELECT state, tries, sources_tried FROM deep_search WHERE prospect_id = ?", id);
    assert.equal(result.state, "none");
    assert.equal(result.tries, 1);
    assert.ok(JSON.parse(result.sources_tried).some((url) => url.endsWith("/robots.txt")));
    assert.deepEqual({ ...row("SELECT status, c_route FROM prospects WHERE id = ?", id) }, { status: "parked", c_route: "none" });
  }
  assert.deepEqual({ ...row("SELECT status, c_route, c_auto, c_email_source FROM prospects WHERE id = ?", found) },
    { status: "digested", c_route: "email", c_auto: 1, c_email_source: "site-deep" });
  assert.equal(row("SELECT found_source FROM deep_search WHERE prospect_id = ?", found).found_source, "https://find-shop.test/");
  assert.ok(row("SELECT draft_body FROM outreach WHERE id = ?", oid).draft_body.includes(COMPLIANCE_PREFIX));
  await connect();
  const original = globalThis.fetch;
  t.after(() => { globalThis.fetch = original; });
  globalThis.fetch = fetchImpl;
  await fillQueue(env, { now: MONDAY });
  assert.equal(row("SELECT auto_state FROM outreach WHERE id = ?", oid).auto_state, "queued");
  assert.equal(row("SELECT COUNT(*) AS n FROM outreach WHERE prospect_id = ?", found).n, 1);
});

test("Need you shows held emails only and Today shows contact route counts", async (t) => {
  const { board, connect, prospect, outreach, sqlite } = fixture(t);
  await connect();
  outreach(prospect("Held Shop", { status: "digested" }), { auto: "held", email: "info@held-shop.test" });
  outreach(prospect("Form Shop", { status: "digested" }), { auto: "form" });
  outreach(prospect("Parked Shop", { status: "parked" }), { auto: "held" });
  outreach(prospect("Old No Email", { status: "digested" }));
  sqlite.exec("INSERT INTO form_jobs (prospect_id, form_url) VALUES (2, 'https://form-shop.test/contact')");
  sqlite.exec("INSERT INTO deep_search (prospect_id, state) VALUES (3, 'none'), (4, 'queued')");
  const response = await board();
  assert.equal(response.status, 200);
  const html = await response.text();
  const needYou = html.slice(html.indexOf('id="panel-need-you"'), html.indexOf('id="panel-replies"'));
  assert.match(needYou, /Held Shop/);
  assert.doesNotMatch(needYou, /Form Shop|Parked Shop|Old No Email/);
  assert.match(html, /Forms: 1 queued, 0 sent · Deeper search: 1 waiting, 0 found, 1 no route/);
});

test("Get more and the weekday digest leave no-email prospects alone when auto-send is on", async (t) => {
  const { env, messages, board, connect, prospect, row } = fixture(t);
  const noEmail = prospect("No Email");
  await connect();
  const response = await board("/more", "POST");
  assert.deepEqual(await response.json(), { ok: true, added: 0, queued: 0, message: "0 more queued." });
  assert.equal(row("SELECT COUNT(*) AS n FROM outreach").n, 0);
  prospect("Usable Email", { auto: 1 });
  assert.deepEqual(await (await board("/more", "POST")).json(), { ok: true, added: 1, queued: 1, message: "1 more queued." });
  await worker.scheduled({ cron: "0 13 * * MON-FRI" }, env);
  assert.equal(messages.length, 1);
  assert.equal(row("SELECT COUNT(*) AS n FROM outreach").n, 1);
  assert.equal(row("SELECT status FROM prospects WHERE id = ?", noEmail).status, "checked");

  await metaSet(env.DB, "auto_paused", "1");
  assert.equal((await (await board("/more", "POST")).json()).added, 1);
  assert.equal(row("SELECT status FROM prospects WHERE id = ?", noEmail).status, "digested");
  const digest = prospect("Digest While Paused");
  await worker.scheduled({ cron: "0 13 * * MON-FRI" }, env);
  assert.equal(messages.length, 2);
  assert.equal(row("SELECT status FROM prospects WHERE id = ?", digest).status, "digested");
});
