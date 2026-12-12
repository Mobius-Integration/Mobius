// The auto-sender (since 2026-11-23, when the founder asked for automatic messages and follow-ups).
//
// How it works:
//   fillQueue   each weekday morning: pick prospects that have an email on their own website, draft
//               the email, and give it a send time inside the day's window (see outbox-rules.js)
//   outboxTick  every 15 minutes: ask the agent (the founder's mailbox, src/agent.js) for replies and
//               bounces, schedule follow-ups, and send at most one due email, after re-checking it
//   Follow-ups  a nudge on day 4 and a last note a week later, as replies in the first email's thread
//               (since 2026-11-24; its own "Following up:" email if threading fails), stopping the
//               moment anyone replies, bounces or asks to stop
//   Replies     a person's first reply gets a draft answer in that Gmail thread, with the write-up the
//               first email offered attached when it helps (src/replykit.js, src/writeup.js)
//
// Nothing here sends unless the agent is connected (meta.agent_url and meta.agent_token) and auto-send
// isn't paused. Every send passes these checks first: the do-not-contact list, a mail domain that
// accepts email, Thanksgiving week for restaurants, and (for a prospect's own site) a fresh look at the
// page, so a finding that's gone, or a site that stopped loading, holds the email for the founder.

import { checkSite } from "../../shared/site-check.js";
import { callAgent, validAgentUrl } from "./agent.js";
import { PROSPECTOR_UA, findContact, emailBase, emailSendVerdict, mxOk, hostOf, rootOf } from "./contacts.js";
import { partnerGroup, lawishName } from "./partners.js";
import { findingsFor, prepareOne, parseJson, PICK_COLUMNS, NOT_PARKED, footerText, esc, typeLabel, TEXT_SIGNATURE, CONTACT_ROUTE_OPEN } from "./digest.js";
import { markProspect, matchSentCopy, whenLabel } from "./marks.js";
import { recordReply, recordAutoReply, processReplies } from "./replykit.js";
import { verifyInBrowser } from "./writeup.js";
import {
  etParts, etToUtc, addDays, sqlTime, parseSql, isSendDay, nextSendDay, WINDOW, dailyCap, planSlots, restaurantHold,
  familiesOf, followupBody, isBusywork, classifyReply, autoReplyKind, lastSlotMinutes, SENDS_PER_TICK, emailRank,
} from "./outbox-rules.js";
import { possessive } from "./names.js";

// The subject test (since 2026-11-24): client emails alternate by prospect id between two plain subjects,
// "A quick look at <business>’s website" (A) and "Question about <business>’s website" (B). The board's
// results panel compares their reply rates.
export function subjectVariant(p) {
  return p && p.track !== "partner" ? (Number(p.id) % 2 ? "B" : "A") : null;
}
export const VARIANT_SUBJECT = {
  A: (name) => `A quick look at ${possessive(name)} website`,
  B: (name) => `Question about ${possessive(name)} website`,
};

const int = (v, dflt, min, max) => Math.min(max, Math.max(min, Number.isFinite(parseInt(v, 10)) ? parseInt(v, 10) : dflt));
const LINK_ALPHABET = "abcdefghjkmnpqrstuvwxyz23456789";
export async function codeForOutreach(db, row) {
  if (row.link_code) return row.link_code;
  for (let tries = 0; tries < 8; tries++) {
    const bytes = new Uint8Array(6); crypto.getRandomValues(bytes);
    const code = [...bytes].map((n) => LINK_ALPHABET[n % LINK_ALPHABET.length]).join("");
    try {
      const result = await db.prepare("UPDATE outreach SET link_code=? WHERE id=? AND link_code IS NULL").bind(code, row.oid).run();
      if (result.meta?.changes) return code;
      const saved = await db.prepare("SELECT link_code FROM outreach WHERE id=?").bind(row.oid).first();
      if (saved?.link_code) return saved.link_code;
    } catch { /* retry a rare unique-code collision */ }
  }
  throw new Error("could not create an outreach link code");
}
export function linkedBody(body, code) {
  const withLink = TEXT_SIGNATURE.replace("mobiusintegration.com", `mobiusintegration.com/r/${code}`);
  return String(body).replace(TEXT_SIGNATURE, withLink);
}

// ---------------------------------------------------------------------------
// State (kept in the meta table)

const META_KEYS = ["agent_url", "agent_token", "auto_paused", "auto_pause_reason", "auto_first_send", "agent_cursor", "agent_status", "seen_msgs", "auto_day_block", "agent_errors", "auto_resumed_at", "auto_slow_until", "auto_slow_at", "bounce_trash_pending", "bounce_trash_status", "bounce_backfill"];

export async function metaSet(db, key, value) {
  if (value == null) await db.prepare("DELETE FROM meta WHERE key = ?").bind(key).run();
  else await db.prepare("INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").bind(key, String(value)).run();
}

export async function autoState(env) {
  const { results } = await env.DB.prepare(`SELECT key, value FROM meta WHERE key IN (${META_KEYS.map(() => "?").join(",")})`).bind(...META_KEYS).all();
  const m = Object.fromEntries((results || []).map((r) => [r.key, r.value]));
  const allowLocal = env.AGENT_ALLOW_LOCAL === "true";
  const connected = !!(m.agent_url && m.agent_token && validAgentUrl(m.agent_url, allowLocal));
  const paused = m.auto_paused === "1" && !isBounceRatePause(m.auto_pause_reason);
  return { ...m, connected, paused, running: connected && !paused, allowLocal };
}

// Bounces no longer pause sending (they slow it down for the day instead), so a pause left over from the old
// bounce-rate check doesn't count. A manual pause, a blocked/policy bounce or an upset reply still stops it.
export function isBounceRatePause(reason) {
  return /\bof the last \d+ automatic emails bounced\b|^\d+ automatic emails bounced within 24 hours\b/i.test(String(reason || ""));
}

// After a run of bounces, first emails get half the daily cap until the end of that day (Eastern).
export const slowedOn = (st, ymd) => !!st.auto_slow_until && st.auto_slow_until === ymd;
export const slowCap = (cap) => Math.max(1, Math.floor(cap / 2));

const agentCfg = (st) => ({ url: st.agent_url, token: st.agent_token, allowLocal: st.allowLocal });

export async function pauseAuto(env, reason) {
  await metaSet(env.DB, "auto_paused", "1");
  await metaSet(env.DB, "auto_pause_reason", reason);
}

// Resume sending. The bounce check then counts only emails sent after this moment.
export async function resumeAuto(env, now = new Date()) {
  await metaSet(env.DB, "auto_paused", null);
  await metaSet(env.DB, "auto_pause_reason", null);
  await metaSet(env.DB, "auto_resumed_at", now.toISOString());
}

export async function notify(env, subject, lines, link, action, { email = true } = {}) {
  try {
    if (email) {
      const { sendToFounder } = await import("./mail.js");
      const { boardUrl } = await import("./tokens.js");
      const board = await boardUrl(env);
      const text = [...lines, "", `Your prospect board: ${board}`].join("\n");
      const html = `<div style="font-family:Arial,Helvetica,sans-serif;font-size:15px;line-height:1.5;color:#1f2937;max-width:640px">${lines.map((l) => (l ? `<p style="margin:0 0 8px">${esc(l)}</p>` : "")).join("")}${link ? `<p style="margin:0 0 8px"><a href="${esc(link)}">Open the conversation in Gmail</a></p>` : ""}<p style="margin:8px 0 0"><a href="${esc(board)}">Open your prospect board</a></p></div>`;
      await sendToFounder(env, subject, text, html);
    }
    const { discordSend, discordButtons } = await import("./discord.js");
    const paused = /paused|pause/i.test(subject);
    const actions = paused
      ? [{ id: "auto:resume", label: "Resume auto-send", style: 3 }]
      : [{ id: "auto:pause", label: "Pause auto-send", style: 2 }, ...(action ? [action] : [])];
    if (link) actions.push({ url: link, label: "Open Gmail conversation" });
    const channel = /reply/i.test(subject) ? "replies" : /bounce/i.test(subject) ? "outreach" : "approvals";
    await discordSend(env, channel, {
      content: `**${subject}**\n${lines.join("\n")}${link ? `\n${link}` : ""}`.slice(0, 1900),
      components: discordButtons(actions),
    });
  } catch (e) {
    console.error("prospector: notify failed:", e && e.message);
  }
}

// ---------------------------------------------------------------------------
// Counting a day

async function dayCounts(db, ymd) {
  const from = sqlTime(etToUtc(ymd, 0, 0));
  const to = sqlTime(etToUtc(addDays(ymd, 1), 0, 0));
  const [a, b, c, d] = await db.batch([
    db.prepare(`SELECT COUNT(*) AS n FROM outreach o JOIN prospects p ON p.id = o.prospect_id
      WHERE o.sent_via = 'auto' AND o.sent_at >= ? AND o.sent_at < ? AND ${CONTACT_ROUTE_OPEN}`).bind(from, to),
    db.prepare(`SELECT COUNT(*) AS n FROM touches t JOIN prospects p ON p.id = t.prospect_id
      WHERE t.state = 'sent' AND t.sent_at >= ? AND t.sent_at < ? AND ${CONTACT_ROUTE_OPEN}`).bind(from, to),
    db.prepare(`SELECT COUNT(*) AS n FROM outreach o JOIN prospects p ON p.id = o.prospect_id
      WHERE o.auto_state = 'queued' AND o.send_at >= ? AND o.send_at < ? AND ${CONTACT_ROUTE_OPEN}`).bind(from, to),
    db.prepare(`SELECT COUNT(*) AS n FROM touches t JOIN prospects p ON p.id = t.prospect_id
      WHERE t.state = 'queued' AND t.due_at < ? AND ${CONTACT_ROUTE_OPEN}`).bind(to),
  ]);
  const n = (r) => (r.results && r.results[0] && r.results[0].n) || 0;
  return { sentInitial: n(a), sentFollow: n(b), queuedInitial: n(c), followDue: n(d) };
}

// The board's Auto-send panel.
export async function autoSummary(env, now = new Date()) {
  const st = await autoState(env);
  const today = etParts(now);
  const ymd = isSendDay(today.ymd) && today.h * 60 + today.min < WINDOW.end ? today.ymd : nextSendDay(today.ymd);
  const [counts, row] = await Promise.all([
    dayCounts(env.DB, ymd),
    env.DB.batch([
      env.DB.prepare(`SELECT MIN(o.send_at) AS next, COUNT(*) AS queued FROM outreach o JOIN prospects p ON p.id = o.prospect_id
        WHERE o.auto_state = 'queued' AND ${CONTACT_ROUTE_OPEN}`),
      env.DB.prepare(`SELECT COUNT(*) AS n FROM outreach o JOIN prospects p ON p.id = o.prospect_id
        WHERE o.auto_state = 'held' AND ${CONTACT_ROUTE_OPEN}`),
      env.DB.prepare(`SELECT COUNT(*) AS n FROM touches t JOIN prospects p ON p.id = t.prospect_id
        WHERE t.state = 'queued' AND ${CONTACT_ROUTE_OPEN}`),
    ]),
  ]);
  const first = (r) => (r.results && r.results[0]) || {};
  return {
    connected: st.connected, paused: st.paused, reason: st.paused ? st.auto_pause_reason || "" : "",
    ymd, isToday: ymd === today.ymd, cap: dailyCap(env, st.auto_first_send, ymd), slowed: slowedOn(st, ymd),
    sent: counts.sentInitial + counts.sentFollow, queued: first(row[0]).queued || 0, next: first(row[0]).next || null,
    held: first(row[1]).n || 0, followUps: first(row[2]).n || 0,
  };
}

// ---------------------------------------------------------------------------
// Filling the queue

// Is this the business we think it is? Not when its website now lives on a different domain (a merger, a
// resold domain: smithhopen.com now opens trenam.com), and, for a law firm we'd ask to refer clients, only
// when its name or domain says law (Overture sometimes files other businesses as "business law").
export function plausible(p) {
  const site = rootOf(hostOf(p.final_url || p.website));
  if (site && site !== rootOf(p.domain)) return false;
  if (p.track === "partner" && partnerGroup(p) === "lawyer") return lawishName(p.name) || /law|legal|attorney|lawyer|esq|counsel/i.test(p.domain);
  return true;
}

// An address the auto-sender may write to: on the business's own domain, or a free-mail address its site
// lists, and on a domain that accepts mail.
async function autoEmailOk(email, siteUrl) {
  return !!email && emailBase(email, siteUrl) >= 20 && (await mxOk(email.split("@")[1]));
}

async function resolveContact(env, p) {
  if (p.c_checked_at) return { email: p.c_email, url: p.c_url, form: !!p.c_form, hidden: !!p.c_hidden, auto: !!p.c_auto, error: null };
  const c = await findContact(p, { userAgent: PROSPECTOR_UA });
  // An address whose domain can't receive mail is dropped; one on an unrelated domain is kept for the
  // founder to judge, but the auto-sender won't use it.
  const email = c.email && (await mxOk(c.email.split("@")[1])) ? c.email : null;
  const auto = !!email && emailBase(email, p.final_url || p.website) >= 20;
  if (!c.error) {
    await env.DB.prepare("UPDATE prospects SET c_email=?, c_url=?, c_form=?, c_hidden=?, c_auto=?, c_checked_at=datetime('now') WHERE id=?")
      .bind(email, c.url, c.form ? 1 : 0, c.hidden ? 1 : 0, auto ? 1 : 0, p.id).run();
  }
  return { email, url: c.url, form: c.form, hidden: c.hidden, auto, error: c.error };
}

async function candidates(env, ymd, limit, kind) {
  const holdRestaurants = restaurantHold("restaurants", ymd) ? 1 : 0;
  const cols = `SELECT ${PICK_COLUMNS} FROM prospects p JOIN checks c ON c.id = (SELECT MAX(id) FROM checks WHERE prospect_id = p.id)`;
  const common = `p.status = 'checked' AND p.sightings < 3 AND p.domain NOT IN (SELECT value FROM suppression) AND ${NOT_PARKED}
        AND ${CONTACT_ROUTE_OPEN} AND (p.c_checked_at IS NULL OR p.c_auto = 1) AND NOT (p.category = 'restaurants' AND ${holdRestaurants} = 1)`;
  if (kind === "partner") {
    const { PARTNER_PRIORITY_SQL } = await import("./partners.js");
    const { results } = await env.DB.prepare(`${cols} WHERE p.track = 'partner' AND ${common} ORDER BY ${PARTNER_PRIORITY_SQL}, p.id LIMIT ?`).bind(limit).all();
    return results || [];
  }
  // Clients take turns by kind of business (best score first within each), so every day's emails reach
  // several kinds and the board's results panel can tell which kind answers. By score alone, law firms
  // (which score high) would take every slot.
  const per = Math.max(4, Math.ceil(limit / 2));
  const lists = await Promise.all(CLIENT_SEGMENTS.map((cat) =>
    env.DB.prepare(`${cols} WHERE p.track = 'client' AND p.category = ? AND p.score >= ? AND ${common} ORDER BY p.score DESC, p.id LIMIT ?`)
      .bind(cat, int(env.MIN_SCORE, 30, 0, 100), per).all().then((r) => r.results || [])));
  const out = [];
  for (let i = 0; out.length < limit && lists.some((l) => i < l.length); i++) {
    for (const l of lists) if (i < l.length && out.length < limit) out.push(l[i]);
  }
  return out;
}

// The kinds of client business that take turns in each day's emails (prospects.category).
export const CLIENT_SEGMENTS = ["professional", "dental-medical", "medspa-salon", "home-services", "fitness", "retail", "restaurants", "real-estate"];

function queueStatements(db, item, sendAt, quoted) {
  const { p, draft, full, contact } = item;
  const variant = subjectVariant(p);
  // Subject test since 2026-11-25: A = the finding-specific subject from the draft, B = a plain question.
  const subject = variant === "A" && draft.model === "template" ? draft.subject : variant ? VARIANT_SUBJECT[variant](p.name) : draft.subject;
  return [
    db.prepare(`INSERT INTO outreach (prospect_id, digest_date, draft_subject, draft_body, model, contact_email, contact_url, contact_form, angle, auto_state, send_at, quoted, variant)
      SELECT p.id, ?, ?, ?, ?, ?, ?, ?, ?, 'queued', ?, ?, ? FROM prospects p
      WHERE p.id = ? AND p.status = 'checked' AND ${CONTACT_ROUTE_OPEN}`)
      .bind(new Date().toISOString().slice(0, 10), subject, full, draft.model, contact.email, contact.url ? String(contact.url).slice(0, 500) : null, contact.form ? 1 : 0, draft.angle || null, sqlTime(sendAt), JSON.stringify(quoted), variant, p.id),
    db.prepare("UPDATE prospects SET status='digested', updated_at=datetime('now') WHERE id=? AND changes() > 0").bind(p.id),
    db.prepare("INSERT INTO events (prospect_id, action, via, detail) SELECT ?, 'queued', 'auto', ? WHERE changes() > 0").bind(p.id, `send ${sqlTime(sendAt)} UTC`),
  ];
}

// Fill the next sending day to its cap with first emails. Returns { queued, ymd, cap, names, reason }.
export async function fillQueue(env, { now = new Date(), maxScan = 60, rand = Math.random } = {}) {
  const db = env.DB;
  const st = await autoState(env);
  if (!st.running) return { queued: 0, reason: st.connected ? "paused" : "not connected" };

  const today = etParts(now);
  let ymd = today.ymd;
  const todayEnd = etToUtc(ymd, 15, 30);
  // Today only counts if the window still has at least an hour left (the founder gets that long to cancel).
  if (!(isSendDay(ymd) && now.getTime() + 60 * 60000 < todayEnd.getTime())) ymd = nextSendDay(ymd);
  const cap = dailyCap(env, st.auto_first_send, ymd);
  const counts = await dayCounts(db, ymd);
  let room = cap - counts.sentInitial - counts.sentFollow - counts.queuedInitial - counts.followDue;
  if (slowedOn(st, ymd)) room = Math.min(room, slowCap(cap) - counts.sentInitial - counts.queuedInitial);
  if (room <= 0) return { queued: 0, ymd, cap, reason: "full" };

  const start = ymd === today.ymd ? new Date(Math.max(etToUtc(ymd, 9, 30).getTime(), now.getTime() + 60 * 60000)) : etToUtc(ymd, 9, 30);
  // Pick first, then spread the picks across the whole window, so a short list isn't bunched at the start.
  const picked = []; // { adopt: row, quoted } | { item, quoted, partner }

  // 1. Drafts already on the board with an address the sender may use.
  const adopt = await db.prepare(
    `SELECT ${PICK_COLUMNS}, o.id AS oid, o.contact_email AS o_email, o.draft_subject FROM prospects p
       JOIN outreach o ON o.id = (SELECT MAX(id) FROM outreach WHERE prospect_id = p.id)
       LEFT JOIN checks c ON c.id = (SELECT MAX(id) FROM checks WHERE prospect_id = p.id)
      WHERE p.status = 'digested' AND o.auto_state IS NULL AND o.founder_status = 'drafted' AND o.contact_email IS NOT NULL
        AND ${CONTACT_ROUTE_OPEN} AND p.domain NOT IN (SELECT value FROM suppression) ORDER BY p.score DESC, p.id LIMIT 30`,
  ).all();
  for (const r of adopt.results || []) {
    if (picked.length >= room) break;
    if (restaurantHold(r.category, ymd) || !plausible(r)) continue;
    if (!(await autoEmailOk(r.o_email, r.final_url || r.website))) continue;
    picked.push({ adopt: r, quoted: r.track === "partner" ? [] : familiesOf(findingsFor(r).slice(0, 2)) });
  }

  // 2. New businesses: a partner for about every fourth place, the rest clients by score. Contacts are
  // looked up for about three times as many as there are slots, then people's own addresses (jane@) go
  // ahead of shared inboxes (info@), best first within each: owners answer email a front desk screens.
  const wantPartners = Math.min(Math.max(0, room - picked.length), Math.max(1, Math.round(room / 4)));
  const seen = new Set();
  let scanned = 0;
  for (const kind of ["partner", "client"]) {
    const need = () => (kind === "partner"
      ? Math.min(room - picked.length, wantPartners - picked.filter((x) => x.partner).length)
      : room - picked.length);
    if (need() <= 0) continue;
    const target = need() * 3;
    const list = await candidates(env, ymd, maxScan, kind);
    const eligible = [];
    for (let i = 0; i < list.length && scanned < maxScan * 2 && eligible.length < target; i += 4) {
      const batch = list.slice(i, i + 4).filter((p) => !seen.has(p.id) && plausible(p));
      scanned += batch.length;
      const looked = await Promise.all(batch.map((p) => resolveContact(env, p).catch(() => null)));
      batch.forEach((p, j) => {
        seen.add(p.id);
        const contact = looked[j];
        if (contact && contact.auto) eligible.push({ p, contact, order: eligible.length, person: emailRank(contact.email, p.domain) });
      });
    }
    eligible.sort((a, b) => (Number(b.person) - Number(a.person)) || a.order - b.order);
    for (const { p, contact } of eligible) {
      if (need() <= 0) break;
      const item = await prepareOne(env, p, contact);
      picked.push({ item, quoted: p.track === "partner" ? [] : item.draft.quotedIssue ? familiesOf([item.draft.quotedIssue]) : familiesOf(item.issues.slice(0, 2)), partner: kind === "partner" });
    }
  }

  // Mornings: by 12:30 (11:45 on a holiday eve), stretched only as far as the 15-minute runs need.
  const endMin = lastSlotMinutes(ymd, picked.length + counts.followDue);
  let end = etToUtc(ymd, Math.floor(endMin / 60), endMin % 60);
  const minEnd = new Date(start.getTime() + (Math.ceil(picked.length / SENDS_PER_TICK) * 15 + 15) * 60000);
  if (end < minEnd) end = new Date(Math.min(minEnd.getTime(), etToUtc(ymd, 15, 15).getTime()));
  if (end <= start) end = new Date(start.getTime() + 15 * 60000);
  const slots = planSlots(start, end, picked.length, rand);
  const names = [];
  for (let i = 0; i < picked.length; i++) {
    const pk = picked[i];
    const at = slots[i];
    if (pk.adopt) {
      const r = pk.adopt;
      const [updated] = await db.batch([
        db.prepare(`UPDATE outreach AS o SET auto_state='queued', send_at=?, quoted=?, updated_at=datetime('now')
          WHERE o.id = ? AND o.auto_state IS NULL AND o.founder_status = 'drafted' AND o.contact_email = ?
            AND EXISTS (SELECT 1 FROM prospects p WHERE p.id = o.prospect_id AND p.status = 'digested'
              AND ${CONTACT_ROUTE_OPEN} AND o.id = (SELECT MAX(id) FROM outreach WHERE prospect_id = p.id))`)
          .bind(sqlTime(at), JSON.stringify(pk.quoted), r.oid, r.o_email),
        db.prepare("INSERT INTO events (prospect_id, action, via, detail) SELECT ?, 'queued', 'auto', ? WHERE changes() > 0")
          .bind(r.id, `adopted; send ${sqlTime(at)} UTC`),
      ]);
      if (!updated.meta?.changes) continue;
      names.push({ name: r.name, kind: typeLabel(r), at: at.toISOString() });
    } else {
      const [inserted] = await db.batch(queueStatements(db, pk.item, at, pk.quoted));
      if (!inserted.meta?.changes) continue;
      names.push({ name: pk.item.p.name, kind: typeLabel(pk.item.p), at: at.toISOString() });
    }
  }
  return { queued: names.length, ymd, cap, scanned, names };
}

// ---------------------------------------------------------------------------
// Follow-ups

export async function scheduleFollowups(env, now = new Date()) {
  const db = env.DB;
  const nowS = sqlTime(now);
  const stop = "o.replied_at IS NULL AND o.bounced_at IS NULL AND o.no_followups = 0 AND COALESCE(o.sent_via, '') <> 'form'";
  const first = await db.prepare(
    `SELECT o.id, o.prospect_id FROM outreach o JOIN prospects p ON p.id = o.prospect_id
      WHERE o.id = (SELECT MAX(id) FROM outreach WHERE prospect_id = o.prospect_id)
        AND o.founder_status = 'sent' AND p.status = 'sent' AND ${stop}
        AND o.sent_at <= ? AND o.sent_at >= ? AND COALESCE(o.sent_to, o.contact_email) IS NOT NULL
        AND p.domain NOT IN (SELECT value FROM suppression)
        AND NOT EXISTS (SELECT 1 FROM touches t WHERE t.outreach_id = o.id AND t.n = 1) LIMIT 30`,
  ).bind(sqlTime(new Date(now.getTime() - 4 * 86400000)), sqlTime(new Date(now.getTime() - 30 * 86400000))).all();
  const second = await db.prepare(
    `SELECT o.id, o.prospect_id FROM touches t JOIN outreach o ON o.id = t.outreach_id JOIN prospects p ON p.id = o.prospect_id
      WHERE t.n = 1 AND t.state = 'sent' AND t.sent_at <= ? AND p.status = 'sent' AND ${stop}
        AND p.domain NOT IN (SELECT value FROM suppression)
        AND NOT EXISTS (SELECT 1 FROM touches u WHERE u.outreach_id = o.id AND u.n = 2) LIMIT 30`,
  ).bind(sqlTime(new Date(now.getTime() - 7 * 86400000))).all();
  const stmts = [];
  for (const r of first.results || []) stmts.push(db.prepare("INSERT OR IGNORE INTO touches (outreach_id, prospect_id, n, due_at) VALUES (?, ?, 1, ?)").bind(r.id, r.prospect_id, nowS));
  for (const r of second.results || []) stmts.push(db.prepare("INSERT OR IGNORE INTO touches (outreach_id, prospect_id, n, due_at) VALUES (?, ?, 2, ?)").bind(r.id, r.prospect_id, nowS));
  if (stmts.length) await db.batch(stmts);
  return stmts.length;
}

// ---------------------------------------------------------------------------
// Sending

const FAMILY_NAMES = { https: "HTTPS", viewport: "mobile viewport", alt: "image descriptions", label: "form labels", booking: "online booking", slow: "page speed", title: "page title", desc: "page description" };

// Next send time after a deferral: the next allowed morning.
function nextMorning(ymd, category, rand = Math.random) {
  let d = nextSendDay(ymd);
  while (restaurantHold(category, d)) d = nextSendDay(d);
  return new Date(etToUtc(d, 10, 0).getTime() + Math.floor(rand() * 90) * 60000);
}

async function holdNotice(env, row, reason) {
  await env.DB.prepare("UPDATE outreach SET auto_state='held', hold_reason=? WHERE id=?").bind(reason, row.oid).run();
  const { discordSend, discordButtons } = await import("./discord.js");
  const bodyLines = String(row.draft_body || "").replace(/\r/g, "").split("\n").filter((x) => x.trim()).slice(0, 2);
  await discordSend(env, "approvals", {
    content: `**Held: ${row.name}**\n${reason}\n**${row.draft_subject || "(no subject)"}**\n${bodyLines.join("\n")}`.slice(0, 1900),
    components: discordButtons([
      { id: `prospect:skip:${row.prospect_id}`, label: "Skip", style: 2 },
      { id: `prospect:recheck:${row.prospect_id}`, label: "Re-check", style: 3 },
    ]),
  });
}

export async function skipHeldSend(env, prospectId) {
  return markProspect(env, prospectId, "skip", "discord");
}

export async function recheckHeldSend(env, prospectId, interaction) {
  const db = env.DB;
  const row = await db.prepare(`SELECT o.id AS oid,o.prospect_id,o.draft_subject,o.draft_body,o.quoted,o.contact_email AS "to",
    p.domain,p.website,p.name,p.category,p.track,p.kind FROM outreach o JOIN prospects p ON p.id=o.prospect_id
    WHERE o.prospect_id=? AND o.auto_state='held' ORDER BY o.id DESC LIMIT 1`).bind(prospectId).first();
  if (!row) return;
  let reason = null;
  const pre = await preSend(env, row, new Date(), { first: true });
  if (pre.cancel) reason = pre.cancel;
  else if (pre.defer) reason = "This business is still in a send deferral window.";
  else if (pre.hold) reason = pre.hold;
  else if (row.track !== "partner") {
    const quoted = parseJson(row.quoted, []) || [];
    const issues = new Set(familiesOf(pre.issues));
    const gone = quoted.filter((f) => !issues.has(f));
    if (gone.length) reason = `The finding about ${gone.map((f) => FAMILY_NAMES[f] || f).join(" and ")} no longer shows up on their site.`;
    else if (quoted.length) {
      const v = await verifyInBrowser(env, row, quoted);
      if (v.ran && v.missing.length) reason = `A real browser doesn't see the finding about ${v.missing.map((f) => FAMILY_NAMES[f] || f).join(" and ")} that the email mentions.`;
    }
  }
  let sendAt = null;
  if (reason) {
    await db.prepare("UPDATE outreach SET auto_state='held',hold_reason=?,updated_at=datetime('now') WHERE id=?").bind(reason, row.oid).run();
  } else {
    sendAt = nextMorning(etParts(new Date()).ymd, row.category);
    await db.prepare("UPDATE outreach SET auto_state='queued',send_at=?,hold_reason=NULL,updated_at=datetime('now') WHERE id=?")
      .bind(sqlTime(sendAt), row.oid).run();
  }
  if (interaction?.channel_id && interaction.message?.id) {
    const { discordApi } = await import("./discord.js");
    await discordApi(env, `/channels/${interaction.channel_id}/messages/${interaction.message.id}`, "PATCH", {
      content: reason ? `**Still held: ${row.name}**\n${reason}` : `**Re-checked: ${row.name}**\nThe email passed verification and is queued for ${whenLabel(sqlTime(sendAt))}.`,
      components: reason ? undefined : [],
    });
  }
}

// Is this email still OK to send right now? -> { ok, issues } | { hold } | { cancel } | { defer }
// `first` is true for a first email: the address hasn't been proven yet, so it also gets the free-mail checks.
async function preSend(env, row, now, { first = false } = {}) {
  const db = env.DB;
  const email = String(row.to || "").toLowerCase();
  if (!email.includes("@")) return { hold: "There's no email address on file." };
  const dom = email.split("@")[1];
  const blocked = await db.prepare("SELECT 1 AS x FROM suppression WHERE value IN (?, ?, ?) LIMIT 1").bind(row.domain, email, dom).first();
  if (blocked) return { cancel: "They're on the do-not-contact list." };
  if (first) {
    const v = emailSendVerdict(email, { name: row.name, domain: row.domain });
    if (v.reject) return { cancel: v.reject };
    if (v.review) return { hold: v.review };
  }
  if (restaurantHold(row.category, etParts(now).ymd)) return { defer: true };
  if (!(await mxOk(dom))) return { hold: `${dom} doesn't accept email (no mail server).` };
  if (row.track === "partner") return { ok: true, issues: [] };
  const c = await checkSite(row.website, { maxBytes: 150 * 1024, userAgent: PROSPECTOR_UA, timeoutMs: 8000, httpFallback: true, expectName: row.name });
  if (!c.ok) return { hold: `Their website didn't load when I re-checked it${c.error ? ` (${String(c.error).slice(0, 80)})` : ""}.` };
  if (c.url && rootOf(hostOf(c.url)) !== rootOf(row.domain)) return { hold: `Their website now opens ${hostOf(c.url)}, so it may be a different business.` };
  return { ok: true, issues: c.issues || [] };
}

async function recordFailure(env, row, kind, error) {
  const db = env.DB;
  if (kind === "initial") {
    const hold = Number(row.attempts) + 1 >= 3;
    const reason = hold ? `Sending failed three times (${String(error).slice(0, 100)}).` : null;
    if (hold) {
      await db.prepare("UPDATE outreach SET attempts=attempts+1 WHERE id=?").bind(row.oid).run();
      await holdNotice(env, row, reason);
    }
    else await db.prepare("UPDATE outreach SET attempts = attempts + 1, auto_state = 'queued', hold_reason = NULL WHERE id = ?").bind(row.oid).run();
  }
  const errs = Number((await db.prepare("SELECT value FROM meta WHERE key = 'agent_errors'").first() || {}).value) || 0;
  await metaSet(db, "agent_errors", errs + 1);
  if (errs + 1 === 3) await notify(env, "Auto-send is having trouble", [`The last three automatic sends failed. The latest error: ${String(error).slice(0, 200)}`, "It will keep trying. If this continues, the Google script may need to be re-authorized."]);
}

async function sendInitial(env, st, row, now) {
  const db = env.DB;
  const pre = await preSend(env, row, now, { first: true });
  if (pre.cancel) { await db.prepare("UPDATE outreach SET auto_state = 'cancelled', hold_reason = ? WHERE id = ?").bind(pre.cancel, row.oid).run(); return false; }
  if (pre.defer) {
    await db.prepare("UPDATE outreach SET send_at = ? WHERE id = ?").bind(sqlTime(nextMorning(etParts(now).ymd, row.category)), row.oid).run();
    return false;
  }
  if (pre.hold) { await holdNotice(env, row, pre.hold); return false; }
  // The draft quotes findings from an earlier look at their site: every one must still be there.
  const quoted = parseJson(row.quoted, null);
  if (row.track !== "partner" && Array.isArray(quoted) && quoted.length) {
    const now_ = new Set(familiesOf(pre.issues));
    const gone = quoted.filter((f) => !now_.has(f));
    if (gone.length) {
      await holdNotice(env, row, `The finding about ${gone.map((f) => FAMILY_NAMES[f] || f).join(" and ")} no longer shows up on their site, so I held the email for you.`);
      return false;
    }
    // Then a real browser: every quoted finding must show up there too (the light check can be wrong on
    // sites that fix things with JavaScript). If the browser can't run, the light check's answer stands.
    const v = await verifyInBrowser(env, row, quoted);
    if (v.ran && v.missing.length) {
      await holdNotice(env, row, `A real browser doesn't see the finding about ${v.missing.map((f) => FAMILY_NAMES[f] || f).join(" and ")} that the email mentions, so I held it for you.`);
      return false;
    }
    if (!v.ran && v.error) console.error(`prospector: browser re-check skipped for ${row.domain}: ${v.error}`);
  }
  let res;
  try {
    const code = await codeForOutreach(db, row);
    res = await callAgent(agentCfg(st), "send", { to: row.to, subject: row.draft_subject, body: linkedBody(row.draft_body, code), kind: "initial" });
  } catch (e) {
    await recordFailure(env, row, "initial", e && e.message);
    return false;
  }
  return afterSend(env, st, row, res, "initial", now);
}

async function sendTouch(env, st, row, now) {
  const db = env.DB;
  const pre = await preSend(env, row, now);
  if (pre.cancel) { await db.prepare("UPDATE touches SET state = 'cancelled', note = ? WHERE id = ?").bind(pre.cancel, row.tid).run(); return false; }
  if (pre.defer) { await db.prepare("UPDATE touches SET due_at = ? WHERE id = ?").bind(sqlTime(nextMorning(etParts(now).ymd, row.category)), row.tid).run(); return false; }
  if (pre.hold) { await db.prepare("UPDATE touches SET due_at = ?, note = ? WHERE id = ?").bind(sqlTime(new Date(now.getTime() + 86400000)), pre.hold, row.tid).run(); return false; }
  let extra = null;
  const busywork = row.track !== "partner" && isBusywork(row.draft_subject);
  if (row.track !== "partner" && !busywork && row.n === 1) {
    const quoted = parseJson(row.quoted, []) || [];
    const current = findingsFor({ issues_json: JSON.stringify(pre.issues), category: row.category });
    const still = new Set(familiesOf(current));
    // They fixed everything we mentioned: nothing left to follow up about.
    if (quoted.length && quoted.every((f) => !still.has(f))) {
      await db.prepare("UPDATE touches SET state = 'cancelled', note = 'they appear to have fixed it' WHERE outreach_id = ? AND state = 'queued'").bind(row.oid).run();
      return false;
    }
    // A second finding only when we know which ones the first email quoted; otherwise a plain nudge.
    extra = quoted.length ? current.find((i) => !quoted.some((f) => familiesOf([i]).includes(f))) || null : null;
    // The extra finding is a new claim: a real browser must see it too, or the nudge goes without it.
    if (extra) {
      const v = await verifyInBrowser(env, row, familiesOf([extra]));
      if (v.ran && v.missing.length) extra = null;
    }
  }
  let saturdays = [];
  if (busywork) {
    try { saturdays = JSON.parse((await db.prepare("SELECT value FROM meta WHERE key = 'open_saturdays'").first() || {}).value || "[]"); } catch { saturdays = []; }
  }
  const code = await codeForOutreach(db, row);
  const body = linkedBody(`${followupBody({ n: row.n, kind: row.track === "partner" ? "partner" : busywork ? "busywork" : "client", name: row.name, extra, short: busywork ? String(row.draft_subject).replace(/^\s*An idea for\s+/i, "").trim() : undefined, saturdays })}\n\n${footerText(env)}`, code);
  let res;
  try {
    res = await callAgent(agentCfg(st), "send", { to: row.to, subject: row.draft_subject, body, kind: "followup", followUp: true, threadId: row.thread_ref || null });
  } catch (e) {
    await recordFailure(env, row, "touch", e && e.message);
    return false;
  }
  return afterSend(env, st, row, res, "touch", now, body);
}

async function afterSend(env, st, row, res, kind, now, body) {
  const db = env.DB;
  const id = row.prospect_id;
  // The agent reports where each email actually went. If that isn't the person we meant, stop everything.
  if (res && (res.misdirected || (res.ok && res.to && !String(res.to).toLowerCase().includes(String(row.to).toLowerCase())))) {
    await pauseAuto(env, `An email meant for ${row.name} didn't go to them.`);
    await notify(env, "Auto-send paused: an email went to the wrong address", [`An automatic email meant for ${row.name} (${row.to}) went to ${String(res.to || "an unexpected address").slice(0, 120)} instead.`, "Auto-send is paused so nothing else is affected. Tell Claude and it will look into it."]);
    return false;
  }
  if (res && res.ok) {
    await metaSet(db, "agent_errors", 0);
    if (kind === "initial") {
      const m = await markProspect(env, id, "sent", "auto", { to: row.to, detail: row.draft_subject });
      await db.prepare("UPDATE outreach SET auto_state = 'sent', thread_ref = ?, attempts = attempts + 1, hold_reason = NULL WHERE id = ?").bind(res.thread_id || null, row.oid).run();
      if (!m.ok) console.error("prospector: sent but couldn't mark:", m.error);
      if (!st.auto_first_send) await metaSet(db, "auto_first_send", etParts(now).ymd);
    } else {
      await db.batch([
        // A threaded follow-up is a "Re:" in the first email's thread; otherwise its own "Following up:" email.
        db.prepare("UPDATE touches SET state = 'sent', sent_at = datetime('now'), body = ?, subject = ? WHERE id = ?").bind(body, `${res.threaded ? "Re" : "Following up"}: ${row.draft_subject}`, row.tid),
        db.prepare("INSERT INTO events (prospect_id, action, via, detail) VALUES (?, 'followup', 'auto', ?)").bind(id, `follow-up ${row.n} to ${row.to}`),
      ]);
      if (res.thread_id && !row.thread_ref) await db.prepare("UPDATE outreach SET thread_ref = ? WHERE id = ?").bind(res.thread_id, row.oid).run();
    }
    return true;
  }
  if (res && res.replied) {
    await markProspect(env, id, "replied", "agent", { detail: "reply found in the thread before a follow-up" });
    return false;
  }
  const error = (res && res.error) || "unknown error";
  if (/daily (limit|ceiling)/i.test(error)) { await metaSet(db, "auto_day_block", etParts(now).ymd); return false; }
  await recordFailure(env, row, kind, error);
  return false;
}

// Every 15 minutes (cloud only). Reads replies and bounces, schedules follow-ups, and sends at most one
// due email inside the sending window.
export async function outboxTick(env, { now = new Date() } = {}) {
  const db = env.DB;
  const st = await autoState(env);
  if (!st.connected) return { skipped: "not connected" };
  try { await pollEvents(env, st, now); } catch (e) { console.error("prospector: poll failed:", e && e.message); await metaSet(db, "agent_status", JSON.stringify({ ok: false, at: now.toISOString(), error: String(e && e.message).slice(0, 160) })); }
  // Replies get their draft answers (and write-ups) even while sending is paused.
  try { await processReplies(env, st, now); } catch (e) { console.error("prospector: reply kit failed:", e && e.message); }
  await scheduleFollowups(env, now);
  await postOutreachSummary(env, now);
  // A blocked/policy bounce or an upset reply in pollEvents may have just paused sending, so read the flag again.
  if (st.paused || (await autoState(env)).paused) return { skipped: "paused" };

  const p = etParts(now);
  const mins = p.h * 60 + p.min;
  if (!isSendDay(p.ymd) || mins < WINDOW.start || mins > WINDOW.end) return { skipped: "outside the sending window" };
  if (st.auto_day_block === p.ymd) return { skipped: "the agent's daily limit was reached" };
  const counts = await dayCounts(db, p.ymd);
  const cap = dailyCap(env, st.auto_first_send, p.ymd);
  const capLeft = cap - (counts.sentInitial + counts.sentFollow);
  if (capLeft <= 0) return { skipped: "daily cap reached" };
  // A bounce slowdown may have started in pollEvents this tick, so read it again too.
  const slowed = slowedOn(await autoState(env), p.ymd);
  const firstLeft = slowed ? slowCap(cap) - counts.sentInitial : Infinity;
  const max = Math.min(SENDS_PER_TICK, capLeft);
  const sent = [];

  const nowS = sqlTime(now);
  // Follow-ups first: they're already late for people we told we would.
  const touches = await db.prepare(
    `SELECT t.id AS tid, t.n, o.id AS oid, o.prospect_id, o.link_code, o.draft_subject, o.quoted, o.thread_ref, COALESCE(o.sent_to, o.contact_email) AS "to",
            p.domain, p.website, p.name, p.category, p.track, p.kind
       FROM touches t JOIN outreach o ON o.id = t.outreach_id JOIN prospects p ON p.id = t.prospect_id
      WHERE t.state = 'queued' AND t.due_at <= ? AND p.status = 'sent' AND o.replied_at IS NULL AND o.bounced_at IS NULL AND o.no_followups = 0 AND COALESCE(o.sent_via, '') <> 'form'
      ORDER BY t.due_at, t.id LIMIT 3`,
  ).bind(nowS).all();
  for (const row of touches.results || []) {
    if (sent.length >= max) break;
    if (await sendTouch(env, st, row, now)) sent.push({ sent: "followup", name: row.name });
  }
  if (sent.length >= max) return { ...sent[0], all: sent };
  if (firstLeft <= 0) return sent.length ? { ...sent[0], all: sent } : { skipped: "slowed down for bounces today" };
  const initials = await db.prepare(
    `SELECT o.id AS oid, o.prospect_id, o.link_code, o.draft_subject, o.draft_body, o.quoted, o.attempts, o.contact_email AS "to",
            p.domain, p.website, p.name, p.category, p.track, p.kind
       FROM outreach o JOIN prospects p ON p.id = o.prospect_id
      WHERE o.auto_state = 'queued' AND o.send_at <= ? AND p.status = 'digested'
      ORDER BY o.send_at, o.id LIMIT 3`,
  ).bind(nowS).all();
  let firsts = 0;
  for (const row of initials.results || []) {
    if (sent.length >= max || firsts >= firstLeft) break;
    if (await sendInitial(env, st, row, now)) { sent.push({ sent: "initial", name: row.name }); firsts++; }
  }
  return sent.length ? { ...sent[0], all: sent } : { sent: null };
}

export async function postOutreachSummary(env, now = new Date()) {
  const p = etParts(now);
  if (!isSendDay(p.ymd) || p.h * 60 + p.min < 12 * 60 + 45) return false;
  const db = env.DB;
  const key = `outreach_summary_${p.ymd}`;
  if (await db.prepare("SELECT 1 FROM meta WHERE key=?").bind(key).first()) return false;
  const from = sqlTime(etToUtc(p.ymd, 0));
  const to = sqlTime(etToUtc(addDays(p.ymd, 1), 0));
  const nextDay = nextSendDay(p.ymd);
  const nextFrom = sqlTime(etToUtc(nextDay, 0));
  const nextTo = sqlTime(etToUtc(addDays(nextDay, 1), 0));
  const [initial, follows, reply, bounce, queued, nextTouches, queuedFollowups, clicked] = await Promise.all([
    db.prepare("SELECT p.name,p.id FROM outreach o JOIN prospects p ON p.id=o.prospect_id WHERE o.sent_via='auto' AND o.sent_at>=? AND o.sent_at<?").bind(from,to).all(),
    db.prepare("SELECT p.name,p.id,t.n FROM touches t JOIN outreach o ON o.id=t.outreach_id JOIN prospects p ON p.id=t.prospect_id WHERE t.state='sent' AND t.sent_at>=? AND t.sent_at<?").bind(from,to).all(),
    db.prepare("SELECT COUNT(*) AS n FROM replies WHERE received_at>=? AND received_at<? AND COALESCE(intent,'')<>'auto_reply'").bind(from,to).first(),
    db.prepare("SELECT COUNT(*) AS n FROM outreach WHERE bounced_at>=? AND bounced_at<?").bind(from,to).first(),
    db.prepare("SELECT COUNT(*) AS n FROM outreach WHERE auto_state='queued' AND send_at>=? AND send_at<?").bind(nextFrom,nextTo).first(),
    db.prepare("SELECT COUNT(*) AS n FROM touches WHERE state='queued' AND due_at>=? AND due_at<?").bind(nextFrom,nextTo).first(),
    db.prepare("SELECT DISTINCT p.name,p.id FROM touches t JOIN prospects p ON p.id=t.prospect_id WHERE t.state='queued' AND p.status='sent' AND due_at>=? AND due_at<? AND EXISTS (SELECT 1 FROM outreach o WHERE o.prospect_id=p.id AND o.no_followups=0 AND o.replied_at IS NULL AND o.bounced_at IS NULL)").bind(nextFrom,nextTo).all(),
    db.prepare("SELECT DISTINCT p.name FROM clicks k JOIN prospects p ON p.id=k.prospect_id WHERE k.likely_bot=0 AND k.clicked_at>=? AND k.clicked_at<? ORDER BY p.name").bind(from,to).all(),
  ]);
  const sentA = initial.results || [], sentF = follows.results || [];
  const clickNames=(clicked.results||[]).map(r=>r.name);
  if (!sentA.length && !sentF.length && !clickNames.length) { await metaSet(db,key,"checked"); return false; }
  const names = [...sentA.map(r=>`${r.name}: first email`), ...sentF.map(r=>`${r.name}: follow-up ${r.n}`)];
  const actions = (queuedFollowups.results || []).map(r=>({id:`prospect:nofollow:${r.id}`,label:`Stop follow-ups: ${r.name}`.slice(0,80)}));
  const { discordSend, discordButtons } = await import("./discord.js");
  const posted = await discordSend(env,"outreach",{content:[`Sent today: ${sentA.length} first emails, ${sentF.length} follow-ups`,...names,`Clicked today: ${clickNames.length ? clickNames.join(", ") : "none"}`,`Replies today: ${reply?.n||0}`,`Bounces today: ${bounce?.n||0}`,`Queued for next send day: ${(queued?.n||0)+(nextTouches?.n||0)}`].join("\n").slice(0,1900),components:discordButtons(actions.slice(0,25))});
  if (posted) await metaSet(db,key,"sent");
  return !!posted;
}

// ---------------------------------------------------------------------------
// Replies and bounces (read by the agent from the founder's mailbox)

async function pollEvents(env, st, now) {
  const db = env.DB;
  const since = st.agent_cursor || new Date(now.getTime() - 3600000).toISOString();
  const { results } = await db.prepare(
    `SELECT DISTINCT lower(COALESCE(sent_to, contact_email)) AS a FROM outreach WHERE founder_status = 'sent' AND sent_at >= ? AND COALESCE(sent_to, contact_email) IS NOT NULL LIMIT 100`,
  ).bind(sqlTime(new Date(now.getTime() - 30 * 86400000))).all();
  const { results: watchForms } = await db.prepare(
    "SELECT p.domain, o.link_code AS code FROM outreach o JOIN prospects p ON p.id = o.prospect_id " +
    "WHERE o.sent_via = 'form' AND o.sent_at >= ? ORDER BY o.sent_at DESC LIMIT 150",
  ).bind(sqlTime(new Date(now.getTime() - 30 * 86400000))).all();
  const res = await callAgent(agentCfg(st), "poll", { since, watch: (results || []).map((r) => r.a), watchForms });
  if (!res || !res.ok) throw new Error((res && res.error) || "the agent didn't answer the poll");
  const seen = new Set(parseJson(st.seen_msgs, []));
  const fresh = (res.events || []).filter((e) => e && e.id && !seen.has(e.id));
  const logged = [];
  for (const e of fresh) {
    try { await handleEvent(env, e, now); } catch (err) { console.error("prospector: event failed:", err && err.message); }
    // Only a bounce whose database write went through (handleEvent sets `logged`) may leave the inbox.
    if (e.type === "bounce" && e.logged) logged.push({ id: e.id, to: String(e.to).toLowerCase() });
    seen.add(e.id);
  }
  await metaSet(db, "seen_msgs", JSON.stringify([...seen].slice(-300)));
  await metaSet(db, "agent_cursor", res.now || now.toISOString());
  await metaSet(db, "agent_status", JSON.stringify({ ok: true, at: now.toISOString(), me: res.me || null, events: fresh.length }));
  try {
    await backfillBounceTrash(env, st, logged, now);
    await trashLoggedBounces(env, st, logged, now);
  } catch (err) {
    console.error("prospector: bounce trash failed:", err && err.message);
  }
  await checkBounceRate(env, now);
}

// ---------------------------------------------------------------------------
// Logged bounce notices leave the founder's inbox (2026-12-12)
//
// Once a bounce is written to the database (suppression, outreach.bounced_at, the event), the agent moves
// that one notice to Trash (Code.gs trash_bounces: it re-checks each message is a real bounce for that
// address, never touches the thread or the sent email, and Trash keeps it 30 days). Bounces for an address
// we never emailed aren't logged on the board, so they stay in the inbox for the founder. Ids wait in
// meta.bounce_trash_pending until the agent answers for them, so a failed call is tried again next poll.

const TRASH_PENDING_MAX = 100;

export async function trashLoggedBounces(env, st, items = [], now = new Date()) {
  const db = env.DB;
  const pending = new Map();
  for (const b of [...parseJson(st.bounce_trash_pending, []), ...items]) {
    if (b && b.id && b.to) pending.set(b.id, { id: String(b.id), to: String(b.to).toLowerCase() });
  }
  if (!pending.size) return null;
  const batch = [...pending.values()].slice(-TRASH_PENDING_MAX);
  const save = (left) => metaSet(db, "bounce_trash_pending", JSON.stringify(left)).then(() => { st.bounce_trash_pending = JSON.stringify(left); });
  let res;
  try {
    res = await callAgent(agentCfg(st), "trash_bounces", { bounces: batch.slice(0, 50) });
  } catch (err) {
    res = { ok: false, error: String((err && err.message) || err) };
  }
  if (!res || !res.ok || !Array.isArray(res.results)) {
    await save(batch);
    await metaSet(db, "bounce_trash_status", JSON.stringify({ ok: false, at: now.toISOString(), error: (res && res.error) || "no answer", waiting: batch.length }));
    return res;
  }
  const answered = new Set(res.results.map((r) => r && r.id).filter(Boolean));
  const left = batch.filter((b) => !answered.has(b.id));
  await save(left);
  const count = (status) => res.results.filter((r) => r && r.status === status).length;
  const prev = parseJson(st.bounce_trash_status, {});
  await metaSet(db, "bounce_trash_status", JSON.stringify({
    ok: true, at: now.toISOString(), trashed: count("trashed"), notices: res.notices || 0, refused: count("refused"),
    total: (prev.total || 0) + count("trashed"), waiting: left.length,
  }));
  return res;
}

// One time per BACKFILL_VERSION: bounce notices still in the inbox. One whose bounce the database already
// holds is trashed; one the agent couldn't read before (v2, 2026-12-12: "Message blocked", "Message not
// delivered") for an email we sent before it is logged now, like a fresh bounce (suppressed, follow-ups
// cancelled, board note, a policy refusal pauses), then trashed. Done once the agent has listed them
// (meta.bounce_backfill); delete that key to run it again.
const BACKFILL_VERSION = 2;

export async function backfillBounceTrash(env, st, items, now = new Date()) {
  if (parseJson(st.bounce_backfill, {}).v >= BACKFILL_VERSION) return null;
  const db = env.DB;
  const res = await callAgent(agentCfg(st), "list_bounces", { days: 90 }).catch((err) => ({ ok: false, error: err && err.message }));
  if (!res || !res.ok || !Array.isArray(res.bounces)) return null; // an older agent: try again next poll
  let matched = 0, logged = 0;
  for (const b of res.bounces.slice().reverse()) { // oldest first: the first final notice logs, later ones are only trashed
    const to = String((b && b.to) || "").toLowerCase();
    if (!b || !b.id || !to.includes("@")) continue;
    const row = await db.prepare("SELECT bounced_at, sent_at FROM outreach WHERE lower(COALESCE(sent_to, contact_email)) = ? ORDER BY id DESC LIMIT 1").bind(to).first();
    if (!row) continue;
    if (!row.bounced_at) {
      const when = Date.parse(b.date || "");
      if (!row.sent_at || !(when >= Date.parse(String(row.sent_at).replace(" ", "T") + "Z"))) continue; // older than our email
      const e = { type: "bounce", id: b.id, to, reason: b.reason || "" };
      try { await handleEvent(env, e, now); } catch (err) { console.error("prospector: backfill bounce failed:", err && err.message); }
      if (!e.logged) continue;
      logged++;
    }
    items.push({ id: b.id, to });
    matched++;
  }
  const record = { v: BACKFILL_VERSION, at: now.toISOString(), found: res.bounces.length, matched, logged };
  await metaSet(db, "bounce_backfill", JSON.stringify(record));
  st.bounce_backfill = JSON.stringify(record);
  return record;
}

const gmailLink = (env, threadId) => (threadId ? `https://mail.google.com/mail/?authuser=${encodeURIComponent(env.FOUNDER_FROM || "")}#all/${encodeURIComponent(threadId)}` : null);

export async function matchFormReply(db, from, code) {
  if (/^[a-z2-9]{6}$/.test(code || "")) {
    const match = await db.prepare("SELECT prospect_id AS prospectId FROM outreach WHERE sent_via = 'form' AND link_code = ?").bind(code).first();
    if (match) return match;
  }
  const domain = from.split("@").at(-1).replace(/^www\./, "");
  if (!from.includes("@") || !domain) return null;
  return db.prepare("SELECT p.id AS prospectId FROM prospects p JOIN outreach o ON o.prospect_id = p.id " +
    "WHERE o.sent_via = 'form' AND (? = p.domain OR substr(?, -length(p.domain)-1) = '.' || p.domain) " +
    "ORDER BY length(p.domain) DESC, o.id DESC LIMIT 1").bind(domain, domain).first();
}

async function handleEvent(env, e, now) {
  const db = env.DB;
  if (e.type === "bounce") {
    const to = String(e.to || "").toLowerCase();
    if (!to.includes("@")) return;
    const row = await db.prepare("SELECT o.id AS oid, o.prospect_id AS pid, p.name FROM outreach o JOIN prospects p ON p.id = o.prospect_id WHERE lower(COALESCE(o.sent_to, o.contact_email)) = ? ORDER BY o.id DESC LIMIT 1").bind(to).first();
    await db.prepare("INSERT OR IGNORE INTO suppression (value, reason) VALUES (?, 'bounced')").bind(to).run();
    if (!row) return;
    await db.batch([
      db.prepare("UPDATE outreach SET bounced_at = COALESCE(bounced_at, ?) WHERE id = ?").bind(sqlTime(now), row.oid),
      db.prepare("UPDATE touches SET state = 'cancelled', note = 'bounced' WHERE outreach_id = ? AND state = 'queued'").bind(row.oid),
      db.prepare("INSERT INTO events (prospect_id, action, via, detail) VALUES (?, 'bounce', 'agent', ?)").bind(row.pid, String(e.reason || "").slice(0, 200)),
    ]);
    e.logged = true; // written: the notice may now be trashed from the mailbox (trashLoggedBounces)
    if (isPolicyBounce(e.reason)) {
      await pauseAuto(env, `The mail server for ${row.name} refused our email as blocked or against its policy.`);
      await notify(env, `Auto-send paused: ${row.name}'s mail server refused our email`, ["Their mail server said our email was blocked or against its policy. That's a problem with how our mail is seen, not a wrong address.", "This one needs you: auto-send stays paused until you've looked. Resume it from the board when you're ready."]);
    } else {
      await outreachNote(env, `Bounced: ${row.name} (address skipped, nothing to do)`);
    }
    return;
  }
  if (e.type !== "reply") return;
  const from = String(e.from || "").toLowerCase();
  let match = e.thread_id ? await db.prepare("SELECT prospect_id AS prospectId FROM outreach WHERE thread_ref = ? ORDER BY id DESC LIMIT 1").bind(e.thread_id).first() : null;
  if (!match && from.includes("@")) match = await matchSentCopy(db, [from], e.subject);
  const formMatch = match ? null : await matchFormReply(db, from, e.form_code);
  match ||= formMatch;
  if (!match) return; // not one of ours
  const p = await db.prepare("SELECT id, name, domain FROM prospects WHERE id = ?").bind(match.prospectId).first();
  if (!p) return;
  const bareNo = !e.auto && formMatch && /^\s*no[.!]?\s*$/i.test(String(e.text || "").split(/\r?\n\s*\r?\n/)[0]);
  const heard = { subject: e.subject, text: e.text, auto: !!e.auto, headers: e.headers };
  const kind = bareNo ? "stop" : classifyReply(heard);
  const snippet = String(e.text || "").replace(/\s+/g, " ").trim().slice(0, 300);
  const link = gmailLink(env, e.thread_id);
  if (kind === "auto") {
    // An automatic reply isn't a reply: the prospect stays 'sent', so follow-ups go on as planned.
    // A "we received your message" autoresponder also gets a light draft answer (replykit.js).
    const autoKind = autoReplyKind(heard);
    await db.prepare("INSERT INTO events (prospect_id, action, via, detail) VALUES (?, 'auto-reply', 'agent', ?)").bind(p.id, ((autoKind === "ack" ? "ack: " : "away: ") + snippet).slice(0, 120)).run();
    if (autoKind === "ack") await recordAutoReply(env, p, e).catch((err) => console.error("prospector: recordAutoReply failed:", err && err.message));
    return;
  }
  if (kind === "stop" || kind === "angry") {
    if (from.includes("@")) await db.prepare("INSERT OR IGNORE INTO suppression (value, reason) VALUES (?, ?)").bind(from, `reply: ${kind}`).run();
    await markProspect(env, p.id, "never", "agent", { detail: snippet.slice(0, 200) });
    if (kind === "angry") {
      await pauseAuto(env, `A reply from ${p.name} sounded upset.`);
      await notify(env, `Auto-send paused: ${p.name} replied angrily`, [`${p.name} replied: "${snippet}"`, "Auto-send is paused until you've read it. They're on the do-not-contact list. Resume it from the board when you're ready."], link);
    } else {
      await notify(env, `${p.name} asked us to stop`, [`${p.name} replied: "${snippet}"`, "They're on the do-not-contact list and won't get anything more."], link);
    }
    return;
  }
  await markProspect(env, p.id, "replied", "agent", { detail: snippet.slice(0, 200) });
  // A first reply gets a draft answer from the reply kit (src/replykit.js), which then tells the founder;
  // a later one just tells him.
  const kit = await recordReply(env, p, e).catch((err) => { console.error("prospector: recordReply failed:", err && err.message); return { queued: false }; });
  if (!kit.queued) await notify(env, `Reply from ${p.name}`, [`${p.name} replied: "${snippet}"`, "Follow-ups to them are cancelled. Answer from your Gmail."], link);
}

// True when a bounce reason says the receiving server refused us (spam block or policy), not that the
// address is wrong. Enhanced code 5.7.x is the standard "security or policy" class; 5.1.x is a bad address.
// Addresses and host names are dropped first, so "spam" or "policy" inside one doesn't count.
// The agent (Code.gs parseBounce_) reports "Message blocked" notices since 2026-12-12; their reason is the
// remote server's line, so a recipient-level refusal (Exchange's "550 5.4.1 Recipient address rejected:
// Access denied") stays an ordinary bounce and only a 5.7.x or spam/policy wording pauses. Spam-button complaints
// aren't reported to us at all; an angry reply is the only complaint we can see, and it pauses (above).
export function isPolicyBounce(reason) {
  const t = String(reason || "").replace(/\S+@\S+/g, " ").replace(/\b(?:[a-z0-9-]+\.)+[a-z]{2,}\b/gi, " ");
  if (/\b5\.1\.\d{1,3}\b/.test(t)) return false;
  if (/\b5\.7\.\d{1,3}\b/.test(t)) return true;
  return /\b(blocked|blacklist(ed)?|blocklist(ed)?|spam|policy)\b/i.test(t);
}

const BOUNCE_MIN_SENDS = 30;
const BOUNCE_MAX_RATE = 0.08;
const BOUNCE_MAX_24H = 4;

// A plain Discord line in #outreach, with no buttons: something that happened and needs nothing from the founder.
async function outreachNote(env, content) {
  try {
    const { discordSend } = await import("./discord.js");
    await discordSend(env, "outreach", { content: content.slice(0, 1900) });
  } catch (e) {
    console.error("prospector: outreach note failed:", e && e.message);
  }
}

// Bounces never pause sending; a pattern of them slows it down for the rest of the day (Eastern), since they
// hurt a sender's reputation. Slows when more than 8% of at least 30 automatic first emails bounced, or when
// 4 or more bounces came in within 24 hours, counted since the last resume or slowdown (up to 14 days).
async function checkBounceRate(env, now) {
  const db = env.DB;
  const st = await autoState(env);
  const today = etParts(now).ymd;
  if (st.paused || slowedOn(st, today)) return;
  let from = now.getTime() - 14 * 86400000;
  const since = Math.max(...[st.auto_resumed_at, st.auto_slow_at].map((v) => (v ? Date.parse(v) : NaN)).filter(Number.isFinite), -Infinity);
  const afterResume = since > from;
  if (afterResume) from = since;
  const op = afterResume ? ">" : ">=";
  const r = await db.prepare(`SELECT COUNT(*) AS sent, SUM(CASE WHEN bounced_at IS NOT NULL THEN 1 ELSE 0 END) AS bounced FROM outreach WHERE sent_via = 'auto' AND sent_at ${op} ?`).bind(sqlTime(new Date(from))).first();
  const sent = (r && r.sent) || 0;
  const bounced = (r && r.bounced) || 0;
  // Counted by when the bounce came in, so a late bounce for an email sent before the resume still counts.
  const dayFrom = sqlTime(new Date(Math.max(from, now.getTime() - 86400000)));
  const d = await db.prepare("SELECT COUNT(*) AS n FROM outreach WHERE sent_via = 'auto' AND bounced_at > ?").bind(dayFrom).first();
  const inDay = (d && d.n) || 0;
  let n = 0;
  if (inDay >= BOUNCE_MAX_24H) n = inDay;
  else if (sent >= BOUNCE_MIN_SENDS && bounced / sent > BOUNCE_MAX_RATE) n = bounced;
  if (!n) return;
  await metaSet(db, "auto_slow_until", today);
  await metaSet(db, "auto_slow_at", now.toISOString());
  await outreachNote(env, `Slowing down today: ${n} bounces. Back to normal tomorrow, nothing for you to do.`);
}

// ---------------------------------------------------------------------------
// The morning email: what goes out today

export async function dailyPlanEmail(env, fill) {
  const db = env.DB;
  const board = await (await import("./tokens.js")).boardUrl(env);
  const { sendToFounder } = await import("./mail.js");
  const st = await autoState(env);
  const sum = await autoSummary(env);
  const { results } = await db.prepare(
    `SELECT p.name, o.send_at, 'first email' AS what, p.id AS pid FROM outreach o JOIN prospects p ON p.id = o.prospect_id WHERE o.auto_state = 'queued'
     UNION ALL SELECT p.name, t.due_at, 'follow-up ' || t.n, p.id AS pid FROM touches t JOIN prospects p ON p.id = t.prospect_id WHERE t.state = 'queued'
     ORDER BY 2 LIMIT 40`,
  ).all();
  const lines = (results || []).map((r) => `${whenLabel(r.send_at)}  ${r.name} (${r.what})`);
  const subject = lines.length ? `${lines.length} emails queued to go out automatically` : "Auto-send: nothing queued";
  const intro = `Auto-send is ${st.paused ? "PAUSED" : "on"}. It sends weekdays between 9:30 AM and 3:30 PM Eastern, up to ${sum.cap} a day${fill && fill.queued ? `; ${fill.queued} new ones were just queued` : ""}. Open the board to cancel any of them.`;
  const text = [subject, "", intro, "", ...(lines.length ? lines : ["(nothing queued)"]), "", `Your prospect board: ${board}`].join("\n");
  const html = `<div style="font-family:Arial,Helvetica,sans-serif;font-size:15px;line-height:1.5;color:#1f2937;max-width:640px"><h1 style="font-size:20px;margin:0 0 6px">${esc(subject)}</h1><p style="margin:0 0 10px;color:#4b5563">${esc(intro)}</p>${lines.length ? `<ul style="margin:0 0 12px;padding-left:20px">${lines.map((l) => `<li>${esc(l)}</li>`).join("")}</ul>` : ""}<p style="margin:0"><a href="${esc(board)}" style="display:inline-block;padding:10px 16px;border-radius:8px;background:#4338ca;color:#ffffff;font-weight:bold;text-decoration:none">Open your prospect board</a></p></div>`;
  await sendToFounder(env, subject, text, html);
  const { discordSend, discordButtons } = await import("./discord.js");
  const actionRows = [];
  actionRows.push(st.paused
    ? { id: "auto:resume", label: "Resume auto-send", style: 3 }
    : { id: "auto:pause", label: "Pause auto-send", style: 2 });
  for (const r of (results || []).slice(0, 20)) {
    if (r.what === "first email") actionRows.push({ id: `prospect:cancel:${r.pid}`, label: `Cancel ${r.name}`.slice(0, 80) });
    else actionRows.push({ id: `prospect:nofollow:${r.pid}`, label: `Stop follow-ups: ${r.name}`.slice(0, 80) });
  }
  await discordSend(env, "hq", { content: `**${subject}**\n${intro}\n${(lines.length ? lines : ["(nothing queued)"]).join("\n")}`.slice(0, 1900), components: discordButtons(actionRows.slice(0, 5)) });
}
