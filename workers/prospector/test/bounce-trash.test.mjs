// Logged bounce notices leave the founder's inbox (2026-12-12): Code.gs trash_bounces / list_bounces, and the
// Worker's ack after its database write (src/outbox.js trashLoggedBounces, backfillBounceTrash).
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { createHash } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import vm from "node:vm";
import { isPolicyBounce, metaSet, outboxTick } from "../src/outbox.js";

const TOKEN = "t".repeat(48);
const READ = "r".repeat(48);
const sha = (s) => createHash("sha256").update(s, "utf8").digest("hex");
const CODE = readFileSync(new URL("../scripts/agent/Code.gs", import.meta.url), "utf8").replace("'__TOKEN_SHA256__'", `'${sha(TOKEN)}'`);
const ME = "mario@mobiusintegration.com";

const BOUNCE = (to) => `** Address not found **\n\nYour message wasn't delivered to ${to} because the address couldn't be found.\n\nThe response from the remote server was:\n550 5.1.1 The email account that you tried to reach does not exist.`;
const RETRY = (to) => `** Delivery incomplete **\n\nThere was a temporary problem delivering your message to ${to}. Gmail will retry for 47 more hours.`;

// A fake mailbox. Messages record their own trashing; a thread refuses to be trashed at all.
function mailbox(spec) {
  const trashed = [];
  const threads = spec.map(([tid, msgs]) => {
    const th = { getId: () => tid };
    th.msgs = msgs.map((m) => {
      const o = {
        ...m, trash: !!m.trash, inbox: m.inbox !== false,
        getId: () => m.id, getFrom: () => m.from, getDate: () => new Date(m.date), getPlainBody: () => m.body,
        isInTrash: () => o.trash, isInInbox: () => o.inbox && !o.trash, getThread: () => th,
        moveToTrash() { o.trash = true; trashed.push(m.id); },
      };
      return o;
    });
    th.getMessages = () => th.msgs;
    th.moveToTrash = () => { throw new Error("a whole thread was trashed"); };
    return th;
  });
  const byId = Object.fromEntries(threads.flatMap((t) => t.msgs.map((m) => [m.id, m])));
  return { threads, byId, trashed };
}

function agent(box) {
  const searches = [];
  const ctx = {
    Utilities: {
      DigestAlgorithm: { SHA_256: "sha256" }, Charset: { UTF_8: "utf8" },
      computeDigest: (_a, s) => [...createHash("sha256").update(s, "utf8").digest()].map((b) => (b > 127 ? b - 256 : b)),
      formatDate: (d) => d.toISOString().slice(0, 10),
    },
    PropertiesService: { getScriptProperties: () => ({ getProperty: (k) => (k === "READ_TOKEN_SHA256" ? sha(READ) : null), setProperty() {} }) },
    ContentService: { MimeType: { JSON: "json" }, createTextOutput: (s) => ({ body: s, setMimeType() { return this; } }) },
    LockService: { getScriptLock: () => ({ waitLock() {}, releaseLock() {} }) },
    Session: { getEffectiveUser: () => ({ getEmail: () => ME }) },
  };
  ctx.GmailApp = new Proxy({}, { get(_t, prop) {
    if (prop === "getMessageById") return (id) => box.byId[id] || null;
    if (prop === "search") return (q) => { searches.push(q); return /mailer-daemon/.test(q) ? box.threads.filter((t) => t.msgs.some((m) => /mailer-daemon|postmaster/i.test(m.from))) : []; };
    if (prop === "getUserLabelByName") return () => null;
    throw new Error(`GmailApp.${String(prop)} called`);
  } });
  vm.createContext(ctx);
  vm.runInContext(CODE, ctx);
  const post = (req) => JSON.parse(ctx.doPost({ postData: { contents: JSON.stringify(req) } }).body);
  return { post, searches };
}

const DAEMON = "Mail Delivery Subsystem <mailer-daemon@googlemail.com>";
const sampleBox = () => mailbox([
  ["t1", [
    { id: "a1", from: `Mario Barillas <${ME}>`, date: "2026-12-10T14:00:00Z", body: "Hi there, quick idea for your site." },
    { id: "a2", from: DAEMON, date: "2026-12-10T14:05:00Z", body: RETRY("owner@smokers.test") },
    { id: "a3", from: DAEMON, date: "2026-12-11T14:05:00Z", body: BOUNCE("owner@smokers.test") },
  ]],
  ["t2", [
    { id: "b1", from: `Mario Barillas <${ME}>`, date: "2026-12-10T15:00:00Z", body: "Hello" },
    { id: "b2", from: DAEMON, date: "2026-12-10T15:05:00Z", body: RETRY("info@allure.test") },
  ]],
  ["t3", [
    { id: "c1", from: "Jen <jen@client.test>", date: "2026-12-10T16:00:00Z", body: "Sounds good. Address not found was a joke: <jen@client.test> wasn't delivered" },
    { id: "c2", from: `"Mail Delivery Subsystem" <alerts@spoof.test>`, date: "2026-12-10T16:05:00Z", body: BOUNCE("larson@larson.test") },
    { id: "c3", from: "postmaster@larson.test", date: "2026-12-10T16:06:00Z", body: BOUNCE("larson@larson.test") },
  ]],
]);

test("trash_bounces needs the send token; the read token doesn't unlock it", () => {
  const box = sampleBox();
  const { post } = agent(box);
  for (const token of [READ, "x".repeat(48), undefined]) {
    assert.deepEqual(post({ action: "trash_bounces", token, bounces: [{ id: "a3", to: "owner@smokers.test" }] }), { ok: false, error: "unauthorized" });
  }
  assert.deepEqual(box.trashed, []);
});

test("trash_bounces trashes only the verified bounce and its settled retry notice, never sent mail or the thread", () => {
  const box = sampleBox();
  const { post } = agent(box);
  const res = post({ action: "trash_bounces", token: TOKEN, bounces: [
    { id: "a3", to: "owner@smokers.test" },   // real bounce: trashed, with the earlier retry notice a2
    { id: "a1", to: "owner@smokers.test" },   // Mario's own sent email: refused
    { id: "b2", to: "info@allure.test" },     // only a "will retry" notice: refused, kept
    { id: "c1", to: "jen@client.test" },      // a person's reply that mentions bounce words: refused
    { id: "c2", to: "larson@larson.test" },   // only calls itself "Mail Delivery Subsystem": refused
    { id: "a3", to: "someone@else.test" },    // already trashed by the first entry
    { id: "zz9999", to: "x@y.test" },         // no such message
    { id: "../etc", to: "x@y.test" },         // bad id
  ] });
  assert.equal(res.ok, true);
  assert.deepEqual(box.trashed, ["a3", "a2"]);
  assert.equal(res.trashed, 1);
  assert.equal(res.notices, 1);
  assert.deepEqual(res.results.map((r) => [r.id, r.status]), [
    ["a3", "trashed"], ["a1", "refused"], ["b2", "refused"], ["c1", "refused"], ["c2", "refused"], ["a3", "already"], ["zz9999", "missing"], ["../etc", "refused"],
  ]);
  assert.equal(box.byId.a1.isInTrash(), false, "the sent outreach email stays");
  assert.equal(box.byId.b1.isInTrash(), false);
});

test("trash_bounces refuses a bounce for a different recipient than the Worker logged", () => {
  const box = sampleBox();
  const res = agent(box).post({ action: "trash_bounces", token: TOKEN, bounces: [{ id: "a3", to: "other@smokers.test" }] });
  assert.deepEqual(res.results, [{ id: "a3", status: "refused", why: "different recipient" }]);
  assert.deepEqual(box.trashed, []);
});

test("list_bounces lists permanent bounces in the inbox and changes nothing", () => {
  const box = sampleBox();
  const { post, searches } = agent(box);
  const res = post({ action: "list_bounces", token: TOKEN, days: 500 });
  assert.equal(res.ok, true);
  assert.deepEqual(res.bounces.map((b) => [b.id, b.to]), [["a3", "owner@smokers.test"], ["c3", "larson@larson.test"]]);
  assert.match(searches[0], /^in:inbox from:\(mailer-daemon OR postmaster\) newer_than:90d$/);
  assert.deepEqual(box.trashed, []);
  assert.deepEqual(post({ action: "list_bounces", token: READ }), { ok: false, error: "unauthorized" });
});

// ---------------------------------------------------------------------------
// The Worker

function fixture(t, { failBatch = false } = {}) {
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
    batch(stmts) { if (failBatch) throw new Error("D1 is down"); return stmts.map((s) => s.execute()); },
  };
  const env = { DB, AGENT_ALLOW_LOCAL: "true", FOUNDER_TO: "owner@example.test", FROM_ADDRESS: "board@example.test", MAILER: { async send() {} } };
  const row = (sql, ...args) => sqlite.prepare(sql).get(...args);
  const addSent = (name, to, bounced = null) => {
    const pid = sqlite.prepare("INSERT INTO prospects (osm_key, domain, website, name, category, status, score) VALUES (?, ?, ?, ?, 'retail', 'sent', 80)")
      .run(name, name + ".test", "https://" + name + ".test", name).lastInsertRowid;
    return sqlite.prepare(`INSERT INTO outreach (prospect_id, digest_date, draft_subject, draft_body, auto_state, contact_email, sent_to, sent_via, sent_at, founder_status, bounced_at)
      VALUES (?, '2026-12-10', 's', 'b', 'sent', ?, ?, 'auto', '2026-12-10 14:00:00', 'sent', ?)`).run(pid, to, to, bounced).lastInsertRowid;
  };
  return { env, sqlite, row, addSent };
}

// Routes the Worker's agent calls: `handler(payload)` answers, every payload is kept.
function fakeAgent(t, handler) {
  const calls = [];
  const original = globalThis.fetch;
  t.after(() => { globalThis.fetch = original; });
  globalThis.fetch = async (url, request) => {
    if (String(url).startsWith("http://localhost:8099")) {
      const payload = JSON.parse(request.body);
      calls.push(payload);
      return Response.json(handler(payload) || { ok: true });
    }
    return new Response("<html><body>ok</body></html>", { headers: { "content-type": "text/html" } });
  };
  return calls;
}

async function tick(f, now = "2026-12-12T15:00:00Z") {
  await metaSet(f.env.DB, "agent_url", "http://localhost:8099");
  await metaSet(f.env.DB, "agent_token", "fixture-token");
  await outboxTick(f.env, { now: new Date(now) });
}
const meta = (f, key) => { const v = f.row("SELECT value FROM meta WHERE key = ?", key)?.value; return v == null ? v : JSON.parse(v); };
const trashCalls = (calls) => calls.filter((c) => c.action === "trash_bounces").map((c) => c.bounces);

test("only bounces the Worker logged are sent to be trashed, after the database write", async (t) => {
  const f = fixture(t);
  const oid = f.addSent("smokers", "owner@smokers.test");
  const calls = fakeAgent(t, (p) => {
    if (p.action === "poll") return { ok: true, events: [
      { type: "bounce", id: "a3", to: "Owner@Smokers.test", reason: "address not found" },
      { type: "bounce", id: "x1", to: "stranger@nowhere.test", reason: "address not found" }, // never emailed: not on the board
    ] };
    if (p.action === "list_bounces") return { ok: true, bounces: [] };
    if (p.action === "trash_bounces") {
      // The database write happened before the trash call.
      assert.ok(f.row("SELECT bounced_at FROM outreach WHERE id = ?", oid).bounced_at);
      return { ok: true, results: p.bounces.map((b) => ({ id: b.id, status: "trashed" })), notices: 0 };
    }
  });
  await tick(f);
  assert.deepEqual(trashCalls(calls), [[{ id: "a3", to: "owner@smokers.test" }]]);
  assert.ok(f.row("SELECT 1 FROM suppression WHERE value = 'stranger@nowhere.test'"), "the stranger is still suppressed");
  assert.deepEqual(meta(f, "bounce_trash_pending"), []);
  assert.equal(meta(f, "bounce_trash_status").trashed, 1);
  // The board still shows the bounce.
  assert.ok(f.row("SELECT 1 FROM events WHERE action = 'bounce'"));
});

test("a failed database write means nothing is trashed", async (t) => {
  const f = fixture(t, { failBatch: true });
  f.addSent("smokers", "owner@smokers.test");
  const calls = fakeAgent(t, (p) => {
    if (p.action === "poll") return { ok: true, events: [{ type: "bounce", id: "a3", to: "owner@smokers.test", reason: "address not found" }] };
    if (p.action === "list_bounces") return { ok: true, bounces: [] };
  });
  await tick(f);
  assert.deepEqual(trashCalls(calls), []);
  assert.equal(f.row("SELECT bounced_at FROM outreach").bounced_at, null);
});

test("ids wait when the agent can't trash yet (older script) and go on the next poll", async (t) => {
  const f = fixture(t);
  f.addSent("smokers", "owner@smokers.test");
  let upgraded = false;
  const calls = fakeAgent(t, (p) => {
    if (p.action === "poll") return { ok: true, events: upgraded ? [] : [{ type: "bounce", id: "a3", to: "owner@smokers.test", reason: "address not found" }] };
    if (!upgraded) return { ok: false, error: "unknown action" };
    if (p.action === "list_bounces") return { ok: true, bounces: [] };
    if (p.action === "trash_bounces") return { ok: true, results: p.bounces.map((b) => ({ id: b.id, status: "trashed" })) };
  });
  await tick(f);
  assert.deepEqual(meta(f, "bounce_trash_pending"), [{ id: "a3", to: "owner@smokers.test" }]);
  assert.equal(meta(f, "bounce_backfill"), undefined, "the backfill waits for a script that can list");
  upgraded = true;
  await tick(f, "2026-12-12T15:15:00Z");
  assert.deepEqual(trashCalls(calls).at(-1), [{ id: "a3", to: "owner@smokers.test" }]);
  assert.deepEqual(meta(f, "bounce_trash_pending"), []);
  assert.deepEqual(meta(f, "bounce_backfill"), { v: 2, at: "2026-12-12T15:15:00.000Z", found: 0, matched: 0, logged: 0 });
});

test("the one-time backfill trashes inbox bounces already logged, once", async (t) => {
  const f = fixture(t);
  f.addSent("smokers", "owner@smokers.test", "2026-12-11 14:10:00");
  f.addSent("allure", "info@allure.test", "2026-12-11 15:10:00");
  f.addSent("open", "hello@open.test"); // sent, not bounced
  const calls = fakeAgent(t, (p) => {
    if (p.action === "poll") return { ok: true, events: [] };
    if (p.action === "list_bounces") return { ok: true, bounces: [
      { id: "a3", to: "owner@smokers.test" }, { id: "b3", to: "INFO@allure.test" },
      { id: "h1", to: "hello@open.test" }, { id: "s1", to: "someone@personal.test" },
    ] };
    if (p.action === "trash_bounces") return { ok: true, results: p.bounces.map((b) => ({ id: b.id, status: "trashed" })) };
  });
  await tick(f);
  assert.deepEqual(trashCalls(calls), [[{ id: "b3", to: "info@allure.test" }, { id: "a3", to: "owner@smokers.test" }]]);
  assert.deepEqual(meta(f, "bounce_backfill"), { v: 2, at: "2026-12-12T15:00:00.000Z", found: 4, matched: 2, logged: 0 });
  await tick(f, "2026-12-12T15:15:00Z");
  assert.equal(calls.filter((c) => c.action === "list_bounces").length, 1);
});

test("end to end: the Worker and the real Code.gs trash the logged bounce and keep the sent email", async (t) => {
  const f = fixture(t);
  f.addSent("smokers", "owner@smokers.test");
  f.addSent("larson", "larson@larson.test", "2026-12-11 10:00:00");
  const box = sampleBox();
  const { post } = agent(box);
  const calls = fakeAgent(t, (p) => {
    if (p.action === "poll") return { ok: true, events: [{ type: "bounce", id: "a3", to: "owner@smokers.test", reason: "address not found" }] };
    return post({ ...p, token: TOKEN });
  });
  await tick(f);
  // a3 (logged now) and its retry notice a2 go, and the backfill takes c3 (Larson, logged yesterday).
  // c2 names a logged address but isn't from a mail server; b2 is only a retry notice; a1/b1 are sent mail.
  assert.deepEqual(box.trashed.sort(), ["a2", "a3", "c3"]);
  for (const id of ["a1", "b1", "b2", "c1", "c2"]) assert.equal(box.byId[id].isInTrash(), false, id);
  const st = meta(f, "bounce_trash_status");
  assert.equal(st.trashed, 2);
  assert.equal(st.refused, 0);
  assert.deepEqual(meta(f, "bounce_trash_pending"), []);
  assert.ok(calls.some((c) => c.action === "list_bounces"));
});

// ---------------------------------------------------------------------------
// The reader learns "Message blocked" and "Message not delivered" (2026-12-12)

const BLOCKED = `** Message blocked **

Your message to info@jburns.test has been blocked. See technical details below for more information.

The response from the remote server was:
550 5.4.1 Recipient address rejected: Access denied. For more information see https://aka.ms/EXOSmtpErrors [PH2PEPF00048919.namprd05.prod.outlook.com]

Final-Recipient: rfc822; info@jburns.test
Action: failed
Status: 5.4.1
Diagnostic-Code: smtp; 550 5.4.1 Recipient address rejected: Access denied.`;
const NOT_DELIVERED = `** Message not delivered **

There was a problem delivering your message to media@dev.larson.test. See the technical details below.

The response was:

The recipient server did not accept our requests to connect. For more information, go to https://support.google.com/mail/answer/7720.
[dev.larson.test 104.21.2.178: timed out]

Final-Recipient: rfc822; media@dev.larson.test
Action: failed
Status: 4.4.1
Diagnostic-Code: smtp; The recipient server did not accept our requests to connect.`;
const RETRY_DSN = `** Delivery incomplete **

There was a temporary problem delivering your message to media@dev.larson.test. Gmail will retry for 46 more hours.

Final-Recipient: rfc822; media@dev.larson.test
Action: delayed
Status: 4.4.1`;

const readerBox = () => mailbox([
  ["j", [
    { id: "j1", from: `Mario Barillas <${ME}>`, date: "2026-12-11T14:30:55Z", body: "Hi there" },
    { id: "j2", from: DAEMON, date: "2026-12-11T14:30:57Z", body: BLOCKED },
  ]],
  ["l", [
    { id: "l1", from: `Mario Barillas <${ME}>`, date: "2026-12-01T14:45:42Z", body: "Hi there" },
    { id: "l2", from: DAEMON, date: "2026-12-02T15:43:36Z", body: RETRY_DSN },
    { id: "l3", from: DAEMON, date: "2026-12-04T15:05:46Z", body: NOT_DELIVERED },
    { id: "l4", from: `Mario Barillas <${ME}>`, date: "2026-12-07T14:30:42Z", body: "Following up" },
    { id: "l5", from: DAEMON, date: "2026-12-08T16:17:19Z", body: RETRY_DSN },
    { id: "l6", from: DAEMON, date: "2026-12-10T19:41:53Z", body: NOT_DELIVERED },
  ]],
]);

test("the reader reads 'Message blocked' and 'Message not delivered' as bounces, not retry notices", () => {
  const box = readerBox();
  const res = agent(box).post({ action: "list_bounces", token: TOKEN });
  assert.deepEqual(res.bounces.map((b) => [b.id, b.to]), [["j2", "info@jburns.test"], ["l3", "media@dev.larson.test"], ["l6", "media@dev.larson.test"]]);
  const reason = (id) => res.bounces.find((b) => b.id === id).reason;
  assert.match(reason("j2"), /550 5\.4\.1 Recipient address rejected: Access denied/);
  assert.match(reason("l3"), /did not accept our requests to connect/);
  // A recipient-level refusal isn't a policy block: it doesn't pause sending. A real 5.7.x block still does.
  assert.equal(isPolicyBounce(reason("j2")), false);
  assert.equal(isPolicyBounce(reason("l3")), false);
  assert.equal(isPolicyBounce("The response from the remote server was: 550 5.7.1 Message blocked as spam"), true);
});

test("backfill v2 logs the bounces the reader missed, cancels follow-ups, trashes them, and doesn't pause", async (t) => {
  const f = fixture(t);
  f.addSent("jburns", "info@jburns.test");
  const larson = f.addSent("larson", "media@dev.larson.test");
  f.sqlite.prepare("UPDATE outreach SET sent_at = '2026-12-01 14:45:00' WHERE id = ?").run(larson);
  const pid = f.row("SELECT prospect_id FROM outreach WHERE id = ?", larson).prospect_id;
  f.sqlite.prepare("INSERT INTO touches (outreach_id, prospect_id, n, due_at, state) VALUES (?, ?, 2, '2026-12-14 14:30:00', 'queued')").run(larson, pid);
  const stale = f.addSent("stale", "old@stale.test"); // emailed after its bounce: the old bounce isn't ours to log
  f.sqlite.prepare("UPDATE outreach SET sent_at = '2026-12-12 10:00:00' WHERE id = ?").run(stale);
  await metaSet(f.env.DB, "bounce_backfill", JSON.stringify({ at: "2026-12-12T14:00:00.000Z", found: 7, matched: 7 })); // v1 ran already
  const box = readerBox();
  box.threads.push(...mailbox([["s", [{ id: "s1", from: DAEMON, date: "2026-12-05T10:00:00Z", body: BOUNCE("old@stale.test") }]]]).threads);
  Object.assign(box.byId, Object.fromEntries(box.threads.at(-1).msgs.map((m) => [m.id, m])));
  box.threads.at(-1).msgs[0].moveToTrash = () => { throw new Error("s1 trashed"); };
  const { post } = agent(box);
  fakeAgent(t, (p) => (p.action === "poll" ? { ok: true, events: [] } : post({ ...p, token: TOKEN })));
  await tick(f);
  assert.ok(f.row("SELECT bounced_at FROM outreach WHERE id = ?", larson).bounced_at);
  assert.ok(f.row("SELECT bounced_at FROM outreach WHERE sent_to = 'info@jburns.test'").bounced_at);
  assert.equal(f.row("SELECT bounced_at FROM outreach WHERE id = ?", stale).bounced_at, null);
  assert.equal(f.row("SELECT state FROM touches WHERE outreach_id = ?", larson).state, "cancelled");
  for (const a of ["info@jburns.test", "media@dev.larson.test"]) assert.ok(f.row("SELECT 1 FROM suppression WHERE value = ?", a), a);
  assert.equal(f.row("SELECT value FROM meta WHERE key = 'auto_paused'"), undefined, "a recipient-level block doesn't pause sending");
  assert.deepEqual(box.trashed.sort(), ["j2", "l2", "l3", "l5", "l6"]);
  for (const id of ["j1", "l1", "l4"]) assert.equal(box.byId[id].isInTrash(), false, id);
  assert.deepEqual(meta(f, "bounce_backfill"), { v: 2, at: "2026-12-12T15:00:00.000Z", found: 4, matched: 3, logged: 2 });
});
