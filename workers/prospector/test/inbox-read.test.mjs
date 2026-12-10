import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import vm from "node:vm";
import { loadConfig, parseArgs, parseSince, readAll, readMailbox, summarize } from "../scripts/inbox-read.mjs";

const CODE = readFileSync(new URL("../scripts/agent/Code.gs", import.meta.url), "utf8");
const SECRET = "r".repeat(48);
const sha = (s) => createHash("sha256").update(s, "utf8").digest("hex");

// Every Gmail object only allows reads: any other call fails the test.
function readOnly(obj, label) {
  return new Proxy(obj, {
    get(target, prop) {
      if (typeof prop !== "string" || prop === "then") return target[prop];
      if (!/^(get|is|has)/.test(prop)) throw new Error(`${label}.${prop} is not a read`);
      if (!(prop in target)) throw new Error(`${label}.${prop} is not mocked`);
      return target[prop];
    },
  });
}

function message({ id, from, date, body, trash = false }) {
  return readOnly({
    getId: () => id, getFrom: () => from, getTo: () => "mario@mobiusintegration.com", getCc: () => "",
    getDate: () => new Date(date), getSubject: () => `Subject ${id}`, isUnread: () => true,
    getPlainBody: () => body, isInTrash: () => trash,
  }, "message");
}

function thread(id, msgs) {
  return readOnly({
    getId: () => id, getLabels: () => [{ getName: () => "Mobius outreach" }], isInInbox: () => true, isUnread: () => true,
    hasStarredMessages: () => false, isImportant: () => false, getMessages: () => msgs,
    getFirstMessageSubject: () => `Thread ${id}`, getLastMessageDate: () => msgs[msgs.length - 1].getDate(),
  }, "thread");
}

function sandbox({ props = { READ_TOKEN_SHA256: sha(SECRET) }, threads = [] } = {}) {
  const calls = { search: [], lock: 0 };
  const ctx = {
    Utilities: {
      DigestAlgorithm: { SHA_256: "sha256" }, Charset: { UTF_8: "utf8" },
      computeDigest: (_alg, s) => [...createHash("sha256").update(s, "utf8").digest()].map((b) => (b > 127 ? b - 256 : b)),
      formatDate: (d) => d.toISOString().slice(0, 10),
    },
    PropertiesService: { getScriptProperties: () => ({ getProperty: (k) => props[k] ?? null, setProperty() { throw new Error("no writes"); } }) },
    ContentService: { MimeType: { JSON: "json" }, createTextOutput: (s) => ({ body: s, setMimeType() { return this; } }) },
    LockService: { getScriptLock: () => { calls.lock++; return { waitLock() {}, releaseLock() {} }; } },
    Session: { getEffectiveUser: () => ({ getEmail: () => "Mario@MobiusIntegration.com" }) },
  };
  // GmailApp allows only `search`; any other call (send, createDraft, labels...) fails the test.
  ctx.GmailApp = new Proxy({}, { get(_t, prop) {
    if (prop === "search") return (q, s, m) => { calls.search.push({ q, start: s, max: m }); return threads.slice(0, m); };
    throw new Error(`GmailApp.${String(prop)} called`);
  } });
  vm.createContext(ctx);
  vm.runInContext(CODE, ctx);
  const post = (req) => JSON.parse(ctx.doPost({ postData: { contents: JSON.stringify(req) } }).body);
  return { post, calls };
}

test("recent refuses without the read secret, and the send token never unlocks it", () => {
  const { post, calls } = sandbox();
  assert.deepEqual(post({ action: "recent", token: "x".repeat(48) }), { ok: false, error: "unauthorized" });
  assert.deepEqual(post({ action: "recent" }), { ok: false, error: "unauthorized" });
  assert.equal(calls.search.length, 0);
  // No READ_TOKEN_SHA256 set: reading is off, whatever the token.
  const off = sandbox({ props: {} });
  assert.deepEqual(off.post({ action: "recent", token: SECRET }), { ok: false, error: "unauthorized" });
});

test("the read secret does not unlock send, poll or draft", () => {
  const { post, calls } = sandbox();
  for (const action of ["send", "poll", "draft", "ping"]) {
    assert.deepEqual(post({ action, token: SECRET, to: "a@b.com", subject: "x", body: "y" }), { ok: false, error: "unauthorized" });
  }
  assert.equal(calls.search.length, 0);
});

test("recent reads threads with bodies, only reads, and takes no lock", () => {
  const long = "word ".repeat(2000);
  const threads = [
    thread("t1", [
      message({ id: "m0", from: "old@x.com", date: "2026-12-01T00:00:00Z", body: "too old" }),
      message({ id: "m1", from: "Jen <jen@x.com>", date: "2026-12-09T12:00:00Z", body: "Hi\n\nsounds   good" }),
      message({ id: "m2", from: "me", date: "2026-12-09T13:00:00Z", body: long }),
      message({ id: "m3", from: "me", date: "2026-12-09T14:00:00Z", body: "in trash", trash: true }),
    ]),
    thread("t2", [message({ id: "m9", from: "old@y.com", date: "2026-11-01T00:00:00Z", body: "old only" })]),
  ];
  const { post, calls } = sandbox({ threads });
  const out = post({ action: "recent", token: SECRET, since: "2026-12-08T00:00:00Z", query: "from:jen@x.com\nfoo", max: 500 });
  assert.equal(out.ok, true);
  assert.equal(out.me, "mario@mobiusintegration.com");
  assert.equal(calls.lock, 0);
  assert.deepEqual(calls.search, [{ q: `(from:jen@x.com foo) after:${Date.parse("2026-12-08T00:00:00Z") / 1000} -in:spam -in:trash`, start: 0, max: 100 }]);
  assert.equal(out.threads.length, 1, "a thread with no message since `since` is left out");
  const t = out.threads[0];
  assert.deepEqual(t.labels, ["INBOX", "Mobius outreach", "UNREAD"]);
  assert.deepEqual(t.messages.map((m) => m.id), ["m1", "m2"]);
  assert.equal(t.messages[0].snippet, "Hi sounds good");
  assert.equal(t.messages[0].body, "Hi\n\nsounds   good");
  assert.equal(t.messages[1].body.length, 5000);
  assert.equal(t.messages[1].truncated, true);
});

test("recent: defaults, spam/trash opt-in, and bad input", () => {
  const { post, calls } = sandbox();
  assert.equal(post({ action: "recent", token: SECRET }).ok, true);
  assert.match(calls.search[0].q, /^after:\d+ -in:spam -in:trash$/);
  assert.equal(calls.search[0].max, 25);
  post({ action: "recent", token: SECRET, includeSpamTrash: true, max: 0 });
  assert.match(calls.search[1].q, / in:anywhere$/);
  assert.equal(calls.search[1].max, 25);
  assert.deepEqual(post({ action: "recent", token: SECRET, since: "not a date" }), { ok: false, error: "bad since" });
  assert.deepEqual(post({ action: "recent", token: SECRET, query: "q".repeat(501) }), { ok: false, error: "query too long" });
});

test("the message cap stops the read and says there is more", () => {
  const msgs = Array.from({ length: 120 }, (_, i) => message({ id: `m${i}`, from: "a@x.com", date: "2026-12-09T00:00:00Z", body: "x" }));
  const threads = [thread("a", msgs), thread("b", msgs), thread("c", msgs)];
  const { post } = sandbox({ threads });
  const out = post({ action: "recent", token: SECRET, since: "2026-12-01" });
  assert.equal(out.threads.reduce((n, t) => n + t.messages.length, 0), 300);
  assert.equal(out.more, true);
});

// ---------------------------------------------------------------------------
// The PC reader

test("loadConfig keeps set-up mailboxes and explains the rest", () => {
  const { ready, skipped } = loadConfig(JSON.stringify({ mailboxes: [
    { name: "mario", email: "mario@mobiusintegration.com", url: "https://script.google.com/macros/s/AKfy-123_x/exec", secret: SECRET },
    { name: "get1", email: "mario@getmobiusintegration.com", url: "", secret: "" },
    { name: "bad", url: "https://evil.example/exec", secret: SECRET },
    { name: "short", url: "https://script.google.com/a/macros/getmobiusintegration.com/s/abc/exec", secret: "short" },
  ] }));
  assert.deepEqual(ready.map((b) => b.name), ["mario"]);
  assert.deepEqual(skipped.map((s) => s.name), ["get1", "bad", "short"]);
  assert.match(skipped[0].why, /not set up/);
});

test("parseSince and parseArgs", () => {
  const now = Date.parse("2026-12-10T12:00:00Z");
  assert.equal(parseSince("3d", now).toISOString(), "2026-12-07T12:00:00.000Z");
  assert.equal(parseSince("12h", now).toISOString(), "2026-12-10T00:00:00.000Z");
  assert.equal(parseSince(null, now).toISOString(), "2026-12-09T12:00:00.000Z");
  assert.throws(() => parseSince("soon"));
  const o = parseArgs(["--since", "2d", "--max", "900", "--json", "--mailbox", "mario"]);
  assert.equal(o.max, 100);
  assert.equal(o.json, true);
  assert.equal(o.mailbox, "mario");
  assert.throws(() => parseArgs(["--send"]));
});

test("readAll calls every mailbox through the script, merges newest first, and survives one failing", async () => {
  // The fake "web app" is the real Code.gs in a sandbox.
  const boxes = {
    "https://script.google.com/macros/s/one/exec": sandbox({ threads: [thread("t1", [message({ id: "a", from: "a@x.com", date: "2026-12-09T10:00:00Z", body: "one" })])] }),
    "https://script.google.com/macros/s/two/exec": sandbox({ threads: [thread("t2", [message({ id: "b", from: "b@x.com", date: "2026-12-09T11:00:00Z", body: "two" })])] }),
  };
  const sent = [];
  const fakeFetch = async (url, init) => {
    sent.push({ url, init });
    if (!boxes[url]) return { status: 500, text: async () => "<html>error</html>" };
    return { status: 200, text: async () => JSON.stringify(boxes[url].post(JSON.parse(init.body))) };
  };
  const list = [
    { name: "one", email: "one@x.com", url: "https://script.google.com/macros/s/one/exec", secret: SECRET },
    { name: "two", email: "two@x.com", url: "https://script.google.com/macros/s/two/exec", secret: SECRET },
    { name: "down", email: "down@x.com", url: "https://script.google.com/macros/s/down/exec", secret: SECRET },
    { name: "wrong", email: "w@x.com", url: "https://script.google.com/macros/s/one/exec", secret: "z".repeat(40) },
  ];
  const res = await readAll(list, { since: new Date("2026-12-08T00:00:00Z"), max: 10 }, fakeFetch);
  assert.deepEqual(res.threads.map((t) => [t.mailbox, t.thread_id]), [["two", "t2"], ["one", "t1"]]);
  assert.deepEqual(res.mailboxes.map((m) => m.ok), [true, true, false, false]);
  assert.match(res.mailboxes[2].error, /not JSON/);
  assert.match(res.mailboxes[3].error, /^unauthorized/);
  assert.equal(sent[0].init.method, "POST");
  assert.equal(JSON.parse(sent[0].init.body).action, "recent");
  assert.ok(!sent[0].url.includes(SECRET), "the secret never goes in the URL");
  const text = summarize(res, [{ name: "get1", email: "mario@getmobiusintegration.com", why: "not set up yet" }]);
  assert.match(text, /✓ one <mario@mobiusintegration.com>: 1 thread/);
  assert.match(text, /✗ down <down@x.com>/);
  assert.match(text, /get1 .*skipped/);
  assert.ok(!text.includes(SECRET));
  assert.match(summarize(res, [], { full: true }), /--- 2026-12-09 11:00 {2}b@x.com/);
});

test("readMailbox reports a script error", async () => {
  const f = async () => ({ status: 200, text: async () => JSON.stringify({ ok: false, error: "bad since" }) });
  await assert.rejects(readMailbox({ url: "u", secret: SECRET }, { since: new Date() }, f), /bad since/);
});
