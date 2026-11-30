import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import worker from "../src/index.js";
import { handleOps } from "../src/board.js";
import { runDeepSearch } from "../src/deep-search.js";
import { COMPLIANCE_PREFIX, countReady, footerText } from "../src/digest.js";
import { fillQueue, matchFormReply, metaSet, outboxTick, scheduleFollowups } from "../src/outbox.js";
import { approveForm, claimForm, dispatchForm, formActivityLine, reportForm } from "../src/forms.js";
import { formSiteKey } from "../src/form-sites.js";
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
        execute() { return /^\s*SELECT\b/i.test(sql) ? { results: stmt.all(...args) } : { meta: stmt.run(...args) }; },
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
  function prospect(name, { auto = 0, form = 0, hidden = 0, status = "checked", website, category = "retail",
    domain = name.toLowerCase().replaceAll(" ", "-") + ".test" } = {}) {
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
  function form(name, { website, finalHost } = {}) {
    const pid = prospect(name, { status: "digested", form: 1, website, domain: website && new URL(website).hostname });
    const site = finalHost || name.toLowerCase().replaceAll(" ", "-") + ".test";
    const url = "https://" + site + "/contact";
    if (finalHost) sqlite.prepare("UPDATE checks SET final_url = ? WHERE prospect_id = ?").run("https://" + finalHost, pid);
    const oid = outreach(pid, { auto: "form", url });
    sqlite.prepare("UPDATE prospects SET c_route = 'form' WHERE id = ?").run(pid);
    const { lastInsertRowid: id } = sqlite.prepare("INSERT INTO form_jobs (prospect_id, outreach_id, form_url, site_key, form_site_key) VALUES (?, ?, ?, ?, ?)")
      .run(pid, oid, url, formSiteKey(website || url), formSiteKey(url));
    return { pid, oid, id, site, url };
  }
  async function connect() {
    await metaSet(DB, "agent_url", "http://localhost:8099");
    await metaSet(DB, "agent_token", "fixture-token");
  }
  async function board(path = "", method = "GET", body = {}) {
    return handleOps(new Request("https://example.test" + await boardPath(env) + path, {
      method, ...(method === "POST" ? { headers: { "content-type": "application/json" }, body: JSON.stringify(body) } : {}),
    }), env);
  }
  const row = (sql, ...args) => sqlite.prepare(sql).get(...args);
  return { env, sqlite, messages, prospect, outreach, form, connect, board, row };
}

test("0019 adds the contact route schema and form mode guards", (t) => {
  const { sqlite } = fixture(t);
  const names = (table) => sqlite.prepare("PRAGMA table_info(" + table + ")").all().map(({ name }) => name);
  assert.deepEqual(names("prospects").slice(-2), ["c_route", "c_email_source"]);
  assert.deepEqual(names("form_jobs").slice(4, 7), ["site_key", "form_site_key", "claim_token"]);
  assert.ok(names("deep_search").includes("sources_tried"));
  assert.deepEqual(sqlite.prepare("SELECT name FROM sqlite_schema WHERE type = 'trigger' AND name LIKE 'forms_stop_%' ORDER BY name")
    .all().map(({ name }) => name), ["forms_stop_delete", "forms_stop_insert", "forms_stop_update"]);
});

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
    assert.equal(job.site_key, formSiteKey(job.form_url));
    assert.equal(job.form_site_key, job.site_key);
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

test("deep search keeps prospect statuses, parks only the latest draft, and makes found drafts queueable", async (t) => {
  const { env, prospect, outreach, row, connect, sqlite } = fixture(t);
  const found = prospect("Find Shop", { status: "digested", form: 1 });
  const oid = outreach(found);
  const misses = ["First Miss", "Second Miss"].map((name) => prospect(name));
  const digestedMiss = prospect("Third Miss", { status: "digested" });
  const older = outreach(digestedMiss, { auto: "cancelled" });
  const latest = outreach(digestedMiss);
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
  assert.throws(() => sqlite.prepare("UPDATE prospects SET status = 'parked' WHERE id = ?").run(found), /CHECK constraint/);
  for (const id of [...misses, digestedMiss]) {
    const result = row("SELECT state, tries, sources_tried FROM deep_search WHERE prospect_id = ?", id);
    assert.equal(result.state, "none");
    assert.equal(result.tries, 1);
    assert.ok(JSON.parse(result.sources_tried).some((url) => url.endsWith("/robots.txt")));
    assert.deepEqual({ ...row("SELECT status, c_route FROM prospects WHERE id = ?", id) },
      { status: id === digestedMiss ? "digested" : "checked", c_route: "none" });
  }
  assert.equal(row("SELECT auto_state FROM outreach WHERE id = ?", latest).auto_state, "parked");
  assert.equal(row("SELECT auto_state FROM outreach WHERE id = ?", older).auto_state, "cancelled");
  await routeContacts(env, { now: MONDAY });
  assert.equal(row("SELECT COUNT(*) AS n FROM deep_search WHERE state = 'none'").n, 3);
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

test("robots errors queue retries six hours apart and park only after three failures", async (t) => {
  const { env, prospect, outreach, row } = fixture(t);
  const id = prospect("Robots Error", { status: "digested" });
  const oid = outreach(id);
  await routeContacts(env, { now: MONDAY });
  const hits = [];
  const fetchImpl = async (url) => {
    hits.push(url);
    if (hits.length === 1) return new Response(null, { status: 503 });
    if (hits.length === 2) throw new DOMException("Timed out", "TimeoutError");
    throw new TypeError("Network error");
  };
  const tick = (offset) => runDeepSearch(env, { now: new Date(MONDAY.getTime() + offset * 60_000), fetchImpl });
  for (let attempt = 1; attempt <= 3; attempt++) {
    const at = (attempt - 1) * 360;
    await Promise.all([tick(at), tick(at)]);
    assert.deepEqual({ ...row("SELECT state, tries FROM deep_search WHERE prospect_id = ?", id) },
      { state: attempt < 3 ? "queued" : "none", tries: attempt });
    assert.equal(row("SELECT c_route FROM prospects WHERE id = ?", id).c_route, attempt < 3 ? "deep" : "none");
    assert.equal(row("SELECT auto_state FROM outreach WHERE id = ?", oid).auto_state, attempt < 3 ? null : "parked");
    await tick(at + 359);
    assert.equal(hits.length, attempt);
  }
  assert.deepEqual(hits, Array(3).fill("https://robots-error.test/robots.txt"));
});

test("Need you shows held emails only and Today shows contact route counts", async (t) => {
  const { board, connect, prospect, outreach, sqlite } = fixture(t);
  await connect();
  outreach(prospect("Held Shop", { status: "digested" }), { auto: "held", email: "info@held-shop.test" });
  outreach(prospect("Form Shop", { status: "digested" }), { auto: "form" });
  const parked = prospect("Parked Shop", { status: "digested" });
  outreach(parked, { auto: "held" });
  outreach(parked, { auto: "parked" });
  const noRoute = prospect("No Route Shop", { status: "digested" });
  outreach(noRoute, { auto: "queued", email: "info@no-route-shop.test" });
  const checked = prospect("Checked Without Route");
  const waiting = prospect("Waiting Shop");
  outreach(prospect("Old No Email", { status: "digested" }));
  sqlite.exec(`UPDATE prospects SET c_route = 'none' WHERE id IN (${checked}, ${noRoute});
    INSERT INTO form_jobs (prospect_id, form_url) VALUES (2, 'https://form-shop.test/contact'), (${parked}, 'https://parked-shop.test/contact');
    INSERT INTO deep_search (prospect_id, state) VALUES (${checked}, 'none'), (${parked}, 'queued'), (${noRoute}, 'found'), (${waiting}, 'queued');`);
  const response = await board();
  assert.equal(response.status, 200);
  const html = await response.text();
  const needYou = html.slice(html.indexOf('id="panel-need-you"'), html.indexOf('id="panel-replies"'));
  assert.match(needYou, /Held Shop/);
  assert.doesNotMatch(needYou, /Form Shop|Parked Shop|Old No Email/);
  assert.doesNotMatch(html, /Parked Shop|No Route Shop|Checked Without Route/);
  assert.match(html, /<strong>0<\/strong> queued.*<strong>1<\/strong> held for you/);
  assert.match(html, /1 more checked prospect and 0 partners/);
  assert.match(html, /Forms: 1 queued, 0 sent · Deeper search: 1 waiting, 0 found/);
  assert.doesNotMatch(html, /\d no route/);
});

test("fillQueue skips a draft parked during its MX check", async (t) => {
  const { env, prospect, outreach, connect, row, sqlite } = fixture(t);
  const id = prospect("Parked During Fill", { status: "digested" });
  const oid = outreach(id, { email: "info@parked-during-fill.test" });
  await connect();
  const original = globalThis.fetch;
  t.after(() => { globalThis.fetch = original; });
  globalThis.fetch = async (value) => {
    assert.equal(new URL(value).searchParams.get("name"), "parked-during-fill.test");
    sqlite.prepare("UPDATE outreach SET auto_state = 'parked' WHERE id = ?").run(oid);
    return Response.json({ Answer: [{ type: 15, data: "10 mx.parked-during-fill.test." }] });
  };
  assert.equal((await fillQueue(env, { now: MONDAY })).queued, 0);
  assert.equal(row("SELECT auto_state FROM outreach WHERE id = ?", oid).auto_state, "parked");
  assert.equal(row("SELECT COUNT(*) AS n FROM events WHERE prospect_id = ?", id).n, 0);
});

test("Get more, fillQueue and the weekday digest exclude no-route and parked prospects", async (t) => {
  const { env, messages, board, connect, prospect, outreach, row, sqlite } = fixture(t);
  const noEmail = prospect("No Email");
  const checkedNone = prospect("Checked None", { auto: 1 });
  const draftNone = prospect("Draft None", { status: "digested" });
  const parked = prospect("Draft Parked", { status: "digested" });
  const draft = outreach(draftNone, { email: "info@draft-none.test" });
  const parkedDraft = outreach(parked, { auto: "parked", email: "info@draft-parked.test" });
  sqlite.prepare("UPDATE prospects SET c_route = 'none' WHERE id IN (?, ?)").run(checkedNone, draftNone);
  assert.equal(await countReady(env.DB), 0);
  await connect();
  const response = await board("/more", "POST");
  assert.deepEqual(await response.json(), { ok: true, added: 0, queued: 0, message: "0 more queued." });
  assert.equal(row("SELECT COUNT(*) AS n FROM outreach").n, 2);
  prospect("Usable Email", { auto: 1 });
  assert.deepEqual(await (await board("/more", "POST")).json(), { ok: true, added: 1, queued: 1, message: "1 more queued." });
  await worker.scheduled({ cron: "0 13 * * MON-FRI" }, env);
  assert.equal(messages.length, 1);
  assert.equal(row("SELECT COUNT(*) AS n FROM outreach").n, 3);
  assert.equal(row("SELECT status FROM prospects WHERE id = ?", noEmail).status, "checked");

  await metaSet(env.DB, "auto_paused", "1");
  assert.equal((await (await board("/more", "POST")).json()).added, 1);
  assert.equal(row("SELECT status FROM prospects WHERE id = ?", noEmail).status, "digested");
  const digest = prospect("Digest While Paused");
  await worker.scheduled({ cron: "0 13 * * MON-FRI" }, env);
  assert.equal(messages.length, 2);
  assert.equal(row("SELECT status FROM prospects WHERE id = ?", digest).status, "digested");
  assert.equal(row("SELECT status FROM prospects WHERE id = ?", checkedNone).status, "checked");
  assert.equal(row("SELECT auto_state FROM outreach WHERE id = ?", draft).auto_state, null);
  assert.equal(row("SELECT auto_state FROM outreach WHERE id = ?", parkedDraft).auto_state, "parked");
  assert.doesNotMatch(JSON.stringify(messages), /Checked None|Draft None|Draft Parked/);
});

const sendTime = (hhmm) => new Date("2026-11-30T" + hhmm + ":00Z");
const outcome = (id, state, reason = null) => ({ id, state, reason, fields: ["message"] });

test("forms claim only one due job and enforce token, weekdays, Eastern hours, pause, and the dry-run cap", async (t) => {
  const { env, sqlite, row, form, connect, board } = fixture(t);
  await connect();
  const first = form("First Form"), second = form("Second Form");
  sqlite.prepare("UPDATE outreach SET link_code = 'abc234' WHERE id = ?").run(first.oid);
  sqlite.prepare("UPDATE form_jobs SET run_at = '2026-11-30 14:30:00' WHERE id = ?").run(first.id);
  sqlite.prepare("UPDATE form_jobs SET run_at = '2026-11-30 14:31:00' WHERE id = ?").run(second.id);
  assert.equal((await board("/forms/claim", "POST")).status, 404);
  assert.equal((await board("/forms/report", "POST")).status, 404);
  assert.equal((await board("/forms/claim")).status, 405);
  assert.equal(await claimForm(env, sendTime("14:29")), null);
  assert.equal(await claimForm(env, sendTime("20:30")), null);
  assert.equal(await claimForm(env, new Date("2026-12-05T15:00:00Z")), null);

  const request = async (sub, body, token = null) => handleOps(new Request("https://example.test" + await boardPath(env) + sub, {
    method: "POST", body: JSON.stringify(body),
    headers: { "content-type": "application/json", ...(token ? { authorization: "Bearer " + token } : {}) },
  }), env);
  assert.equal((await request("/forms/claim", {}, "wrong-token")).status, 404);
  assert.equal((await request("/forms", { action: "pause" })).status, 200);
  assert.match(await (await board()).text(), /Resume forms/);
  assert.equal(await claimForm(env, sendTime("14:30")), null);
  assert.equal((await request("/forms", { action: "resume" })).status, 200);
  assert.match(await (await board()).text(), /Pause forms/);
  assert.equal(row("SELECT value FROM meta WHERE key = 'forms_live'"), undefined);

  const claims = await Promise.all([claimForm(env, sendTime("14:30")), claimForm(env, sendTime("14:30"))]);
  const job = claims.find(Boolean);
  assert.equal(claims.filter(Boolean).length, 1);
  assert.equal(job.id, first.id);
  assert.equal(job.dryRun, true);
  assert.deepEqual(job.sender, { name: "Mario Barillas", company: "Mobius Integration",
    email: "mario@mobiusintegration.com", phone: "(813) 798-9191", website: "https://mobiusintegration.com" });
  assert.match(job.message, /mobiusintegration\.com\/r\/abc234/);
  assert.match(job.message, /mario@mobiusintegration\.com/);
  assert.match(job.message, /Reply 'no' and I won't reach out again/);
  assert.doesNotMatch(job.message, /mailing address|marketing email/);
  const details = { id: first.id, host: first.site, claimToken: job.claimToken };
  assert.equal((await request("/forms/report", { ...outcome(first.id, "submitted"), claimToken: job.claimToken }, "fixture-token")).status, 409);
  assert.equal((await request("/forms/authorize", details, "fixture-token")).status, 404);
  assert.equal((await request("/forms/approve", details, "fixture-token")).status, 409);
  assert.equal((await request("/forms/dispatch", details, "fixture-token")).status, 409);
  assert.equal((await request("/forms/dispatch", details, "wrong-token")).status, 404);
  assert.equal(await reportForm(env, outcome(first.id, "dry_run"), sendTime("14:30")), true);
  assert.equal(await reportForm(env, outcome(first.id, "dry_run"), sendTime("14:30")), true);
  assert.equal(row("SELECT status FROM prospects WHERE id = ?", first.pid).status, "digested");
  assert.equal(row("SELECT founder_status FROM outreach WHERE id = ?", first.oid).founder_status, "drafted");
  assert.equal(row("SELECT fields FROM form_jobs WHERE id = ?", first.id).fields, '["message"]');
  assert.equal(await claimForm({ ...env, FORMS_DAILY_CAP: "1" }, sendTime("14:31")), null);
  const forcedEnv = { ...env, FORMS_DRY_RUN: "1" };
  await metaSet(env.DB, "forms_live", "1");
  assert.equal((await claimForm(forcedEnv, sendTime("14:31"))).dryRun, true);
});

test("a report routes all stop outcomes to deeper search without recording a send", async (t) => {
  const { env, row, sqlite, form } = fixture(t);
  const bad = form("Moved");
  sqlite.prepare("UPDATE form_jobs SET form_url = 'https://unrelated.test/contact' WHERE id = ?").run(bad.id);
  assert.equal(await claimForm(env, sendTime("14:30")), null);
  assert.equal(row("SELECT why FROM deep_search WHERE prospect_id = ?", bad.pid).why, "policy");
  const states = [
    ["blocked_captcha", "hCaptcha", "captcha"], ["blocked_fields", "unsupported required fields", "fields"],
    ["blocked_policy", "robots disallows path", "policy"], ["failed", "page error", "failed"],
  ];
  for (const [state, reason, why] of states) {
    const task = form(why);
    assert.equal((await claimForm(env, sendTime("15:00"))).id, task.id);
    assert.equal(await reportForm(env, { ...outcome(task.id, state, reason), fields: ["private@fixture.test"] }, sendTime("15:00")), false);
    assert.equal(await reportForm(env, outcome(task.id, state, reason), sendTime("15:00")), true);
    assert.equal(await reportForm(env, outcome(task.id, state, reason), sendTime("15:00")), true);
    assert.equal(row("SELECT why FROM deep_search WHERE prospect_id = ?", task.pid).why, why);
    assert.equal(row("SELECT sent_at FROM outreach WHERE id = ?", task.oid).sent_at, null);
  }
  assert.match(await formActivityLine(env.DB, "2026-11-30 00:00:00", "2026-12-01 00:00:00"), /0 sent, 0 dry runs, 1 stopped at a bot check/);
  assert.equal(await formActivityLine(env.DB, "2026-12-01 00:00:00", "2026-12-02 00:00:00"), "");
});

const liveDetails = (row, job, platform = null) => ({
  id: job.id, host: job.site, platform, claimToken: row("SELECT claim_token FROM form_jobs WHERE id = ?", job.id).claim_token,
});

test("pausing or clearing live mode revokes approval, and dispatch serializes with both controls", async (t) => {
  const { env, row, form, board } = fixture(t);
  await metaSet(env.DB, "forms_live", "1");
  const job = form("Mode Check");
  const now = sendTime("14:30");

  for (const [key, stop, resume] of [["forms_paused", "1", null], ["forms_live", "0", "1"], ["forms_live", null, "1"]]) {
    await claimForm(env, now);
    const revoked = liveDetails(row, job);
    assert.equal(await approveForm(env, revoked, now), true);
    await metaSet(env.DB, key, stop);
    assert.equal(row("SELECT state FROM form_jobs WHERE id = ?", job.id).state, "queued");
    assert.equal(await dispatchForm(env, revoked, now), false);
    await metaSet(env.DB, key, resume);
    assert.equal((await claimForm(env, now)).id, job.id);
    assert.equal(await dispatchForm(env, revoked, now), false);
    assert.equal(await reportForm(env, { ...outcome(job.id, "queued"), claimToken: revoked.claimToken }, now), true);
    assert.equal(row("SELECT reason FROM form_jobs WHERE id = ?", job.id).reason, "live_claim");
    const current = liveDetails(row, job);
    await metaSet(env.DB, key, stop);
    assert.equal(await approveForm(env, current, now), false);
    await metaSet(env.DB, key, resume);
  }

  await claimForm(env, now);
  const details = liveDetails(row, job);
  assert.equal(await approveForm(env, details, now), true);
  assert.deepEqual((await Promise.all([dispatchForm(env, details, now), dispatchForm(env, details, now)])).sort(), [false, true]);
  await assert.rejects(metaSet(env.DB, "forms_live", null), /Form dispatch in progress/);
  const pause = () => board("/forms", "POST", { action: "pause" });
  assert.equal((await pause()).status, 409);
  assert.equal(row("SELECT value FROM meta WHERE key = 'forms_paused'"), undefined);
  assert.equal(row("SELECT sent_at FROM outreach WHERE id = ?", job.oid).sent_at, null);
  assert.equal(await reportForm(env, { ...outcome(job.id, "unconfirmed"), claimToken: details.claimToken }, now), true);
  assert.equal((await pause()).status, 200);
  await metaSet(env.DB, "forms_live", null);
});

test("business site keys block duplicate forms across prospects after an intervening dispatch", async (t) => {
  const { env, row, sqlite, form, prospect, outreach } = fixture(t);
  await metaSet(env.DB, "forms_live", "1");
  const first = form("First Record", { website: "https://www.business.co.uk", finalHost: "contact.business.co.uk" });
  const other = form("Unrelated");
  const duplicate = form("Second Record", { website: "https://staff.business.co.uk", finalHost: "contact.business.co.uk" });
  assert.equal(first.url, duplicate.url);
  assert.deepEqual({ ...row("SELECT site_key, form_site_key FROM form_jobs WHERE id = ?", first.id) },
    { site_key: "business.co.uk", form_site_key: "business.co.uk" });
  assert.equal(formSiteKey("https://form.tenant.github.io"), "tenant.github.io");
  assert.equal(formSiteKey("https://www.city.kawasaki.jp."), "city.kawasaki.jp");
  for (const [job, at] of [[first, "14:30"], [other, "14:46"]]) {
    const now = sendTime(at);
    assert.equal((await claimForm(env, now)).id, job.id);
    const details = liveDetails(row, job);
    assert.equal(await approveForm(env, details, now), true);
    assert.equal(await dispatchForm(env, details, now), true);
    if (job === first) {
      const late = prospect("During Dispatch", { form: 1, domain: "contact.business.co.uk", website: "https://contact.business.co.uk" });
      await routeContacts(env, { now });
      assert.equal(row("SELECT id FROM form_jobs WHERE prospect_id = ?", late), undefined);
    }
    assert.equal(await reportForm(env, outcome(job.id, job === first ? "unconfirmed" : "submitted"), now), true);
  }
  const now = sendTime("15:02");
  assert.equal(await claimForm(env, now), null);
  sqlite.prepare("UPDATE form_jobs SET state = 'claimed', claim_token = ?, claimed_at = '2026-11-30 15:02:00', reason = 'live_claim' WHERE id = ?")
    .run(crypto.randomUUID(), duplicate.id);
  assert.equal(await approveForm(env, liveDetails(row, duplicate), now), false);

  const suppressed = form("Suppressed Before Claim", { website: "https://shop.blocked.test", finalHost: "shop.blocked.test" });
  sqlite.exec("INSERT INTO suppression (value) VALUES ('BLOCKED.test.')");
  assert.equal(await claimForm(env, now), null);
  assert.equal(row("SELECT state FROM form_jobs WHERE id = ?", suppressed.id).state, "queued");
  const late = prospect("Late Form", { status: "digested", form: 1, domain: "business.co.uk", website: "https://www.business.co.uk" });
  const optedOut = prospect("Suppressed Before Queue", { status: "digested", form: 1, domain: "other.blocked.test", website: "https://other.blocked.test" });
  outreach(late, { url: "https://www.business.co.uk/contact" });
  outreach(optedOut, { url: "https://other.blocked.test/contact" });
  await routeContacts(env, { now });
  assert.equal(row("SELECT id FROM form_jobs WHERE prospect_id = ?", late), undefined);
  assert.equal(row("SELECT id FROM form_jobs WHERE prospect_id = ?", optedOut), undefined);

  const beforeDispatch = form("Suppressed After Approval", { website: "https://shop.opt-out.test", finalHost: "shop.opt-out.test" });
  assert.equal((await claimForm(env, now)).id, beforeDispatch.id);
  const details = liveDetails(row, beforeDispatch);
  assert.equal(await approveForm(env, details, now), true);
  sqlite.exec("INSERT INTO suppression (value) VALUES ('opt-out.test')");
  assert.equal(await dispatchForm(env, details, now), false);
  assert.equal(row("SELECT state FROM form_jobs WHERE id = ?", beforeDispatch.id).state, "queued");
});

test("live authorizations enforce spacing, platform rotation, pauses, terminal states and no follow-ups", async (t) => {
  const { env, row, sqlite, form } = fixture(t);
  const first = form("Live First"), second = form("Rotated"), third = form("Different");
  await metaSet(env.DB, "forms_live", "1");
  assert.equal((await claimForm(env, sendTime("14:30"))).dryRun, false);
  const allow = async (job, platform, at) => {
    const details = liveDetails(row, job, platform);
    return await approveForm(env, details, sendTime(at)) && await dispatchForm(env, details, sendTime(at));
  };
  assert.deepEqual(await Promise.all([allow(first, "wix", "14:30"), allow(first, "wix", "14:30")]).then((values) => values.sort()), [false, true]);
  assert.equal(await reportForm(env, outcome(first.id, "submitted"), sendTime("14:31")), true);
  assert.equal(await claimForm(env, sendTime("14:45")), null);
  assert.equal((await claimForm(env, sendTime("14:46"))).id, second.id);
  assert.equal(await allow(second, "wix", "14:46"), false);
  assert.equal((await claimForm(env, sendTime("14:46"))).id, third.id);
  await metaSet(env.DB, "forms_paused", "1");
  assert.equal(await allow(third, "webflow", "14:46"), false);
  await metaSet(env.DB, "forms_paused", null);
  assert.equal((await claimForm(env, sendTime("15:01"))).id, second.id);
  assert.equal(await allow(second, "wix", "15:01"), false);
  assert.equal((await claimForm(env, sendTime("15:01"))).id, third.id);
  assert.equal(await allow(third, "webflow", "15:01"), true);
  assert.equal(await reportForm(env, outcome(third.id, "unconfirmed"), sendTime("15:02")), true);
  assert.equal((await claimForm(env, sendTime("15:17"))).id, second.id);
  sqlite.prepare("INSERT INTO suppression (value) VALUES (?)").run(second.site);
  assert.equal(await allow(second, "wix", "15:17"), false);
  for (const job of [first, third]) {
    assert.equal(row("SELECT status FROM prospects WHERE id = ?", job.pid).status, "sent");
    assert.deepEqual({ ...row("SELECT sent_via, founder_status, no_followups FROM outreach WHERE id = ?", job.oid) },
      { sent_via: "form", founder_status: "sent", no_followups: 1 });
  }
  sqlite.prepare("UPDATE outreach SET no_followups = 0, contact_email = 'fixture@example.test' WHERE id = ?").run(first.oid);
  sqlite.prepare("INSERT INTO touches (prospect_id, outreach_id, n, state, due_at, sent_at) VALUES (?, ?, 1, 'sent', '2026-11-30 00:00:00', '2026-11-30 00:00:00')").run(third.pid, third.oid);
  sqlite.prepare("UPDATE outreach SET no_followups = 0 WHERE id = ?").run(third.oid);
  assert.equal(await scheduleFollowups(env, new Date("2026-12-08T14:30:00Z")), 0);
});

test("lost live reports become unconfirmed without making the same business eligible again", async (t) => {
  const { env, row, form } = fixture(t);
  await metaSet(env.DB, "forms_live", "1");
  const task = form("Interrupted");
  await claimForm(env, sendTime("14:30"));
  const details = liveDetails(row, task);
  assert.equal(await approveForm(env, details, sendTime("14:30")), true);
  assert.equal(await dispatchForm(env, details, sendTime("14:30")), true);
  assert.equal(await claimForm(env, sendTime("14:41")), null);
  assert.equal(row("SELECT state FROM form_jobs WHERE id = ?", task.id).state, "unconfirmed");
  assert.equal(await claimForm(env, sendTime("15:10")), null);
});

test("form replies match the sender's business domain or personal link and a bare no suppresses the domain", async (t) => {
  const { env, row, sqlite, form, connect } = fixture(t);
  const job = form("Reply Form");
  await connect();
  await metaSet(env.DB, "auto_paused", "1");
  sqlite.prepare("UPDATE prospects SET status = 'sent' WHERE id = ?").run(job.pid);
  sqlite.prepare("UPDATE outreach SET founder_status = 'sent', sent_via = 'form', sent_at = ?, link_code = 'abc234' WHERE id = ?").run("2026-11-30 14:35:00", job.oid);
  assert.equal((await matchFormReply(env.DB, "person@mailer." + job.site, null)).prospectId, job.pid);
  assert.equal((await matchFormReply(env.DB, "person@unrelated.test", "abc234")).prospectId, job.pid);
  assert.equal(await matchFormReply(env.DB, "person@not-" + job.site, null), undefined);
  const original = globalThis.fetch;
  t.after(() => { globalThis.fetch = original; });
  globalThis.fetch = async (_url, request) => {
    const payload = JSON.parse(request.body);
    assert.equal(payload.action, "poll");
    assert.equal(payload.watchForms[0].domain, job.site);
    return Response.json({ ok: true, events: [{ type: "reply", id: "form-reply", from: "person@unrelated.test", form_code: "abc234", text: "No.", subject: "Re: hello" }] });
  };
  await outboxTick(env, { now: sendTime("14:40") });
  assert.equal(row("SELECT status FROM prospects WHERE id = ?", job.pid).status, "suppressed");
  assert.ok(row("SELECT value FROM suppression WHERE value = ?", job.site));
});
