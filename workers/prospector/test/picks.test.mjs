import { readFileSync, readdirSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import assert from "node:assert/strict";
import test from "node:test";
import { handleDiscord } from "../src/discord.js";
import { maybeMorning } from "../src/picks.js";
import { doneStudioTurn, fallbackStudioTurns, nextStudioTurn } from "../src/studio-turns.js";

const migrations = new URL("../migrations/", import.meta.url);
const migrationNames = readdirSync(migrations).sort();
const ymd = "2026-11-30";
const overnight = new Date("2026-11-30T07:00:00Z");
const morning = new Date("2026-11-30T13:00:00Z");
const config = { admins: ["admin"], channels: { hq: "hq", "brand-studio": "studio" } };
const keyPair = await crypto.subtle.generateKey("Ed25519", true, ["sign", "verify"]);
const publicKey = Buffer.from(await crypto.subtle.exportKey("raw", keyPair.publicKey)).toString("hex");

function fixture(t, { beforeMigration = false } = {}) {
  const sqlite = new DatabaseSync(":memory:");
  t.after(() => sqlite.close());
  const migrate = (file) => sqlite.exec(readFileSync(new URL(file, migrations), "utf8"));
  for (const file of migrationNames.slice(0, beforeMigration ? migrationNames.indexOf("0016_picks.sql") : undefined)) migrate(file);
  const queries = [];
  const DB = {
    prepare(sql) {
      queries.push(sql);
      const stmt = sqlite.prepare(sql);
      let args = [];
      return {
        bind(...values) { args = values; return this; },
        first() { return stmt.get(...args); },
        all() { return { results: stmt.all(...args) }; },
        run() {
          const { changes, lastInsertRowid } = stmt.run(...args);
          return { meta: { changes, last_row_id: lastInsertRowid } };
        },
      };
    },
    batch(statements) {
      sqlite.exec("BEGIN");
      try {
        const results = statements.map((stmt) => stmt.run());
        sqlite.exec("COMMIT");
        return results;
      } catch (error) {
        sqlite.exec("ROLLBACK");
        throw error;
      }
    },
  };
  const env = { DB, DISCORD_APP_ID: "app", DISCORD_PUBLIC_KEY: publicKey, DISCORD_BOT_TOKEN: "YXBw.fake.test" };
  const setMeta = (key, value) => sqlite.prepare("INSERT OR REPLACE INTO meta(key,value) VALUES (?,?)").run(key, value);
  setMeta("discord", JSON.stringify(config));
  const enable = () => setMeta("morning_card", "1");
  const wake = () => setMeta("studio_pc_seen", new Date().toISOString());
  const calls = [];
  const oldFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = oldFetch; });
  globalThis.fetch = async (url, { method, body }) => {
    assert.ok(url.startsWith("https://discord.com/api/v10/"));
    calls.push({ url, method, ...JSON.parse(body) });
    return Response.json({ id: String(calls.length) });
  };
  return { sqlite, env, queries, calls, enable, wake, setMeta, migrate };
}

async function click(env, customId, { admin = true, message = "2" } = {}) {
  const data = JSON.stringify({
    type: 3, data: { custom_id: customId }, member: { user: { id: admin ? "admin" : "other" } },
    channel_id: "hq", message: { id: message }, token: "test-interaction",
  });
  const timestamp = String(Math.floor(Date.now() / 1000));
  const sig = await crypto.subtle.sign("Ed25519", keyPair.privateKey, new TextEncoder().encode(timestamp + data));
  const waits = [];
  const response = await handleDiscord(new Request("https://example.test/discord/interactions", {
    method: "POST",
    headers: { "x-signature-ed25519": Buffer.from(sig).toString("hex"), "x-signature-timestamp": timestamp },
    body: data,
  }), env, { waitUntil: (promise) => waits.push(promise) });
  const ack = await response.json();
  if (admin) assert.deepEqual(ack, { type: 6 });
  else assert.equal(ack.data.flags, 64);
  await Promise.all(waits);
}

const option = (kind, text = "a quick question", why = "short and specific") => ({ kind, text, why });
const ids = (call) => call.components.flatMap((row) => row.components.map((button) => button.custom_id));

test("the switch off makes only the switch query and no Discord calls before migration", async (t) => {
  const { env, queries, calls, setMeta } = fixture(t, { beforeMigration: true });
  await maybeMorning(env, morning);
  setMeta("morning_card", "0");
  await maybeMorning(env, morning);
  assert.deepEqual(queries, Array(2).fill("SELECT value FROM meta WHERE key=?"));
  assert.deepEqual(calls, []);
});

test("queues once from 02:00 Eastern only with a live PC and gives the helper its strict schema and high effort", async (t) => {
  const { env, sqlite, calls, enable, wake } = fixture(t);
  enable();
  await maybeMorning(env, overnight);
  wake();
  await maybeMorning(env, new Date(overnight - 60_000));
  await maybeMorning(env, new Date("2026-11-30T22:00:00Z"));
  assert.equal(sqlite.prepare("SELECT COUNT(*) AS n FROM studio_turns").get().n, 0);
  assert.equal(calls.length, 1);
  await Promise.all([maybeMorning(env, overnight), maybeMorning(env, overnight)]);
  const turn = sqlite.prepare("SELECT * FROM studio_turns").all();
  assert.equal(turn.length, 1);
  assert.equal(turn[0].role, ymd);
  assert.equal(turn[0].step, "daily");
  assert.equal(turn[0].deep, 1);
  assert.equal(turn[0].state, "pending");
  assert.equal(sqlite.prepare("SELECT value FROM meta WHERE key=?").get("picks_queued_" + ymd).value, "1");
  const task = await nextStudioTurn(env);
  assert.equal(task.kind, "picks");
  assert.equal(task.deep, true);
  assert.ok(task.prompt.length < 6000);
  assert.match(task.prompt, /exactly 10 options: 5 subject_line, 3 opener .* 2 post_idea/);
  assert.match(task.prompt, /Don't repeat these/);
  assert.equal(task.schema.additionalProperties, false);
  assert.deepEqual(task.schema.required, ["options"]);
  assert.equal(task.schema.properties.options.items.additionalProperties, false);
  assert.deepEqual(task.schema.properties.options.items.required, ["kind", "text", "why"]);
  assert.deepEqual(task.schema.properties.options.items.properties.kind.enum, ["subject_line", "opener", "post_idea"]);
});

test("normalizes options, drops bad values, caps batches and waits until the card to post", async (t) => {
  const { env, sqlite, calls, enable, wake } = fixture(t);
  enable();
  wake();
  await maybeMorning(env, overnight);
  const { id } = await nextStudioTurn(env);
  const options = [
    null, option("other"), option("toString"), option("opener", "  "), option("opener", 24),
    option("opener", "x".repeat(200), "y".repeat(200)), ...Array.from({ length: 12 }, () => option("post_idea", "z".repeat(140))),
  ];
  assert.equal(await doneStudioTurn(env, id, JSON.stringify({ options })), true);
  const rows = sqlite.prepare("SELECT * FROM picks ORDER BY n").all();
  assert.equal(rows.length, 10);
  assert.equal(rows[0].n, 1);
  assert.equal(rows[0].text.length, 140);
  assert.equal(rows[0].why.length, 100);
  assert.equal(rows[9].n, 10);
  assert.equal(sqlite.prepare("SELECT state FROM studio_turns WHERE id=?").get(id).state, "done");
  assert.equal(await doneStudioTurn(env, id, { options }), false);
  assert.equal(calls.length, 0);
  await Promise.all([maybeMorning(env, morning), maybeMorning(env, morning)]);
  await maybeMorning(env, morning);
  assert.equal(calls.length, 2);
  assert.match(calls[0].content, /Codex: Picks below/);
  assert.ok(calls[1].content.length < 2000);
  assert.match(calls[1].content, /\*\*10\.\*\* .*?\n\*post idea\*/);
  assert.deepEqual(calls[1].components.map((row) => row.components.length), [5, 5, 2]);
});

test("the card uses the previous send day, reports real click and test tallies, and strips private links", async (t) => {
  const { env, sqlite, calls, enable } = fixture(t);
  enable();
  sqlite.exec(`
    INSERT INTO prospects (id, osm_key, domain, website, name, category)
      VALUES (1,'a','a.test','https://a.test','A Shop','auto'), (2,'b','b.test','https://b.test','B Shop','auto'),
             (3,'c','c.test','https://c.test','C Shop https://mobiusintegration.com/ops/b/test/bearer','auto');
    INSERT INTO outreach (id,prospect_id,digest_date,founder_status,sent_via,sent_at,variant,angle,replied_at,bounced_at,auto_state)
      VALUES (1,1,'2026-11-25','sent','auto','2026-11-25 15:00:00','A','client','2026-11-25 18:00:00',NULL,'sent'),
             (2,2,'2026-11-25','sent','auto','2026-11-26 05:00:00','B','client',NULL,'2026-11-25 18:00:00','sent'),
             (3,3,'2026-11-25','drafted',NULL,NULL,NULL,NULL,NULL,NULL,'held');
    INSERT INTO touches (outreach_id,prospect_id,n,due_at,state,sent_at)
      VALUES (1,1,1,'2026-11-25 15:00:00','sent','2026-11-25 16:00:00');
    INSERT INTO replies (prospect_id,msg_id,received_at) VALUES (1,'test','2026-11-25 18:00:00');
    INSERT INTO clicks (code,outreach_id,prospect_id,clicked_at,likely_bot,ua_kind)
      VALUES ('a',1,1,'2026-11-25 16:00:00',0,'human'),
             ('b',2,2,'2026-11-25 16:00:00',1,'bot');
  `);
  const addHeld = sqlite.prepare("INSERT INTO prospects (id,osm_key,domain,website,name,category) VALUES (?,?,?,?,?,'auto')");
  const addOutreach = sqlite.prepare("INSERT INTO outreach (prospect_id,digest_date,auto_state) VALUES (?,'2026-11-25','held')");
  for (let i = 4; i < 30; i++) {
    addHeld.run(i, "osm" + i, i + ".test", "https://" + i + ".test", "Shop " + i + " " + "Z".repeat(150));
    addOutreach.run(i);
  }
  await maybeMorning(env, new Date(morning - 60_000));
  assert.equal(calls.length, 0);
  await maybeMorning(env, morning);
  const [{ content, url }] = calls;
  assert.equal(url, "https://discord.com/api/v10/channels/hq/messages");
  assert.ok(content.length < 1800);
  assert.doesNotMatch(content, /\/ops\/|bearer/);
  assert.match(content, /Yesterday \(2026-11-25\)\n1 first emails sent, 1 follow-ups sent, 1 real clicks, 1 replies, 1 bounces/);
  assert.match(content, /A: drafted subject — 1 \/ 1 \/ 1/);
  assert.match(content, /B: Question about \[business\]'s website — 1 \/ 0 \/ 0/);
  assert.match(content, /By angle.*\nclient — 2 \/ 1 \/ 1/);
  assert.match(content, /Needs you: C Shop.*\nTap Skip or Re-check in #approvals/);
  assert.match(content, /No picks yet: your PC was off overnight\. They'll post when it's on\./);
});

test("the card posts once while offline and late Codex results post as soon as saved", async (t) => {
  const { env, calls, enable, wake } = fixture(t);
  enable();
  await maybeMorning(env, morning);
  assert.doesNotMatch(calls[0].content, /Tests so far/);
  wake();
  await maybeMorning(env, morning);
  assert.equal(calls.length, 1);
  const turn = await nextStudioTurn(env);
  assert.equal(await doneStudioTurn(env, turn.id, { options: [option("opener")] }), true);
  assert.match(calls[1].content, /\*\*1\.\*\* a quick question\n\*opener\*\nshort and specific/);
  await maybeMorning(env, morning);
  assert.equal(calls.length, 2);
});

test("retries after lost delivery writes send the same Discord nonces and record the existing messages", async (t) => {
  const { env, sqlite, calls, enable, wake } = fixture(t);
  enable();
  wake();
  await maybeMorning(env, overnight);
  const turn = await nextStudioTurn(env);
  assert.equal(await doneStudioTurn(env, turn.id, { options: [option("opener")] }), true);
  sqlite.exec(`
    CREATE TRIGGER lose_delivery BEFORE UPDATE ON meta
    WHEN NEW.value GLOB 'sent:*' BEGIN SELECT RAISE(IGNORE); END;
  `);
  const fetch = globalThis.fetch;
  const messages = new Map();
  globalThis.fetch = async (url, request) => {
    const response = await fetch(url, request);
    const { nonce, enforce_nonce } = JSON.parse(request.body);
    assert.ok(nonce?.length <= 25);
    assert.equal(enforce_nonce, true);
    if (!messages.has(nonce)) messages.set(nonce, await response.json());
    return Response.json(messages.get(nonce));
  };
  await maybeMorning(env, morning);
  sqlite.exec(`
    DROP TRIGGER lose_delivery;
    UPDATE meta SET value='posting:1000000000000' WHERE value GLOB 'posting:*';
  `);
  await maybeMorning(env, morning);
  assert.deepEqual(calls.map(({ nonce }) => nonce), ["mc20261130", `pb${turn.id}`, "mc20261130", `pb${turn.id}`]);
  const delivery = sqlite.prepare("SELECT value FROM meta WHERE key=?");
  assert.equal(delivery.get("morning_card_" + ymd).value, "sent:1");
  assert.equal(delivery.get("picks_posted_" + turn.id).value, "sent:2");
});

test("after today's card, retries undelivered done batches from the prior three Eastern dates", async (t) => {
  const { env, sqlite, calls, enable, setMeta } = fixture(t);
  enable();
  const addTurn = sqlite.prepare("INSERT INTO studio_turns (input,kind,role,state) VALUES ('','picks',?,?)");
  const addPick = sqlite.prepare("INSERT INTO picks (ymd,batch,n,kind,text) VALUES (?,?,1,'opener',?)");
  const seed = (date, text, card, state = "done") => {
    const batch = addTurn.run(date, state).lastInsertRowid;
    addPick.run(date, batch, text);
    setMeta("morning_card_" + date, card);
    return batch;
  };
  const yesterday = seed(ymd, "yesterday's pick", "sent:100");
  const thirdDay = seed("2026-11-28", "third day's pick", "sent:101");
  seed("2026-11-27", "too old", "sent:102");
  seed("2026-11-29", "card still pending", "posting:1000000000000");
  const delivered = seed(ymd, "already sent", "sent:100");
  setMeta("picks_posted_" + delivered, "sent:103");
  seed(ymd, "unfinished", "sent:100", "claimed");

  const nextMorning = new Date("2026-12-01T13:00:00Z");
  await maybeMorning(env, nextMorning);
  await maybeMorning(env, nextMorning);
  assert.deepEqual(calls.map(({ nonce }) => nonce), ["mc20261201", `pb${thirdDay}`, `pb${yesterday}`]);
  assert.match(calls[2].content, /yesterday's pick/);
  assert.ok(ids(calls[2]).includes("pick:more:" + ymd));
});

test("invalid JSON returns false and failed, timed out and capped picks fall back without using AI or Brand Studio", async (t) => {
  const { env, sqlite, calls, enable, wake } = fixture(t);
  env.AI = { run: () => assert.fail("picks must never use Cloudflare AI") };
  enable();
  wake();
  await maybeMorning(env, overnight);
  const turn = await nextStudioTurn(env);
  assert.equal(await doneStudioTurn(env, turn.id, "invalid JSON"), false);
  const state = sqlite.prepare("SELECT state,note FROM studio_turns WHERE id=?");
  assert.deepEqual({ ...state.get(turn.id) }, { state: "fallback", note: "Codex returned invalid picks JSON" });
  assert.equal(sqlite.prepare("SELECT COUNT(*) AS n FROM picks").get().n, 0);
  sqlite.exec("INSERT INTO studio_turns (input,kind,created_at) VALUES ('','picks',datetime('now','-5 minutes'))");
  await fallbackStudioTurns(env);
  assert.deepEqual({ ...state.get(2) }, { state: "fallback", note: "Turn exceeded four minutes" });
  env.STUDIO_MAX_CALLS_PER_DAY = "0";
  sqlite.prepare("INSERT INTO studio_turns (input,kind,role) VALUES ('','picks',?)").run(ymd);
  assert.equal(await nextStudioTurn(env), null);
  assert.deepEqual({ ...state.get(3) }, { state: "fallback", note: "Daily call cap" });
  assert.equal(calls.length, 0);
  await maybeMorning(env, morning);
  assert.match(calls[0].content, /No picks yet: Daily call cap/);
});

test("Keep is admin-only, writes only to picks, and leaves the other buttons", async (t) => {
  const { env, sqlite, calls, queries, enable, wake } = fixture(t);
  enable();
  wake();
  await maybeMorning(env, morning);
  const turn = await nextStudioTurn(env);
  await doneStudioTurn(env, turn.id, { options: [option("subject_line"), option("opener"), option("post_idea")] });
  await click(env, "pick:keep:1", { admin: false });
  assert.equal(calls.length, 2);
  await click(env, "pick:keep:1");
  assert.equal(calls[2].method, "PATCH");
  assert.deepEqual(ids(calls[2]), ids(calls[1]));
  assert.deepEqual(calls[2].components[0].components[0], { type: 2, style: 2, label: "Kept 1", custom_id: "pick:keep:1", disabled: true });
  await click(env, "pick:keep:1");
  await click(env, "pick:keep:2");
  await click(env, "pick:keep:3");
  assert.equal(sqlite.prepare("SELECT COUNT(*) AS n FROM library").get().n, 0);
  assert.ok(queries.every((sql) => !/\blibrary\b/i.test(sql)));
  assert.equal(sqlite.prepare("SELECT COUNT(*) AS n FROM picks WHERE state='kept'").get().n, 3);
});

test("Keep caps the refresh at three PATCH attempts when pick states keep changing", async (t) => {
  const { env, sqlite, calls, enable, wake } = fixture(t);
  enable();
  wake();
  await maybeMorning(env, morning);
  const turn = await nextStudioTurn(env);
  await doneStudioTurn(env, turn.id, { options: [option("opener"), option("subject_line")] });
  const fetch = globalThis.fetch;
  let attempts = 0;
  globalThis.fetch = async (url, request) => {
    if (request.method === "PATCH" && ++attempts <= 3) {
      const state = attempts % 2 ? "kept" : "pending";
      sqlite.prepare("UPDATE picks SET state=? WHERE id=2").run(state);
    }
    return fetch(url, request);
  };
  await click(env, "pick:keep:1");
  assert.equal(attempts, 3);
  assert.deepEqual(calls.slice(2).map((call) => call.components[0].components[1].label), ["Keep 2", "Kept 2", "Keep 2"]);
});

test("More reports an offline PC, includes kept examples, and limits concurrent requests to two", async (t) => {
  const { env, sqlite, calls, enable, wake, setMeta } = fixture(t);
  enable();
  wake();
  await maybeMorning(env, morning);
  const turn = await nextStudioTurn(env);
  await doneStudioTurn(env, turn.id, { options: [option("opener", "my kept example")] });
  await click(env, "pick:keep:1");
  setMeta("studio_pc_seen", "2000-01-01");
  await click(env, "pick:more:" + ymd);
  assert.equal(calls.at(-1).content, "PC is off");
  assert.equal(calls.at(-1).flags, 64);
  wake();
  await Promise.all(Array.from({ length: 3 }, () => click(env, "pick:more:" + ymd)));
  const more = sqlite.prepare("SELECT prompt,deep FROM studio_turns WHERE role=? AND step='more'").all(ymd);
  assert.equal(more.length, 2);
  assert.ok(more.every(({prompt, deep}) => deep === 1 && prompt.includes("opener: my kept example")));
  assert.equal(calls.at(-1).content, "That's the limit for today");
  assert.equal(calls.at(-1).flags, 64);
  assert.match(calls.at(-1).url, /\/webhooks\/app\/test-interaction$/);
});

test("None drops pending picks across batches on the date and removes their Keep buttons", async (t) => {
  const { env, sqlite, calls, enable, wake } = fixture(t);
  enable();
  wake();
  await maybeMorning(env, morning);
  const first = await nextStudioTurn(env);
  await doneStudioTurn(env, first.id, { options: [option("opener"), option("subject_line")] });
  await click(env, "pick:keep:1");
  await click(env, "pick:more:" + ymd);
  const more = await nextStudioTurn(env);
  await doneStudioTurn(env, more.id, { options: [option("post_idea")] });
  sqlite.exec("INSERT INTO picks (ymd,batch,n,kind,text) VALUES ('2026-12-01',99,1,'opener','next day')");
  await click(env, "pick:none:" + ymd, { message: "4" });
  assert.deepEqual(sqlite.prepare("SELECT state FROM picks ORDER BY id").all().map((row) => row.state), ["kept", "dropped", "dropped", "pending"]);
  assert.deepEqual(calls.slice(-2).map((call) => call.url.split("/").at(-1)), ["2", "4"]);
  for (const call of calls.slice(-2)) assert.deepEqual(ids(call), ["pick:more:" + ymd, "pick:none:" + ymd]);
  await click(env, "pick:keep:2");
  assert.equal(sqlite.prepare("SELECT COUNT(*) AS n FROM library").get().n, 0);
  assert.deepEqual(ids(calls.at(-1)), ["pick:more:" + ymd, "pick:none:" + ymd]);
});

test("0016 creates only picks and its indexes, leaving legacy schema, rows and sequences untouched", async (t) => {
  const { sqlite, migrate } = fixture(t, { beforeMigration: true });
  sqlite.exec(`
    INSERT INTO library (id,kind,title,body,source,source_ref,state,used_at)
      VALUES (7,'design','Art','Body','builder','4','used','2026-01-01'), (10,'design','Art','Body','builder','5','used',NULL);
    DELETE FROM library WHERE id=10;
    INSERT INTO studio_turns (id,input,kind,prompt,source_seq) VALUES (5,'keep','office','work',2),(9,'delete','studio',NULL,0);
    DELETE FROM studio_turns WHERE id=9;
  `);
  const schema = () => sqlite.prepare("SELECT * FROM sqlite_schema ORDER BY name").all();
  const legacy = schema();
  const sequences = () => sqlite.prepare("SELECT * FROM sqlite_sequence ORDER BY name").all();
  const before = sequences();
  migrate("0016_picks.sql");
  const added = schema().filter((row) => row.tbl_name === "picks");
  assert.deepEqual(added.map(({ name, type }) => [name, type]), [
    ["picks", "table"], ["picks_ymd", "index"], ["sqlite_autoindex_picks_1", "index"],
  ]);
  assert.deepEqual(schema().filter((row) => row.tbl_name !== "picks"), legacy);
  assert.deepEqual(sequences(), before);
  assert.deepEqual({ ...sqlite.prepare("SELECT id,state,used_at FROM library").get() }, { id: 7, state: "used", used_at: "2026-01-01" });
  assert.deepEqual({ ...sqlite.prepare("SELECT id,kind,prompt,source_seq FROM studio_turns").get() }, { id: 5, kind: "office", prompt: "work", source_seq: 2 });
  const add = sqlite.prepare("INSERT INTO picks (ymd,batch,n,kind,text) VALUES (?,5,1,'opener','hello')");
  add.run(ymd);
  assert.throws(() => add.run(ymd), /UNIQUE constraint failed: picks.batch, picks.n/);
});
