import { discordApi, discordButtons, discordConfig, discordSend } from "./discord.js";
import { addDays, etParts, etToUtc, isSendDay, sqlTime } from "./outbox-rules.js";
import { failStudioTurn, pcAlive } from "./studio-turns.js";
import { formActivityLine } from "./forms.js";

const labels = { subject_line: "subject line", opener: "opener", post_idea: "post idea" };
const schema = {
  type: "object",
  additionalProperties: false,
  required: ["options"],
  properties: {
    options: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["kind", "text", "why"],
        properties: {
          kind: { type: "string", enum: Object.keys(labels) },
          text: { type: "string" },
          why: { type: "string" },
        },
      },
    },
  },
};
const schemaJson = JSON.stringify(schema);
const cardKey = (ymd) => `morning_card_${ymd}`;
const batchKey = (id) => `picks_posted_${id}`;
const meta = async (db, key) => (await db.prepare("SELECT value FROM meta WHERE key=?").bind(key).first())?.value;
const enabled = async (env) => await meta(env.DB, "morning_card") === "1";
const posted = (value) => value?.startsWith("sent:");
const changes = (result) => Number(result.meta?.changes || 0);
const clip = (value, limit) => value.slice(0, limit).replace(/[\uD800-\uDBFF]$/, "");
const oneLine = (value) => String(value ?? "")
  .replace(/(?:(?:https?:\/\/)?mobiusintegration\.com)?\/ops\/[^\s<>]*/gi, "[private link]")
  .replace(/\s+/g, " ").trim();
const markdown = (value) => value.replace(/([*_~|<>\x60\\])/g, "\\$1");

async function tally(db, field) {
  return (await db.prepare(`SELECT o.${field} AS label, COUNT(*) AS sent,
    SUM(EXISTS (SELECT 1 FROM clicks k WHERE k.outreach_id=o.id AND k.likely_bot=0)) AS clicked,
    SUM(o.replied_at IS NOT NULL) AS replied
    FROM outreach o WHERE o.founder_status='sent' AND o.${field} IS NOT NULL
    GROUP BY o.${field} ORDER BY o.${field}`).all()).results;
}

const variantLabels = { A: "A: drafted subject", B: "B: Question about [business]'s website" };

function fitRows(rows, separator, limit) {
  const fits = [];
  let used = 0;
  for (const row of rows) {
    const width = row.length + (fits.length ? separator.length : 0);
    if (used + width > limit) break;
    fits.push(row);
    used += width;
  }
  if (fits.length === rows.length) return fits.join(separator);
  return clip(fits.join(separator), limit - 2) + " …";
}

async function testTallies(db) {
  const [variants, angles] = await Promise.all([tally(db, "variant"), tally(db, "angle")]);
  const format = (heading, rows, names, limit) => rows.length
    ? `${heading} (sent / clicked / replied)\n${fitRows(rows.map(({label, sent, clicked, replied}) =>
      `${Object.hasOwn(names, label) ? names[label] : clip(oneLine(label), 60)} — ${sent} / ${clicked} / ${replied}`
    ), "\n", limit)}`
    : "";
  return [
    format("Subject line test", variants, variantLabels, 350),
    format("By angle", angles, {}, 500),
  ].filter(Boolean);
}

async function pickPrompt(db, step) {
  const [tests, keeps] = await Promise.all([
    testTallies(db),
    db.prepare("SELECT kind,text FROM picks WHERE state='kept' ORDER BY id DESC LIMIT 10").all(),
  ]);
  return [
    "Never invent clients, results, numbers, reviews, testimonials or guarantees.",
    'No fear selling: no lawsuits, ADA letters, fines or deadlines, and never use "Not secure", "security warning", "alert" or "urgent".',
    "The domain is mobiusintegration.com (singular). Write for small Tampa Bay business owners, in plain words that sound like a person.",
    "Subject lines are lowercase-friendly and under 60 characters, with no clickbait and no emoji.",
    "",
    "Mobius Integration is a local tech partner for small businesses in Tampa Bay.",
    "We take repeat busywork off their plate: bookings, reminders, review requests and follow-ups.",
    "",
    ...tests,
    "",
    "Mario's last 10 kept picks show his taste. Don't repeat these.",
    ...keeps.results.map(({kind, text}) => `${kind}: ${clip(oneLine(text), 140)}`),
    "",
    step === "more" ? "Draft fresh options like the ones Mario kept." : "Draft today's options.",
    "Return exactly 10 options: 5 subject_line, 3 opener (the first line of a cold email), and 2 post_idea (a short LinkedIn post idea). Give a short why for each.",
  ].join("\n");
}

async function queueDaily(env, ymd) {
  const db = env.DB;
  const key = `picks_queued_${ymd}`;
  if (await meta(db, key) || !await pcAlive(env)) return;
  const prompt = await pickPrompt(db, "daily");
  await db.batch([
    db.prepare(`INSERT INTO studio_turns (input,deep,state,kind,role,step,prompt,schema_json)
      SELECT '',1,'pending','picks',?,'daily',?,? WHERE NOT EXISTS (SELECT 1 FROM meta WHERE key=?)`)
      .bind(ymd, prompt, schemaJson, key),
    db.prepare("INSERT INTO meta(key,value) VALUES (?,'1') ON CONFLICT(key) DO NOTHING").bind(key),
  ]);
}

async function queueMore(env, ymd) {
  if (!await pcAlive(env)) return "PC is off";
  const prompt = await pickPrompt(env.DB, "more");
  const turn = await env.DB.prepare(`INSERT INTO studio_turns (input,deep,state,kind,role,step,prompt,schema_json)
    SELECT '',1,'pending','picks',?,'more',?,?
    WHERE (SELECT COUNT(*) FROM studio_turns WHERE kind='picks' AND role=? AND step='more') < 2`)
    .bind(ymd, prompt, schemaJson, ymd).run();
  if (!changes(turn)) return "That's the limit for today";
}

async function previousDayCounts(db, ymd) {
  let prev = addDays(ymd, -1);
  while (!isSendDay(prev)) prev = addDays(prev, -1);
  const from = sqlTime(etToUtc(prev, 0));
  const to = sqlTime(etToUtc(addDays(prev, 1), 0));
  const [initial, follows, reply, bounce, clicked, forms] = await Promise.all([
    db.prepare("SELECT p.name,p.id FROM outreach o JOIN prospects p ON p.id=o.prospect_id WHERE o.sent_via='auto' AND o.sent_at>=? AND o.sent_at<?").bind(from,to).all(),
    db.prepare("SELECT p.name,p.id,t.n FROM touches t JOIN outreach o ON o.id=t.outreach_id JOIN prospects p ON p.id=t.prospect_id WHERE t.state='sent' AND t.sent_at>=? AND t.sent_at<?").bind(from,to).all(),
    db.prepare("SELECT COUNT(*) AS n FROM replies WHERE received_at>=? AND received_at<? AND COALESCE(intent,'')<>'auto_reply'").bind(from,to).first(),
    db.prepare("SELECT COUNT(*) AS n FROM outreach WHERE bounced_at>=? AND bounced_at<?").bind(from,to).first(),
    db.prepare("SELECT DISTINCT p.name FROM clicks k JOIN prospects p ON p.id=k.prospect_id WHERE k.likely_bot=0 AND k.clicked_at>=? AND k.clicked_at<? ORDER BY p.name").bind(from,to).all(),
    formActivityLine(db, from, sqlTime(etToUtc(ymd, 0))),
  ]);
  return `Yesterday (${prev})\n${initial.results.length} first emails sent, ${follows.results.length} follow-ups sent, ${clicked.results.length} real clicks, ${reply.n} replies, ${bounce.n} bounces${forms ? "\n" + forms : ""}`;
}

async function codexNote(env, ymd) {
  const db = env.DB;
  if (await db.prepare("SELECT 1 FROM picks WHERE ymd=? LIMIT 1").bind(ymd).first()) return "Picks below";
  const turn = await db.prepare("SELECT state,note FROM studio_turns WHERE kind='picks' AND role=? ORDER BY id DESC LIMIT 1").bind(ymd).first();
  if (turn?.note) return `No picks yet: ${clip(oneLine(turn.note), 250)}`;
  if (turn?.state === "pending" || turn?.state === "claimed" || await pcAlive(env)) return "Picks are in progress. They'll post when ready.";
  return "No picks yet: your PC was off overnight. They'll post when it's on.";
}

async function cardContent(env, ymd) {
  const db = env.DB;
  const [yesterday, tests, held, note] = await Promise.all([
    previousDayCounts(db, ymd),
    testTallies(db),
    db.prepare("SELECT DISTINCT p.name FROM outreach o JOIN prospects p ON p.id=o.prospect_id WHERE o.auto_state='held' ORDER BY p.name").all(),
    codexNote(env, ymd),
  ]);
  const top = [yesterday, ...(tests.length ? [`Tests so far\n${tests.join("\n")}`] : [])].join("\n\n");
  const bottom = `Codex: ${note}`;
  const heading = "Needs you: ";
  const instructions = "\nTap Skip or Re-check in #approvals.";
  const limit = 1799 - top.length - bottom.length - heading.length - instructions.length - 4;
  const needs = held.results.length
    ? heading + fitRows(held.results.map(({name}) => clip(oneLine(name), 180)), ", ", limit) + instructions
    : heading + "No held emails.";
  return [top, needs, bottom].join("\n\n");
}

// The cron and the PC completion can both try to post the same batch.
async function postOnce(env, key, payload) {
  const db = env.DB;
  const claim = `posting:${Date.now()}${crypto.randomUUID()}`;
  const cutoff = `posting:${Date.now() - 120_000}`;
  const result = await db.prepare(`INSERT INTO meta (key,value) VALUES (?,?)
    ON CONFLICT(key) DO UPDATE SET value=excluded.value
    WHERE meta.value LIKE 'posting:%' AND meta.value < ?`).bind(key, claim, cutoff).run();
  if (!changes(result)) return false;
  const message = await discordSend(env, "hq", { ...payload, enforce_nonce: true });
  if (message?.id) {
    await db.prepare("UPDATE meta SET value=? WHERE key=? AND value=?").bind(`sent:${message.id}`, key, claim).run();
    return message.id;
  }
  await db.prepare("DELETE FROM meta WHERE key=? AND value=?").bind(key, claim).run();
  return false;
}

function pickComponents(rows, ymd) {
  const keeps = rows[0]?.dismissed ? [] : rows.filter(({state}) => state !== "dropped");
  const components = discordButtons(keeps.map(({id, n, state}) => ({
    id: `pick:keep:${id}`,
    label: state === "kept" ? `Kept ${n}` : `Keep ${n}`,
    style: state === "kept" ? 2 : 1,
  })));
  const kept = new Set(keeps.filter(({state}) => state === "kept").map(({id}) => `pick:keep:${id}`));
  for (const row of components) {
    for (const button of row.components) if (kept.has(button.custom_id)) button.disabled = true;
  }
  return components.concat(discordButtons([
    { id: `pick:more:${ymd}`, label: "More like my keeps" },
    { id: `pick:none:${ymd}`, label: "None of these" },
  ]));
}

function pickContent(rows) {
  const primary = rows.map(({n, text, kind}) => `**${n}.** ${clip(markdown(text), 145)}\n*${labels[kind]}*`);
  let room = 1999 - primary.join("\n\n").length;
  return primary.map((line, index) => {
    const why = rows[index].why;
    if (!why) return line;
    const extra = `\n${markdown(why)}`;
    if (extra.length > room) return line;
    room -= extra.length;
    return line + extra;
  }).join("\n\n");
}

const batchRows = async (db, id) => (await db.prepare(`SELECT p.id,p.n,p.kind,p.text,p.why,p.state,m.value AS dismissed
  FROM picks p LEFT JOIN meta m ON m.key='picks_dismissed_' || p.batch WHERE p.batch=? ORDER BY p.n`).bind(id).all()).results;

async function postBatch(env, ymd, id) {
  const key = batchKey(id);
  if (posted(await meta(env.DB, key))) return;
  const rows = await batchRows(env.DB, id);
  if (!rows.length) return;
  const message = await postOnce(env, key, {
    content: pickContent(rows),
    components: pickComponents(rows, ymd),
    nonce: `pb${id}`,
  });
  if (message && !rows[0].dismissed && (await batchRows(env.DB, id))[0]?.dismissed) {
    const channel = (await discordConfig(env)).channels?.hq;
    if (channel) await refreshButtons(env, channel, message, ymd, id);
  }
}

export async function maybeMorning(env, now = new Date()) {
  if (!await enabled(env)) return;
  const { ymd, h } = etParts(now);
  const sendDay = isSendDay(ymd);
  if (sendDay && h >= 2 && h < 17) await queueDaily(env, ymd);
  if (!(await discordConfig(env)).channels?.hq) return;
  const db = env.DB;
  if (sendDay && h >= 8) {
    const key = cardKey(ymd);
    const cardPosted = posted(await meta(db, key)) || await postOnce(env, key, {
      content: await cardContent(env, ymd),
      nonce: `mc${ymd.replaceAll("-", "")}`,
    });
    if (cardPosted) {
      const batches = await db.prepare("SELECT id FROM studio_turns WHERE kind='picks' AND role=? AND state='done' ORDER BY id").bind(ymd).all();
      for (const { id } of batches.results) await postBatch(env, ymd, id);
    }
  }
  const missed = await db.prepare(`SELECT t.id,t.role FROM studio_turns t
    JOIN meta card ON card.key='morning_card_' || t.role AND card.value GLOB 'sent:*'
    LEFT JOIN meta batch ON batch.key='picks_posted_' || t.id AND batch.value GLOB 'sent:*'
    WHERE t.kind='picks' AND t.state='done' AND t.role>=? AND t.role<? AND batch.key IS NULL
    ORDER BY t.role,t.id`).bind(addDays(ymd, -3), ymd).all();
  for (const { id, role } of missed.results) await postBatch(env, role, id);
}

function parseOptions(raw) {
  let result;
  try { result = typeof raw === "string" ? JSON.parse(raw) : raw; } catch { return null; }
  if (!Array.isArray(result?.options)) return null;
  const options = [];
  for (const option of result.options) {
    if (typeof option?.kind !== "string" || !Object.hasOwn(labels, option.kind) || typeof option.text !== "string") continue;
    const text = clip(oneLine(option.text), 140);
    if (!text) continue;
    options.push({ kind: option.kind, text, why: typeof option.why === "string" ? clip(oneLine(option.why), 100) : "" });
    if (options.length === 10) break;
  }
  return options.length ? options : null;
}

export async function savePicksResult(env, turn, raw) {
  if (!await enabled(env)) return false;
  const options = parseOptions(raw);
  if (!options) {
    await failStudioTurn(env, turn.id, "Codex returned invalid picks JSON");
    return false;
  }
  const db = env.DB;
  const results = await db.batch([
    ...options.map(({ kind, text, why }, i) => db.prepare(`INSERT INTO picks (ymd,batch,n,kind,text,why)
      SELECT role,id,?,?,?,? FROM studio_turns WHERE id=? AND state='claimed'`)
      .bind(i + 1, kind, text, why, turn.id)),
    db.prepare("UPDATE studio_turns SET state='done',done_at=datetime('now') WHERE id=? AND state='claimed'").bind(turn.id),
  ]);
  if (!changes(results.at(-1))) return false;
  try {
    if (posted(await meta(db, cardKey(turn.role)))) await postBatch(env, turn.role, turn.id);
  } catch (e) {
    console.error("prospector: picks post failed:", e?.message || "unknown error");
  }
  return true;
}

async function ephemeral(env, body, content) {
  const result = await fetch(`https://discord.com/api/v10/webhooks/${env.DISCORD_APP_ID}/${body.token}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ content, flags: 64, allowed_mentions: { parse: [] } }),
  });
  if (!result.ok) throw new Error(`Discord pick follow-up failed (${result.status})`);
}

async function refreshButtons(env, channel, message, ymd, batch) {
  const path = `/channels/${channel}/messages/${message}`;
  const read = async () => pickComponents(await batchRows(env.DB, batch), ymd);
  let components = await read();
  // Another tap may have committed while Discord was processing this edit.
  for (let attempt = 1; attempt <= 3; attempt++) {
    await discordApi(env, path, "PATCH", { components });
    if (attempt === 3) return;
    const current = await read();
    if (JSON.stringify(components) === JSON.stringify(current)) return;
    components = current;
  }
}

export async function handlePickInteraction(body, env) {
  if (!await enabled(env)) return;
  const [, action, key] = String(body.data?.custom_id || "").split(":");
  const db = env.DB;
  if (action === "keep" && /^\d+$/.test(key)) {
    const pick = await db.prepare("SELECT batch,ymd FROM picks WHERE id=?").bind(Number(key)).first();
    if (!pick || !body.channel_id || !body.message?.id) return;
    await db.prepare("UPDATE picks SET state='kept' WHERE id=? AND state='pending'").bind(Number(key)).run();
    await refreshButtons(env, body.channel_id, body.message.id, pick.ymd, pick.batch);
  } else if (/^\d{4}-\d{2}-\d{2}$/.test(key)) {
    if (action === "more") {
      const note = await queueMore(env, key);
      if (note) await ephemeral(env, body, note);
    } else if (action === "none") {
      await db.batch([
        db.prepare("UPDATE picks SET state='dropped' WHERE ymd=? AND state='pending'").bind(key),
        db.prepare(`INSERT INTO meta (key,value) SELECT DISTINCT 'picks_dismissed_' || batch,'1'
          FROM picks WHERE ymd=? ON CONFLICT(key) DO NOTHING`).bind(key),
      ]);
      const batches = await db.prepare(`SELECT DISTINCT p.batch,m.value AS delivery FROM picks p
        JOIN meta m ON m.key='picks_posted_' || p.batch WHERE p.ymd=? ORDER BY p.batch`).bind(key).all();
      for (const { batch, delivery } of batches.results) {
        if (posted(delivery)) await refreshButtons(env, body.channel_id, delivery.slice(5), key, batch);
      }
    }
  }
}
