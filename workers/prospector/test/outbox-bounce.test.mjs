import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { emailSendVerdict, freeMailMatchesBusiness, isTypoDomain, rankedEmails } from "../src/contacts.js";
import { metaSet, outboxTick, resumeAuto } from "../src/outbox.js";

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

test("a bounce that trips the auto-pause stops the same tick from sending", async (t) => {
  const { env, sqlite, row } = fixture(t);
  await metaSet(env.DB, "agent_url", "http://localhost:8099");
  await metaSet(env.DB, "agent_token", "fixture-token");
  const now = new Date("2026-11-30T15:00:00Z");
  const addProspect = (name, status) => sqlite.prepare(
    "INSERT INTO prospects (osm_key, domain, website, name, category, status, score) VALUES (?, ?, ?, ?, 'retail', ?, 80)",
  ).run(name, name + ".test", "https://" + name + ".test", name, status).lastInsertRowid;
  // Ten automatic emails already went out today; the poll reports that one of them bounced (10% > 5%).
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
      if (payload.action === "poll") return Response.json({ ok: true, events: [{ type: "bounce", id: "b1", to: "owner@sent3.test", reason: "address not found" }] });
      return Response.json({ ok: true });
    }
    return new Response("<html><body>ok</body></html>", { headers: { "content-type": "text/html" } });
  };

  const res = await outboxTick(env, { now });
  assert.equal(res.skipped, "paused");
  assert.equal(row("SELECT value FROM meta WHERE key = 'auto_paused'").value, "1");
  assert.deepEqual(actions, ["poll"]);
  assert.equal(row("SELECT auto_state FROM outreach WHERE id = ?", oid).auto_state, "queued");
});

// Ten automatic emails sent at `sentAt`, two of which already bounced (20%), and a poll that reports `events`.
function bounceSetup(t, { sentAt, events }) {
  const f = fixture(t);
  const { sqlite } = f;
  const addProspect = (name, status) => sqlite.prepare(
    "INSERT INTO prospects (osm_key, domain, website, name, category, status, score) VALUES (?, ?, ?, ?, 'retail', ?, 80)",
  ).run(name, name + ".test", "https://" + name + ".test", name, status).lastInsertRowid;
  const addSent = (i, at, bounced) => sqlite.prepare(`INSERT INTO outreach (prospect_id, digest_date, draft_subject, draft_body, auto_state, contact_email, sent_to, sent_via, sent_at, founder_status, bounced_at)
      VALUES (?, '2026-11-30', 's', 'b', 'sent', ?, ?, 'auto', ?, 'sent', ?)`).run(addProspect("sent" + i, "sent"), `owner@sent${i}.test`, `owner@sent${i}.test`, at, bounced ? at : null);
  for (let i = 0; i < 10; i++) addSent(i, sentAt, i < 2);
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
  const { env, row } = bounceSetup(t, { sentAt: "2026-11-30 14:00:00", events: [] });
  await metaSet(env.DB, "agent_url", "http://localhost:8099");
  await metaSet(env.DB, "agent_token", "fixture-token");
  await metaSet(env.DB, "auto_paused", "1");
  await resumeAuto(env, new Date("2026-11-30T14:30:00Z"));
  assert.equal(row("SELECT value FROM meta WHERE key = 'auto_resumed_at'").value, "2026-11-30T14:30:00.000Z");
  await outboxTick(env, { now: new Date("2026-11-30T15:00:00Z") });
  assert.equal(row("SELECT value FROM meta WHERE key = 'auto_paused'"), undefined);
});

test("after a resume, new bounces still pause sending", async (t) => {
  const { env, row, addSent } = bounceSetup(t, { sentAt: "2026-11-30 14:00:00", events: [{ type: "bounce", id: "b9", to: "owner@sent19.test", reason: "address not found" }] });
  await metaSet(env.DB, "agent_url", "http://localhost:8099");
  await metaSet(env.DB, "agent_token", "fixture-token");
  await resumeAuto(env, new Date("2026-11-30T14:30:00Z"));
  // Ten more go out after the resume; the poll reports one of them bounced (10% > 5%).
  for (let i = 10; i < 20; i++) addSent(i, "2026-11-30 14:45:00", false);
  const res = await outboxTick(env, { now: new Date("2026-11-30T15:00:00Z") });
  assert.equal(res.skipped, "paused");
  assert.equal(row("SELECT value FROM meta WHERE key = 'auto_paused'").value, "1");
  assert.match(row("SELECT value FROM meta WHERE key = 'auto_pause_reason'").value, /^1 of the last 10 /);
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
