import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { autoReplyKind, classifyReply } from "../src/outbox-rules.js";
import { autoReplyDraft, customerQuestions } from "../src/replykit.js";
import { metaSet, outboxTick } from "../src/outbox.js";

// Japa Hot Yoga's Dec 9 autoresponder, which the old rules logged as a question.
const JAPA = {
  subject: "We received your message Re: An idea for Japa Hot Yoga",
  text: "Hello,\n\nThank you for reaching out to Japa Hot Yoga. We’ve received your email and \nour team will review it as soon as possible. \n\nFor quick answers to common questions, including:\n\n   - Class schedules\n   - Pricing and membership options\n   - What to expect for your first class\n\nPlease visit www.japahotyoga.com, where the most up-to-date information is always available.\n\nPlease allow up to 7 days for account-related requests to process.",
};

test("a 'we received your message' autoresponder is an ack, even with no headers", () => {
  assert.equal(autoReplyKind(JAPA), "ack");
  assert.equal(classifyReply(JAPA), "auto");
  assert.equal(autoReplyKind({ subject: "Re: A quick idea", text: "Thank you for contacting Bella Salon! This is an automated response. A member of our team will get back to you shortly." }), "ack");
  assert.equal(autoReplyKind({ subject: "Re: hi", text: "Thanks for your message, we'll be in touch.", auto: true }), "ack");
  assert.equal(autoReplyKind({ subject: "Re: hi", text: "Thank you for contacting us. Someone will get back to you soon.", headers: "Precedence: bulk" }), "ack");
});

test("out-of-office and bare automatic replies are 'away': logged, never answered", () => {
  assert.equal(autoReplyKind({ subject: "Out of Office: An idea", text: "I'm out of the office until Monday." }), "away");
  assert.equal(autoReplyKind({ subject: "Automatic reply: An idea", text: "Thank you for your email. I am currently away on vacation and will return on Monday." }), "away");
  assert.equal(autoReplyKind({ subject: "Re: An idea", text: "Thanks for your email. I'm on vacation with limited access to email.", auto: true }), "away");
  assert.equal(autoReplyKind({ subject: "Re: An idea", text: "Hello", auto: true }), "away");
});

test("people are never mistaken for robots", () => {
  for (const text of [
    "Thanks for reaching out! How much would that cost?",
    "Sounds good, send it over.",
    "Thanks for reaching out, we're all set.",
    "We got your email. Can you call me tomorrow?",
    "Thank you for contacting us about this. Yes, please send the ideas.",
  ]) {
    assert.equal(autoReplyKind({ subject: "Re: An idea for Bella Salon", text }), null, text);
    assert.notEqual(classifyReply({ subject: "Re: An idea for Bella Salon", text }), "auto", text);
  }
  // A Precedence: bulk header alone (some helpdesks add it to real answers) isn't enough.
  assert.equal(autoReplyKind({ subject: "Re: An idea", text: "Sure, what do you charge?", headers: "Precedence: bulk" }), null);
});

test("the witty draft fits the industry, stays short and honest, and has no em-dashes", () => {
  const yoga = autoReplyDraft({ first: null, name: "Japa Hot Yoga", kind: "yoga_studio", category: "fitness" });
  const salon = autoReplyDraft({ first: "Ana", name: "Salon Allure", kind: "hair_salon", category: "medspa-salon" });
  for (const d of [yoga, salon]) {
    assert.match(d, /Your auto-reply met my auto-reply/);
    assert.match(d, /spam/);
    assert.match(d, /quick question about your website/);
    assert.match(d, /free example/);
    assert.match(d, /I'll let our robots keep chatting/);
    assert.doesNotMatch(d, /[—–]/);
    assert.doesNotMatch(d, /\$|%|\d+ (more|new|extra)/);
    assert.ok(d.split(/\s+/).length < 150, "short");
  }
  assert.match(yoga, /^Hi there,/);
  assert.match(yoga, /first class/);
  assert.match(yoga, /for Japa Hot Yoga\?/);
  assert.match(salon, /^Hi Ana,/);
  assert.match(salon, /rebook/);
  assert.match(customerQuestions({ kind: "hvac_service", category: "home-services" }), /quote/);
  assert.match(customerQuestions({ kind: null, category: "restaurants" }), /reservations/);
  assert.match(customerQuestions({}), /hours/);
});

// The real migrations, the real outbox tick and reply kit, with the agent faked.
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
  const notes = [];
  const env = { DB, AGENT_ALLOW_LOCAL: "true", FOUNDER_TO: "owner@example.test", FROM_ADDRESS: "board@example.test", MAILER: { async send(m) { notes.push(m); } } };
  const row = (sql, ...args) => sqlite.prepare(sql).get(...args);
  return { env, sqlite, row, notes };
}

test("an autoresponder gets a witty draft, doesn't count as a reply, and the follow-up still goes", async (t) => {
  const { env, sqlite, row, notes } = fixture(t);
  await metaSet(env.DB, "agent_url", "http://localhost:8099");
  await metaSet(env.DB, "agent_token", "fixture-token");
  const add = (name, kind, category) => {
    const pid = sqlite.prepare("INSERT INTO prospects (osm_key, domain, website, name, category, kind, status, score) VALUES (?, ?, ?, ?, ?, ?, 'sent', 80)")
      .run(name, name + ".test", "https://" + name + ".test", name, category, kind).lastInsertRowid;
    const oid = sqlite.prepare(`INSERT INTO outreach (prospect_id, digest_date, draft_subject, draft_body, auto_state, contact_email, sent_to, sent_via, sent_at, founder_status, thread_ref)
      VALUES (?, '2026-12-07', 'An idea for ' || ?, 'b', 'sent', ?, ?, 'auto', '2026-12-07 14:00:00', 'sent', ?)`).run(pid, name, `team@${name}.test`, `team@${name}.test`, "thread-" + name).lastInsertRowid;
    sqlite.prepare("INSERT INTO touches (outreach_id, prospect_id, n, due_at) VALUES (?, ?, 1, '2026-12-11 14:00:00')").run(oid, pid);
    return { pid, oid };
  };
  const yoga = add("yogaflow", "yoga_studio", "fitness");
  const away = add("awayspa", "spa", "medspa-salon");
  const person = add("realperson", "hair_salon", "medspa-salon");

  let events = [];
  const calls = [];
  const original = globalThis.fetch;
  t.after(() => { globalThis.fetch = original; });
  globalThis.fetch = async (url, request) => {
    if (String(url).startsWith("http://localhost:8099")) {
      const payload = JSON.parse(request.body);
      calls.push(payload);
      if (payload.action === "poll") return Response.json({ ok: true, events });
      if (payload.action === "draft") return Response.json({ ok: true, draft_id: "d" + calls.length });
      return Response.json({ ok: true });
    }
    return new Response("<html><body>ok</body></html>", { headers: { "content-type": "text/html" } });
  };
  const reply = (id, who, extra) => ({ type: "reply", id, thread_id: "thread-" + who, from: `team@${who}.test`, from_name: "Front Desk", date: "2026-12-10T15:00:00Z", ...extra });

  // A night tick (outside the sending window): read replies and draft only.
  events = [
    reply("m1", "yogaflow", { subject: JAPA.subject.replace("Japa Hot Yoga", "yogaflow"), text: JAPA.text }),
    reply("m2", "awayspa", { subject: "Automatic reply: An idea", text: "I'm out of the office until Monday.", auto: true }),
  ];
  await outboxTick(env, { now: new Date("2026-12-10T08:00:00Z") });

  // Neither counts as a reply: the prospect stays 'sent' and the follow-up stays queued.
  for (const { pid, oid } of [yoga, away]) {
    assert.equal(row("SELECT status FROM prospects WHERE id = ?", pid).status, "sent");
    assert.equal(row("SELECT replied_at FROM outreach WHERE id = ?", oid).replied_at, null);
    assert.equal(row("SELECT state FROM touches WHERE outreach_id = ?", oid).state, "queued");
  }
  assert.match(row("SELECT detail FROM events WHERE prospect_id = ? AND action = 'auto-reply'", yoga.pid).detail, /^ack: /);
  assert.match(row("SELECT detail FROM events WHERE prospect_id = ? AND action = 'auto-reply'", away.pid).detail, /^away: /);

  // The ack got a witty draft in its thread; the out-of-office got nothing.
  const drafts = calls.filter((c) => c.action === "draft");
  assert.equal(drafts.length, 1);
  assert.equal(drafts[0].threadId, "thread-yogaflow");
  assert.match(drafts[0].body, /Your auto-reply met my auto-reply/);
  assert.match(drafts[0].body, /first class/);
  assert.equal(drafts[0].attachment, undefined);
  assert.deepEqual({ ...row("SELECT intent, state FROM replies WHERE prospect_id = ?", yoga.pid) }, { intent: "auto_reply", state: "drafted" });
  assert.equal(row("SELECT COUNT(*) AS n FROM replies WHERE prospect_id = ?", away.pid).n, 0);
  const note = notes.find((n) => /^Subject: yogaflow sent an auto-reply: a witty draft is waiting in Gmail\r?$/m.test(n.raw));
  assert.ok(note, "the founder hears it was an auto-reply with a witty draft waiting");
  const plain = Buffer.from(note.raw.split(/\r\n\r\n/)[2].split("\r\n--")[0].replace(/\r\n/g, ""), "base64").toString("utf8");
  assert.match(plain, /not a person/);
  assert.match(plain, /follow-ups still go out as planned/);
  assert.match(plain, /Draft answer: Hi there, Your auto-reply met my auto-reply/);

  // A no-reply mailbox's autoresponder is kept but not answered.
  events = [{ ...reply("m5", "realperson", { subject: "We received your message", text: JAPA.text }), from: "noreply@realperson.test" }];
  await outboxTick(env, { now: new Date("2026-12-10T08:10:00Z") });
  assert.equal(row("SELECT state FROM replies WHERE msg_id = 'm5'").state, "skipped");
  assert.equal(calls.filter((c) => c.action === "draft").length, 1);

  // A second autoresponder from the same place is kept but not answered again.
  events = [reply("m3", "yogaflow", { subject: "We received your message", text: JAPA.text })];
  await outboxTick(env, { now: new Date("2026-12-10T08:15:00Z") });
  assert.equal(calls.filter((c) => c.action === "draft").length, 1);
  assert.equal(row("SELECT state FROM replies WHERE msg_id = 'm3'").state, "skipped");

  // A person writing back afterwards is still their first real reply: drafted, and follow-ups stop.
  events = [reply("m4", "yogaflow", { subject: "Re: An idea", text: "Sounds good, send it over." })];
  await outboxTick(env, { now: new Date("2026-12-10T08:30:00Z") });
  assert.notEqual(row("SELECT replied_at FROM outreach WHERE id = ?", yoga.oid).replied_at, null);
  assert.equal(row("SELECT state FROM touches WHERE outreach_id = ?", yoga.oid).state, "cancelled");
  assert.equal(row("SELECT state FROM replies WHERE msg_id = 'm4'").state, "drafted");
  assert.equal(calls.filter((c) => c.action === "draft").length, 2);

  // Stats leave the auto-reply out: two rows for the yoga studio, one real reply counted.
  assert.equal(row("SELECT COUNT(*) AS n FROM replies WHERE COALESCE(intent,'') <> 'auto_reply'").n, 1);

  // Untouched control: the salon that sent nothing is unaffected.
  assert.equal(row("SELECT replied_at FROM outreach WHERE id = ?", person.oid).replied_at, null);
});

test("the follow-up to an autoresponder's prospect is still picked up when due", async (t) => {
  const { env, sqlite, row } = fixture(t);
  await metaSet(env.DB, "agent_url", "http://localhost:8099");
  await metaSet(env.DB, "agent_token", "fixture-token");
  await metaSet(env.DB, "auto_first_send", "2026-11-01");
  const pid = sqlite.prepare("INSERT INTO prospects (osm_key, domain, website, name, category, kind, status, score) VALUES ('y', 'y.test', 'https://y.test', 'Yoga Y', 'fitness', 'yoga_studio', 'sent', 80)").run().lastInsertRowid;
  const oid = sqlite.prepare(`INSERT INTO outreach (prospect_id, digest_date, draft_subject, draft_body, auto_state, contact_email, sent_to, sent_via, sent_at, founder_status, thread_ref)
    VALUES (?, '2026-12-07', 'An idea for Yoga Y', 'b', 'sent', 'team@y.test', 'team@y.test', 'auto', '2026-12-07 14:00:00', 'sent', 'thread-y')`).run(pid).lastInsertRowid;
  sqlite.prepare("INSERT INTO touches (outreach_id, prospect_id, n, due_at) VALUES (?, ?, 1, '2026-12-10 14:00:00')").run(oid, pid);
  const calls = [];
  let events = [{ type: "reply", id: "a1", thread_id: "thread-y", from: "team@y.test", subject: JAPA.subject, text: JAPA.text, date: "2026-12-10T15:00:00Z" }];
  const original = globalThis.fetch;
  t.after(() => { globalThis.fetch = original; });
  globalThis.fetch = async (url, request) => {
    if (String(url).startsWith("http://localhost:8099")) {
      const payload = JSON.parse(request.body);
      calls.push(payload);
      if (payload.action === "poll") { const ev = events; events = []; return Response.json({ ok: true, events: ev }); }
      return Response.json({ ok: true, draft_id: "d", message_id: "x", thread_id: "thread-y", threaded: true });
    }
    const page = "<html><head><title>Yoga Y | Hot yoga in Tampa</title></head><body><h1>Yoga Y</h1><p>Hot yoga classes in Tampa. Book your first class.</p></body></html>";
    return new Response(page, { headers: { "content-type": "text/html" } });
  };
  // Thursday 11:00 Eastern, inside the sending window.
  const res = await outboxTick(env, { now: new Date("2026-12-10T16:00:00Z") });
  assert.deepEqual(calls.map((c) => c.action), ["poll", "list_bounces", "draft", "send"], JSON.stringify(res));
  const send = calls.find((c) => c.action === "send");
  assert.equal(send.kind, "followup");
  assert.equal(send.threadId, "thread-y");
  assert.equal(res.sent, "followup");
  assert.equal(row("SELECT state FROM touches WHERE outreach_id = ?", oid).state, "sent");
  assert.equal(row("SELECT status FROM prospects WHERE id = ?", pid).status, "sent");
});
