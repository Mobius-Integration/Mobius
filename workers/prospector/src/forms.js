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
const SENT = new Set(["submitted", "unconfirmed"]);
const REASONS = new Set([...BOT_CHECK_NAMES, ...FORM_BLOCK_REASONS]);
const PLATFORMS = new Set(["wix", "squarespace", "gravity-forms", "wpforms", "contact-form-7", "hubspot", "webflow", "wordpress", "shopify"]);
const UNSUPPRESSED = "NOT EXISTS (SELECT 1 FROM suppression s WHERE lower(s.value) = lower(p.domain))";
const ACTIVE = "p.c_route = 'form' AND p.status = 'digested' AND COALESCE(p.c_auto, 0) = 0 " +
  "AND o.founder_status = 'drafted' AND o.auto_state = 'form' AND o.contact_email IS NULL AND " + UNSUPPRESSED;
const AVAILABLE = formSitesAvailable("f.site_key", "f.form_site_key", "f.id");
const ACTIVE_JOB = "EXISTS (SELECT 1 FROM prospects p JOIN outreach o ON o.id = f.outreach_id AND o.prospect_id = p.id " +
  "WHERE p.id = f.prospect_id AND " + ACTIVE + ")";
const LAST = "(SELECT value FROM meta WHERE key = 'forms_last_attempt')";
const LIVE = "EXISTS (SELECT 1 FROM meta WHERE key = 'forms_live' AND value = '1')";
const RUNNING = "NOT EXISTS (SELECT 1 FROM meta WHERE key = 'forms_paused' AND value = '1')";
const WITHIN_CAP = "COALESCE(json_extract(" + LAST + ", '$.at'), '') <= ? " +
  "AND NOT EXISTS (SELECT 1 FROM form_jobs WHERE state IN ('submitted','unconfirmed') AND done_at > ?) " +
  "AND MAX(COALESCE((SELECT CASE WHEN json_extract(value, '$.day') = ? THEN json_extract(value, '$.count') END FROM meta WHERE key = 'forms_last_attempt'), 0), " +
  "(SELECT COUNT(*) FROM form_jobs WHERE state IN ('submitted','unconfirmed') AND done_at >= ? AND done_at < ?)) " +
  "+ (SELECT COUNT(*) FROM form_jobs WHERE state = 'dry_run' AND done_at >= ? AND done_at < ?) < ?";
const SEND_GAP = 15 * 60_000;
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
  const before = sqlTime(new Date(now.getTime() - SEND_GAP));
  return [before, before, day, from, to, from, to, cap];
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
  const expired = await db.prepare("SELECT id, reason, claim_token FROM form_jobs WHERE state = 'claimed' AND claimed_at <= ?")
    .bind(sqlTime(new Date(now.getTime() - STALE))).all();
  for (const job of expired.results || []) {
    const state = job.reason === "live_started" ? "unconfirmed" : job.reason === "live_approved" ? "queued" : "failed";
    const reason = state === "unconfirmed" ? "confirmation unavailable" : state === "failed" ? "helper interrupted" : null;
    await reportForm(env, { id: job.id, claimToken: job.claim_token, state, reason, fields: [] }, now);
  }
  const day = windowFor(now);
  if (!day) return null;
  const stamp = sqlTime(now), claimToken = crypto.randomUUID();
  const live = env.FORMS_DRY_RUN === "1" ? "0" : LIVE;
  const claimed = await db.prepare("UPDATE form_jobs SET state = 'claimed', claimed_at = ?, claim_token = ?, reason = CASE WHEN " + live + " THEN 'live_claim' ELSE 'dry_run_claim' END " +
    "WHERE id = (SELECT f.id FROM form_jobs f JOIN prospects p ON p.id = f.prospect_id JOIN outreach o ON o.id = f.outreach_id AND o.prospect_id = p.id " +
    "WHERE f.state = 'queued' AND (f.run_at IS NULL OR f.run_at <= ?) AND " + ACTIVE +
    " AND " + AVAILABLE + " AND " + RUNNING + " AND NOT EXISTS (SELECT 1 FROM form_jobs WHERE state = 'claimed') AND " + WITHIN_CAP +
    " ORDER BY COALESCE(f.run_at, f.created_at), f.id LIMIT 1) RETURNING id, reason")
    .bind(stamp, claimToken, stamp, ...capArgs(env, now, day)).first();
  if (!claimed) return null;

  const row = await db.prepare("SELECT f.form_url, f.site_key, f.form_site_key, p.name, p.domain, p.website, p.track, p.kind, o.draft_subject, o.draft_body, o.link_code, " +
    "(SELECT final_url FROM checks WHERE prospect_id = p.id ORDER BY id DESC LIMIT 1) AS final_url " +
    "FROM form_jobs f JOIN prospects p ON p.id = f.prospect_id JOIN outreach o ON o.id = f.outreach_id WHERE f.id = ?").bind(claimed.id).first();
  const site = hostOf(row.final_url || row.website);
  if (!site || !plausible(row) || !ownFormUrl(row.form_url, site) ||
      row.site_key !== formSiteKey(row.website) || row.form_site_key !== formSiteKey(row.form_url)) {
    await reportForm(env, { id: claimed.id, claimToken, state: "blocked_policy", reason: "outside business site", fields: [] }, now);
    return null;
  }
  if (!row.draft_body?.trim()) {
    await reportForm(env, { id: claimed.id, claimToken, state: "blocked_fields", reason: "missing sender fields", fields: [] }, now);
    return null;
  }
  const draft = formText(row.draft_body);
  if (FORBIDDEN.test(draft) || FORBIDDEN.test(row.draft_subject) || /\bnot\s+secure\b/i.test(draft + "\n" + row.draft_subject)) {
    await reportForm(env, { id: claimed.id, claimToken, state: "blocked_policy", reason: "draft disallowed", fields: [] }, now);
    return null;
  }
  const message = (row.link_code ? linkedBody(draft, row.link_code) : draft) + "\n" + SENDER.email +
    (draft.includes(OPT_OUT) ? "" : "\n\n" + OPT_OUT);
  return {
    id: claimed.id, claimToken, url: row.form_url, business: row.name, site, subject: row.draft_subject,
    message, sender: SENDER, dryRun: claimed.reason !== "live_claim",
  };
}

function requeueClaim(db, id, claimToken, runAt = null, reason = null) {
  return db.prepare("UPDATE form_jobs SET state = 'queued', reason = NULL, claim_token = NULL, claimed_at = NULL, " +
    "run_at = COALESCE(?, run_at) WHERE id = ? AND claim_token = ? AND state = 'claimed' " +
    "AND reason IN ('live_claim', 'live_approved') AND (? IS NULL OR reason = ?)")
    .bind(runAt, id, claimToken, reason, reason).run();
}

function liveGuard(reason) {
  return "f.id = ? AND f.claim_token = ? AND f.state = 'claimed' AND f.reason = '" + reason + "' AND f.claimed_at > ? AND " +
    RUNNING + " AND " + LIVE + " AND " + AVAILABLE + " AND " + ACTIVE_JOB + " AND " + WITHIN_CAP +
    " AND COALESCE(json_extract(" + LAST + ", '$.host'), '') <> ?" +
    " AND (? IS NULL OR COALESCE(json_extract(" + LAST + ", '$.platform'), '') <> ?)";
}

function liveArgs(env, now, day, { id, claimToken, host, platform }) {
  return [id, claimToken, sqlTime(new Date(now.getTime() - STALE)), ...capArgs(env, now, day), host, platform, platform];
}

async function liveForm(env, { id, claimToken, host, platform = null } = {}, now, dispatch) {
  if (!Number.isSafeInteger(id) || id < 1 || typeof claimToken !== "string" || claimToken.length !== 36 ||
      typeof host !== "string" || host.length > 253 || !/^[a-z0-9.-]+$/.test(host) ||
      (platform !== null && !PLATFORMS.has(platform))) return false;
  const db = env.DB, day = windowFor(now), stamp = sqlTime(now);
  const reason = dispatch ? "live_approved" : "live_claim";
  const job = await db.prepare("SELECT form_url FROM form_jobs WHERE id = ? AND claim_token = ? AND state = 'claimed' AND reason = ?")
    .bind(id, claimToken, reason).first();
  if (!job) return false;
  if (day && env.FORMS_DRY_RUN !== "1" && hostOf(job.form_url) === host) {
    const args = liveArgs(env, now, day, { id, claimToken, host, platform });
    if (!dispatch) {
      const approved = await db.prepare("UPDATE form_jobs AS f SET reason = 'live_approved' WHERE " + liveGuard(reason)).bind(...args).run();
      if (changes(approved)) return true;
    } else {
      // This write reserves both business keys and holds the mode lock for the intercepted POST.
      const [started] = await db.batch([
        db.prepare("UPDATE form_jobs AS f SET reason = 'live_started', claimed_at = ? WHERE " + liveGuard(reason)).bind(stamp, ...args),
        db.prepare("INSERT INTO meta (key, value) SELECT 'forms_last_attempt', json_object(" +
          "'id', ?, 'at', ?, 'host', ?, 'platform', ?, 'day', ?, 'count', 1 + COALESCE((SELECT CASE WHEN json_extract(value, '$.day') = ? THEN json_extract(value, '$.count') END FROM meta WHERE key = 'forms_last_attempt'), 0)) " +
          "WHERE EXISTS (SELECT 1 FROM form_jobs WHERE id = ? AND claim_token = ? AND state = 'claimed' AND reason = 'live_started') " +
          "AND COALESCE(json_extract(" + LAST + ", '$.id'), 0) <> ? ON CONFLICT(key) DO UPDATE SET value = excluded.value")
          .bind(id, stamp, host, platform, day, day, id, claimToken, id),
      ]);
      if (changes(started)) return true;
    }
  }
  await requeueClaim(db, id, claimToken, sqlTime(new Date(now.getTime() + SEND_GAP)), reason);
  return false;
}

export const approveForm = (env, body, now = new Date()) => liveForm(env, body, now, false);
export const dispatchForm = (env, body, now = new Date()) => liveForm(env, body, now, true);

function validReport(body) {
  return body && Number.isSafeInteger(body.id) && body.id > 0 &&
    (Object.hasOwn(WHY, body.state) || SENT.has(body.state) || body.state === "dry_run" || body.state === "queued") &&
    (body.reason === null || REASONS.has(body.reason)) && Array.isArray(body.fields) && body.fields.length <= 50 &&
    body.fields.every(reportableFieldName);
}

export async function reportForm(env, body, now = new Date()) {
  if (!validReport(body)) return false;
  const { id, claimToken, state, reason, fields } = body;
  const db = env.DB, stamp = sqlTime(now);
  const job = await db.prepare("SELECT prospect_id, outreach_id, state, reason, claim_token FROM form_jobs WHERE id = ?").bind(id).first();
  if (!job) return false;
  if (job.state === state) return true;
  if (claimToken !== undefined && job.claim_token !== claimToken) return state === "queued";
  if (state === "queued") return !!changes(await requeueClaim(db, id, job.claim_token));
  if (job.state !== "claimed" || SENT.has(state) !== (job.reason === "live_started") ||
      (state === "dry_run" && job.reason !== "dry_run_claim")) return false;

  const update = db.prepare("UPDATE form_jobs SET state = ?, reason = ?, fields = ?, done_at = ? " +
    "WHERE id = ? AND state = 'claimed' AND reason = ? AND claim_token IS ?")
    .bind(state, reason, JSON.stringify([...new Set(fields)]), stamp, id, job.reason, job.claim_token);
  if (Object.hasOwn(WHY, state)) {
    const [result] = await sendToDeepSearch(db, job.prospect_id, WHY[state], { update, formState: state });
    return !!changes(result);
  }
  if (state === "dry_run") return !!changes(await update.run());

  const finished = "EXISTS (SELECT 1 FROM form_jobs WHERE id = ? AND state = ?)";
  const [result] = await db.batch([
    update,
    db.prepare("UPDATE outreach SET sent_via = 'form', founder_status = 'sent', auto_state = 'sent', sent_at = COALESCE(sent_at, ?), no_followups = 1, updated_at = ? WHERE id = ? AND " + finished)
      .bind(stamp, stamp, job.outreach_id, id, state),
    db.prepare("UPDATE prospects SET status = 'sent', updated_at = ? WHERE id = ? AND status = 'digested' AND " + finished)
      .bind(stamp, job.prospect_id, id, state),
    db.prepare("UPDATE touches SET state = 'cancelled', note = 'sent via form' WHERE outreach_id = ? AND state = 'queued' AND " + finished)
      .bind(job.outreach_id, id, state),
  ]);
  return !!changes(result);
}

export async function formActivityLine(db, from, to) {
  const row = await db.prepare("SELECT SUM(state IN ('submitted','unconfirmed')) AS sent, SUM(state = 'dry_run') AS dry, " +
    "SUM(state = 'blocked_captcha') AS captcha FROM form_jobs WHERE done_at >= ? AND done_at < ?").bind(from, to).first();
  const { sent = 0, dry = 0, captcha = 0 } = row || {};
  return sent || dry || captcha ? "Forms: " + (sent || 0) + " sent, " + (dry || 0) + " dry runs, " +
    (captcha || 0) + " stopped at a bot check (moved to deeper search)" : "";
}

// #outreach gets the local preview inventory after the forms window closes.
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

