import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { emailSendVerdict, freeMailMatchesBusiness, isTypoDomain, rankedEmails } from "../src/contacts.js";
import { autoState, autoSummary, isBounceRatePause, isPolicyBounce, metaSet, outboxTick, pauseAuto, resumeAuto, slowCap } from "../src/outbox.js";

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
    batch(stmts) { return stmts.map((s) => s.execute()); },
  };
  const env = { DB, AGENT_ALLOW_LOCAL: "true", FOUNDER_TO: "owner@example.test", FROM_ADDRESS: "board@example.test", MAILER: { async send() {} } };
  const row = (sql, ...args) => sqlite.prepare(sql).get(...args);
  return { env, sqlite, row };
}

test("a bounce pattern slows the day down instead of pausing", async (t) => {
  const { env, sqlite, row } = fixture(t);
  await metaSet(env.DB, "agent_url", "http://localhost:8099");
  await metaSet(env.DB, "agent_token", "fixture-token");
  const now = new Date("2026-11-30T15:00:00Z");
  const addProspect = (name, status) => sqlite.prepare(
    "INSERT INTO prospects (osm_key, domain, website, name, category, status, score) VALUES (?, ?, ?, ?, 'retail', ?, 80)",
  ).run(name, name + ".test", "https://" + name + ".test", name, status).lastInsertRowid;
  // Ten automatic emails already went out today; the poll reports that four of them bounced.
  for (let i = 0; i < 10; i++) {
    const pid = addProspect("sent" + i, "sent");
    sqlite.prepare(`INSERT INTO outreach (prospect_id, digest_date, draft_subject, draft_body, auto_state, contact_email, sent_to, sent_via, sent_at, founder_status)
      VALUES (?, '2026-11-30', 's', 'b', 'sent', ?, ?, 'auto', '2026-11-30 14:00:00', 'sent')`).run(pid, `owner@sent${i}.test`, `owner@sent${i}.test`);
  }
  const pid = addProspect("queued", "digested");
  const oid = sqlite.prepare(`INSERT INTO outreach (prospect_id, digest_date, draft_subject, draft_body, auto_state, send_at, contact_email)
    VALUES (?, '2026-11-30', 's', 'b', 'queued', '2026-11-30 14:30:00', 'info@queued.test')`).run(pid).lastInsertRowid;

  const actions = [];
  const original = globalThis.fetch;
  t.after(() => { globalThis.fetch = original; });
  globalThis.fetch = async (url, request) => {
    if (String(url).startsWith("http://localhost:8099")) {
      const payload = JSON.parse(request.body);
      actions.push(payload.action);
      if (payload.action === "poll") return Response.json({ ok: true, events: [3, 4, 5, 6].map((i) => ({ type: "bounce", id: "b" + i, to: `owner@sent${i}.test`, reason: "address not found" })) });
      return Response.json({ ok: true });
    }
    return new Response("<html><body>ok</body></html>", { headers: { "content-type": "text/html" } });
  };

  const res = await outboxTick(env, { now });
  assert.notEqual(res.skipped, "paused");
  assert.equal(row("SELECT value FROM meta WHERE key = 'auto_paused'"), undefined);
  assert.equal(row("SELECT value FROM meta WHERE key = 'auto_slow_until'").value, "2026-11-30");
  assert.deepEqual(actions, ["poll", "list_bounces", "trash_bounces"]); // the four logged bounces then leave the inbox
  assert.equal(row("SELECT auto_state FROM outreach WHERE id = ?", oid).auto_state, "queued");
});

// `total` automatic emails sent at `sentAt`, the first `bounced` of which already bounced, and a poll that reports `events`.
function bounceSetup(t, { sentAt, events, total = 10, bounced = 2 }) {
  const f = fixture(t);
  const { sqlite } = f;
  const addProspect = (name, status) => sqlite.prepare(
    "INSERT INTO prospects (osm_key, domain, website, name, category, status, score) VALUES (?, ?, ?, ?, 'retail', ?, 80)",
  ).run(name, name + ".test", "https://" + name + ".test", name, status).lastInsertRowid;
  const addSent = (i, at, bounced) => sqlite.prepare(`INSERT INTO outreach (prospect_id, digest_date, draft_subject, draft_body, auto_state, contact_email, sent_to, sent_via, sent_at, founder_status, bounced_at)
      VALUES (?, '2026-11-30', 's', 'b', 'sent', ?, ?, 'auto', ?, 'sent', ?)`).run(addProspect("sent" + i, "sent"), `owner@sent${i}.test`, `owner@sent${i}.test`, at, bounced ? at : null);
  for (let i = 0; i < total; i++) addSent(i, sentAt, i < bounced);
  const original = globalThis.fetch;
  t.after(() => { globalThis.fetch = original; });
  globalThis.fetch = async (url, request) => {
    if (String(url).startsWith("http://localhost:8099")) {
      const payload = JSON.parse(request.body);
      if (payload.action === "poll") return Response.json({ ok: true, events });
      return Response.json({ ok: true });
    }
    return new Response("<html><body>ok</body></html>", { headers: { "content-type": "text/html" } });
  };
  return { ...f, addSent };
}

test("after a resume, bounces from before it don't pause sending again", async (t) => {
  const { env, row } = bounceSetup(t, { sentAt: "2026-11-30 14:00:00", events: [], total: 40, bounced: 10 });
  await metaSet(env.DB, "agent_url", "http://localhost:8099");
  await metaSet(env.DB, "agent_token", "fixture-token");
  await metaSet(env.DB, "auto_paused", "1");
  await resumeAuto(env, new Date("2026-11-30T14:30:00Z"));
  assert.equal(row("SELECT value FROM meta WHERE key = 'auto_resumed_at'").value, "2026-11-30T14:30:00.000Z");
  await outboxTick(env, { now: new Date("2026-11-30T15:00:00Z") });
  assert.equal(row("SELECT value FROM meta WHERE key = 'auto_paused'"), undefined);
});

const bounce = (i, reason = "address not found") => ({ type: "bounce", id: "b" + i, to: `owner@sent${i}.test`, reason });

// Connects the agent, optionally resumes, runs one tick, and says whether it ended paused.
async function tick(f, { now = "2026-11-30T15:00:00Z", resumedAt } = {}) {
  await metaSet(f.env.DB, "agent_url", "http://localhost:8099");
  await metaSet(f.env.DB, "agent_token", "fixture-token");
  if (resumedAt) await resumeAuto(f.env, new Date(resumedAt));
  await outboxTick(f.env, { now: new Date(now) });
  return f.row("SELECT value FROM meta WHERE key = 'auto_paused'")?.value === "1";
}
const why = (f) => f.row("SELECT value FROM meta WHERE key = 'auto_pause_reason'")?.value;
const slowed = (f) => f.row("SELECT value FROM meta WHERE key = 'auto_slow_until'")?.value === "2026-11-30";

test("after a resume, new bounces slow sending down, never pause it", async (t) => {
  const f = bounceSetup(t, { sentAt: "2026-11-30 14:00:00", events: [10, 11, 12].map((i) => bounce(i)) });
  for (let i = 10; i < 40; i++) f.addSent(i, "2026-11-30 14:45:00", false);
  assert.equal(await tick(f, { resumedAt: "2026-11-30T14:30:00Z" }), false);
  assert.equal(slowed(f), true);
});

test("2 bounces in 26 sends neither pauses nor slows", async (t) => {
  const f = bounceSetup(t, { sentAt: "2026-11-30 14:00:00", events: [bounce(5)], total: 26, bounced: 1 });
  assert.equal(await tick(f), false);
  assert.equal(slowed(f), false);
});

test("3 bounces in 30 sends (10%) slows, 3 in 29 doesn't, 2 in 30 doesn't; none pause", async (t) => {
  const run = async (total, bounced) => {
    const f = bounceSetup(t, { sentAt: "2026-11-30 14:00:00", events: [], total, bounced });
    assert.equal(await tick(f), false);
    return slowed(f);
  };
  assert.equal(await run(30, 3), true);
  assert.equal(await run(29, 3), false);
  assert.equal(await run(30, 2), false);
});

test("4 bounces within 24 hours slows even at low volume; spread over more it doesn't", async (t) => {
  const four = [0, 1, 2, 3].map((i) => bounce(i));
  const f = bounceSetup(t, { sentAt: "2026-11-30 14:00:00", events: four, total: 6, bounced: 0 });
  assert.equal(await tick(f), false);
  assert.equal(slowed(f), true);
  const g = bounceSetup(t, { sentAt: "2026-11-29 14:00:00", events: [bounce(5)], total: 10, bounced: 3 });
  assert.equal(await tick(g), false);
  assert.equal(slowed(g), false);
});

test("a slowed day gives first emails half the cap", async (t) => {
  assert.equal(slowCap(8), 4);
  assert.equal(slowCap(1), 1);
  // Four first emails already went out today (half of the starting cap of 8) and one more is due.
  const run = async (slow) => {
    const f = bounceSetup(t, { sentAt: "2026-11-30 14:40:00", events: [], total: 4, bounced: 0 });
    const pid = f.sqlite.prepare("INSERT INTO prospects (osm_key, domain, website, name, category, status, score) VALUES ('q', 'q.test', 'https://q.test', 'q', 'retail', 'digested', 80)").run().lastInsertRowid;
    f.sqlite.prepare(`INSERT INTO outreach (prospect_id, digest_date, draft_subject, draft_body, auto_state, send_at, contact_email)
      VALUES (?, '2026-11-30', 's', 'b', 'queued', '2026-11-30 14:50:00', 'info@q.test')`).run(pid);
    if (slow) await metaSet(f.env.DB, "auto_slow_until", "2026-11-30");
    await metaSet(f.env.DB, "agent_url", "http://localhost:8099");
    await metaSet(f.env.DB, "agent_token", "fixture-token");
    const res = await outboxTick(f.env, { now: new Date("2026-11-30T15:00:00Z") });
    const sum = await autoSummary(f.env, new Date("2026-11-30T15:00:00Z"));
    return { res, sum };
  };
  const slow = await run(true);
  assert.equal(slow.res.skipped, "slowed down for bounces today");
  assert.equal(slow.sum.slowed, true);
  const normal = await run(false);
  assert.notEqual(normal.res.skipped, "slowed down for bounces today");
  assert.equal(normal.sum.slowed, false);
});

test("the slowdown resets by itself the next day and old bounces don't slow it again", async (t) => {
  const f = bounceSetup(t, { sentAt: "2026-11-30 14:00:00", events: [0, 1, 2, 3].map((i) => bounce(i)), total: 6, bounced: 0 });
  await tick(f);
  assert.equal(slowed(f), true);
  assert.equal((await autoSummary(f.env, new Date("2026-11-30T16:00:00Z"))).slowed, true);
  f.env.DB.prepare("DELETE FROM meta WHERE key = 'seen_msgs'").run();
  await tick(f, { now: "2026-12-01T15:00:00Z" });
  assert.equal(f.row("SELECT value FROM meta WHERE key = 'auto_slow_until'").value, "2026-11-30");
  assert.equal((await autoSummary(f.env, new Date("2026-12-01T15:00:00Z"))).slowed, false);
  assert.equal(await tick(f, { now: "2026-12-01T15:15:00Z" }), false);
});

test("a manual pause still stops sending", async (t) => {
  const f = bounceSetup(t, { sentAt: "2026-11-30 14:00:00", events: [], total: 2, bounced: 0 });
  await metaSet(f.env.DB, "agent_url", "http://localhost:8099");
  await metaSet(f.env.DB, "agent_token", "fixture-token");
  await pauseAuto(f.env, "Paused from your board.");
  const res = await outboxTick(f.env, { now: new Date("2026-11-30T15:00:00Z") });
  assert.equal(res.skipped, "paused");
  assert.equal((await autoState(f.env)).paused, true);
});

test("a pause left by the old bounce-rate check is ignored; other pauses aren't", async (t) => {
  for (const reason of ["3 of the last 30 automatic emails bounced (more than 8%).", "4 automatic emails bounced within 24 hours."]) {
    assert.ok(isBounceRatePause(reason), reason);
    const f = bounceSetup(t, { sentAt: "2026-11-30 14:00:00", events: [], total: 2, bounced: 0 });
    await metaSet(f.env.DB, "agent_url", "http://localhost:8099");
    await metaSet(f.env.DB, "agent_token", "fixture-token");
    await metaSet(f.env.DB, "auto_paused", "1");
    await metaSet(f.env.DB, "auto_pause_reason", reason);
    const st = await autoState(f.env);
    assert.equal(st.paused, false);
    assert.equal(st.running, true);
    assert.notEqual((await outboxTick(f.env, { now: new Date("2026-11-30T15:00:00Z") })).skipped, "paused");
  }
  for (const reason of ["Paused from your board.", "Paused from Discord.", "The mail server for X refused our email as blocked or against its policy.", "A reply from X sounded upset.", "An email meant for X didn't go to them.", ""]) {
    assert.ok(!isBounceRatePause(reason), reason);
  }
});

test("a single bounce suppresses the address and doesn't pause", async (t) => {
  const f = bounceSetup(t, { sentAt: "2026-11-30 14:00:00", events: [bounce(5)], total: 10, bounced: 0 });
  assert.equal(await tick(f), false);
  assert.equal(f.row("SELECT reason FROM suppression WHERE value = 'owner@sent5.test'").reason, "bounced");
});

test("a blocked or policy bounce pauses at once; an unknown user doesn't", async (t) => {
  const f = bounceSetup(t, { sentAt: "2026-11-30 14:00:00", events: [bounce(5, "The response from the remote server was: 550 5.7.1 Message rejected")], total: 10, bounced: 0 });
  assert.equal(await tick(f), true);
  for (const r of ["550 5.7.26 unauthenticated", "554 blocked using a blocklist", "Message rejected as spam", "rejected due to local policy"]) assert.ok(isPolicyBounce(r), r);
  for (const r of ["", "550 5.1.1 user unknown", "550 5.4.1 Recipient address rejected: Access denied", "because the address couldn't be found", "mx1.spam-policy.com said: 550 no such user", "550 5.2.1 disabled"]) assert.ok(!isPolicyBounce(r), r);
});

test("typo domains are caught", () => {
  for (const d of ["gmial.com", "gmal.com", "yaho.com", "hotmial.com", "gmail.con", "yahoo.cmo", "salon.con"]) assert.ok(isTypoDomain(d), d);
  for (const d of ["gmail.com", "yahoo.com", "hotmail.com", "aol.com", "icloud.com", "outlook.com", "salonallure.com", "glamournails.co"]) assert.ok(!isTypoDomain(d), d);
});

test("free-mail checks: role names and typos are rejected, a mismatched name goes to review", () => {
  const nail = { name: "Glamour Nails Gandy", domain: "glamournailsgandy.com" };
  assert.match(emailSendVerdict("info@gmail.com", nail).reject, /placeholder/);
  assert.match(emailSendVerdict("contact@yahoo.com", nail).reject, /placeholder/);
  assert.match(emailSendVerdict("booking@hotmail.com", nail).reject, /placeholder/);
  assert.match(emailSendVerdict("glamournails@gmial.com", nail).reject, /misspelled/);
  assert.match(emailSendVerdict("info@glamournailsgandy.con", nail).reject, /misspelled/);
  // Their own domain: role names are what a business answers.
  assert.deepEqual(emailSendVerdict("info@glamournailsgandy.com", nail), { ok: true });
  // Free-mail that names the business goes out; one that doesn't waits for the founder.
  assert.deepEqual(emailSendVerdict("glamournailsgandy@gmail.com", nail), { ok: true });
  assert.deepEqual(emailSendVerdict("glamour.nails.tampa@yahoo.com", nail), { ok: true });
  assert.ok(emailSendVerdict("tlee8812@gmail.com", nail).review);
  assert.ok(emailSendVerdict("jjsmith@msn.com", nail).review);
});

test("free-mail names match distinctive words, the domain label or initials, not filler", () => {
  assert.ok(freeMailMatchesBusiness("montesinomartialarts", { name: "Master Montesino's Family Martial Arts Center Inc.", domain: "mastermontesinomartialarts.blogspot.com" }));
  assert.ok(freeMailMatchesBusiness("suncoastdance22", { name: "Suncoast Academy of Dance", domain: "suncoastacademyofdance.com" }));
  assert.ok(freeMailMatchesBusiness("tdcstudio", { name: "Tammy's Dance Co", domain: "tammysdanceco.com" }));
  assert.ok(!freeMailMatchesBusiness("nailsandspa", { name: "Family Nail Spa", domain: "familynailspa.com" }));
  assert.ok(!freeMailMatchesBusiness("kim1972", { name: "Family Nail Spa", domain: "familynailspa.com" }));
});

test("the contact lookup skips role names on free-mail and typo domains", () => {
  const html = `<a href="mailto:info@gmail.com">x</a> <a href="mailto:salon@gmial.com">y</a> <a href="mailto:kirosbeauty@gmail.com">z</a>`;
  assert.deepEqual(rankedEmails(html, "https://kirosbeautysalon.com").map((r) => r.email), ["kirosbeauty@gmail.com"]);
});
