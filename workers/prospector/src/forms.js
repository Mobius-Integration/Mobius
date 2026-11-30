// Live submission is intentionally not implemented; see _planning/form-only-prospects-plan.md.
import publicContact from "../../shared/public-contact.cjs";
import { BOT_CHECK_NAMES, FORM_BLOCK_REASONS, reportableFieldName } from "../../shared/form-check.js";
import { hostOf } from "./contacts.js";
import { discordSend } from "./discord.js";
import { FORBIDDEN, formText } from "./digest.js";
import { formSiteKey, formSitesAvailable } from "./form-sites.js";
import { linkedBody, plausible } from "./outbox.js";
import { addDays, etParts, etToUtc, sqlTime, WINDOW } from "./outbox-rules.js";
import { sendToDeepSearch } from "./routes.js";

const SENDER = {
  name: "Mario Barillas", company: "Mobius Integration", email: "mario@mobiusintegration.com",
  phone: publicContact.phone, website: "https://mobiusintegration.com",
};
const OPT_OUT = "Not interested? Reply 'no' and I won't reach out again.";
const WHY = { blocked_captcha: "captcha", blocked_fields: "fields", blocked_policy: "policy", failed: "failed" };
const REASONS = new Set([...BOT_CHECK_NAMES, ...FORM_BLOCK_REASONS]);
const UNSUPPRESSED = "NOT EXISTS (SELECT 1 FROM suppression s WHERE lower(s.value) = lower(p.domain))";
const ACTIVE = "p.c_route = 'form' AND p.status = 'digested' AND COALESCE(p.c_auto, 0) = 0 " +
  "AND o.founder_status = 'drafted' AND o.auto_state = 'form' AND o.contact_email IS NULL AND " + UNSUPPRESSED;
const AVAILABLE = formSitesAvailable("f.site_key", "f.form_site_key", "f.id");
const RUNNING = "NOT EXISTS (SELECT 1 FROM meta WHERE key = 'forms_paused' AND value = '1')";
const WITHIN_CAP = "NOT EXISTS (SELECT 1 FROM form_jobs WHERE done_at > ?) " +
  "AND (SELECT COUNT(*) FROM form_jobs WHERE done_at >= ? AND done_at < ?) < ?";
const RUN_GAP = 15 * 60_000;
const STALE = 10 * 60_000;
const changes = (r) => Number(r?.meta?.changes || 0);

function windowFor(now) {
  const { dow, h, min, ymd } = etParts(now);
  const minute = h * 60 + min;
  return dow >= 1 && dow <= 5 && minute >= WINDOW.start && minute < WINDOW.end ? ymd : null;
}

function capArgs(env, now, day) {
  const configured = Number(env.FORMS_DAILY_CAP ?? 10);
  const cap = Number.isSafeInteger(configured) && configured >= 0 ? configured : 10;
  const from = sqlTime(etToUtc(day, 0)), to = sqlTime(etToUtc(addDays(day, 1), 0));
  const before = sqlTime(new Date(now.getTime() - RUN_GAP));
  return [before, from, to, cap];
}

export async function formAgentAuthorized(request, db) {
  const token = /^Bearer (\S+)$/.exec(request.headers.get("authorization") || "")?.[1];
  if (!token || token.length > 4096) return false;
  const expected = (await db.prepare("SELECT value FROM meta WHERE key = 'agent_token'").first())?.value;
  if (!expected) return false;
  const bytes = new TextEncoder();
  const [a, b] = await Promise.all([token, expected].map(async (x) => new Uint8Array(await crypto.subtle.digest("SHA-256", bytes.encode(x)))));
  return a.reduce((diff, byte, i) => diff | (byte ^ b[i]), 0) === 0;
}

export function ownFormUrl(value, site) {
  try {
    const url = new URL(value);
    return /^https?:$/.test(url.protocol) && !url.username && !url.password && hostOf(url.href) === site ? url : null;
  } catch {
    return null;
  }
}

export async function claimForm(env, now = new Date()) {
  const db = env.DB;
  const expired = await db.prepare("SELECT id FROM form_jobs WHERE state = 'claimed' AND claimed_at <= ?")
    .bind(sqlTime(new Date(now.getTime() - STALE))).all();
  for (const job of expired.results || []) {
    await reportForm(env, { id: job.id, state: "failed", reason: "helper interrupted", fields: [] }, now);
  }
  const day = windowFor(now);
  if (!day) return null;
  const stamp = sqlTime(now);
  const claimed = await db.prepare("UPDATE form_jobs SET state = 'claimed', claimed_at = ? " +
    "WHERE id = (SELECT f.id FROM form_jobs f JOIN prospects p ON p.id = f.prospect_id JOIN outreach o ON o.id = f.outreach_id AND o.prospect_id = p.id " +
    "WHERE f.state = 'queued' AND (f.run_at IS NULL OR f.run_at <= ?) AND " + ACTIVE +
    " AND " + AVAILABLE + " AND " + RUNNING + " AND NOT EXISTS (SELECT 1 FROM form_jobs WHERE state = 'claimed') AND " + WITHIN_CAP +
    " ORDER BY COALESCE(f.run_at, f.created_at), f.id LIMIT 1) RETURNING id")
    .bind(stamp, stamp, ...capArgs(env, now, day)).first();
  if (!claimed) return null;

  const row = await db.prepare("SELECT f.form_url, f.site_key, f.form_site_key, p.name, p.domain, p.website, p.track, p.kind, o.draft_subject, o.draft_body, o.link_code, " +
    "(SELECT final_url FROM checks WHERE prospect_id = p.id ORDER BY id DESC LIMIT 1) AS final_url " +
    "FROM form_jobs f JOIN prospects p ON p.id = f.prospect_id JOIN outreach o ON o.id = f.outreach_id WHERE f.id = ?").bind(claimed.id).first();
  const site = hostOf(row.final_url || row.website);
  if (!site || !plausible(row) || !ownFormUrl(row.form_url, site) ||
      row.site_key !== formSiteKey(row.website) || row.form_site_key !== formSiteKey(row.form_url)) {
    await reportForm(env, { id: claimed.id, state: "blocked_policy", reason: "outside business site", fields: [] }, now);
    return null;
  }
  if (!row.draft_body?.trim()) {
    await reportForm(env, { id: claimed.id, state: "blocked_fields", reason: "missing sender fields", fields: [] }, now);
    return null;
  }
  const draft = formText(row.draft_body);
  if (FORBIDDEN.test(draft) || FORBIDDEN.test(row.draft_subject) || /\bnot\s+secure\b/i.test(draft + "\n" + row.draft_subject)) {
    await reportForm(env, { id: claimed.id, state: "blocked_policy", reason: "draft disallowed", fields: [] }, now);
    return null;
  }
  const message = (row.link_code ? linkedBody(draft, row.link_code) : draft) + "\n" + SENDER.email +
    (draft.includes(OPT_OUT) ? "" : "\n\n" + OPT_OUT);
  return {
    id: claimed.id, url: row.form_url, business: row.name, site, subject: row.draft_subject,
    message, sender: SENDER, dryRun: true,
  };
}

function validReport(body) {
  return body && Number.isSafeInteger(body.id) && body.id > 0 &&
    typeof body.state === "string" && (Object.hasOwn(WHY, body.state) || body.state === "dry_run") &&
    (body.reason === null || REASONS.has(body.reason)) && Array.isArray(body.fields) && body.fields.length <= 50 &&
    body.fields.every(reportableFieldName);
}

export async function reportForm(env, body, now = new Date()) {
  if (!validReport(body)) return false;
  const { id, state, reason, fields } = body;
  const db = env.DB, stamp = sqlTime(now);
  const job = await db.prepare("SELECT prospect_id, state FROM form_jobs WHERE id = ?").bind(id).first();
  if (!job) return false;
  if (job.state === state) return true;
  if (job.state !== "claimed") return false;

  const update = db.prepare("UPDATE form_jobs SET state = ?, reason = ?, fields = ?, done_at = ? " +
    "WHERE id = ? AND state = 'claimed'")
    .bind(state, reason, JSON.stringify([...new Set(fields)]), stamp, id);
  if (Object.hasOwn(WHY, state)) {
    const [result] = await sendToDeepSearch(db, job.prospect_id, WHY[state], { update, formState: state });
    return !!changes(result);
  }
  return !!changes(await update.run());
}

export async function formActivityLine(db, from, to) {
  const row = await db.prepare("SELECT SUM(state = 'dry_run') AS dry, " +
    "SUM(state = 'blocked_captcha') AS captcha FROM form_jobs WHERE done_at >= ? AND done_at < ?").bind(from, to).first();
  const { dry = 0, captcha = 0 } = row || {};
  return dry || captcha ? "Forms: " + (dry || 0) + " dry runs, " +
    (captcha || 0) + " stopped at a bot check (moved to deeper search)" : "";
}

export async function postFormDryRunSummary(env, now = new Date()) {
  const { dow, h, min, ymd } = etParts(now);
  if (dow < 1 || dow > 5 || h * 60 + min < WINDOW.end + 15) return false;
  const db = env.DB, key = "forms_dry_summary_" + ymd;
  if (await db.prepare("SELECT 1 FROM meta WHERE key = ?").bind(key).first()) return false;
  const { results = [] } = await db.prepare("SELECT id, fields FROM form_jobs WHERE state = 'dry_run' AND done_at >= ? AND done_at < ? ORDER BY id")
    .bind(sqlTime(etToUtc(ymd, 0)), sqlTime(etToUtc(addDays(ymd, 1), 0))).all();
  if (!results.length) return false;
  const nonce = "forms-dry-" + ymd;
  const lines = results.map((row) => {
    const fields = JSON.parse(row.fields || "[]");
    return "Form " + row.id + " preview fields: " + (fields.join(", ") || "none");
  });
  const content = ([results.length + " form dry runs today. Preview screenshots are on the PC.", ...lines].join("\n")).slice(0, 1900);
  const message = await discordSend(env, "outreach", { content, nonce, enforce_nonce: true });
  if (!message) return false;
  await db.prepare("INSERT OR IGNORE INTO meta (key, value) VALUES (?, 'sent')").bind(key).run();
  return true;
}

