// Assign checked contact lookups and old no-email drafts to their next contact route.
import { formSiteKey, formSitesAvailable } from "./form-sites.js";
import { hostOf } from "./contacts.js";
import { formText, PICK_COLUMNS, prepareOne } from "./digest.js";
import { metaSet, plausible } from "./outbox.js";
import { etParts, restaurantHold } from "./outbox-rules.js";

const LATEST = "(SELECT MAX(id) FROM outreach WHERE prospect_id = p.id)";
const UNSUPPRESSED = "p.domain NOT IN (SELECT value FROM suppression)";
const MAY_ROUTE = `p.c_route IS NULL AND ${UNSUPPRESSED} AND (
  (p.status = 'checked' AND p.c_checked_at IS NOT NULL AND COALESCE(p.c_auto, 0) = 0)
  OR (p.status = 'digested' AND EXISTS (
    SELECT 1 FROM outreach o WHERE o.id = ${LATEST}
      AND o.contact_email IS NULL AND o.auto_state IS NULL AND o.founder_status = 'drafted'
  ))
)`;

function enqueueDeep(db, id, why, formState) {
  return db.prepare(`INSERT INTO deep_search (prospect_id, why)
    SELECT p.id, ? FROM prospects p WHERE p.id = ? AND c_route = 'deep'
      AND (? IS NULL OR EXISTS (SELECT 1 FROM form_jobs f WHERE f.prospect_id = p.id AND f.state = ?))
    ON CONFLICT(prospect_id) DO NOTHING`).bind(why, id, formState, formState);
}

// A form outcome and its handoff share one transaction.
export function sendToDeepSearch(db, prospectId, why, { update, formState = null } = {}) {
  return db.batch([
    ...(update ? [update] : []),
    db.prepare(`UPDATE prospects AS p SET c_route = 'deep', updated_at = datetime('now')
      WHERE p.id = ? AND (${MAY_ROUTE} OR
        (p.c_route = 'form' AND p.status = 'digested' AND ${UNSUPPRESSED}))
        AND (? IS NULL OR EXISTS (SELECT 1 FROM form_jobs f WHERE f.prospect_id = p.id AND f.state = ?))`)
      .bind(prospectId, formState, formState),
    enqueueDeep(db, prospectId, why, formState),
  ]);
}

function formContact(p) {
  const url = p.c_url ?? (p.c_checked_at ? null : p.draft_url);
  const form = p.c_form ?? (p.c_checked_at ? 0 : p.draft_form);
  if (p.c_hidden || !form || !url) return null;
  try {
    const parsed = new URL(url);
    const site = hostOf(p.final_url || p.website);
    if (/^https?:$/.test(parsed.protocol) && !parsed.username && !parsed.password &&
        site && hostOf(url) === site) return { email: null, url, form: true };
  } catch { /* Deep search handles missing or invalid contact URLs. */ }
  return null;
}

async function enqueueForm(env, p, contact) {
  const db = env.DB;
  const site = formSiteKey(p.website), formSite = formSiteKey(contact.url);
  if (!site || !formSite) return;
  const oldDraft = p.status === "digested" ? p.outreach_id : null;
  const keys = "(SELECT ? AS site_key, ? AS form_site_key) keys";
  const available = formSitesAvailable("keys.site_key", "keys.form_site_key");
  if (!oldDraft && !await db.prepare(`SELECT 1 FROM ${keys} WHERE ${available}`).bind(site, formSite).first()) return;
  const item = oldDraft ? null : await prepareOne(env, p, contact);
  const statements = [
    db.prepare(`INSERT INTO form_jobs (prospect_id, outreach_id, form_url, site_key, form_site_key)
      SELECT p.id, ?, ?, keys.site_key, keys.form_site_key
      FROM prospects p CROSS JOIN ${keys}
      WHERE p.id = ? AND ${MAY_ROUTE} AND ${available}
        AND p.status = ? AND (? IS NULL OR ? = ${LATEST})
      ON CONFLICT(prospect_id) DO NOTHING`).bind(oldDraft, contact.url, site, formSite, p.id, p.status, oldDraft, oldDraft),
  ];

  if (item) {
    statements.push(
      db.prepare(`INSERT INTO outreach (prospect_id, digest_date, draft_subject, draft_body, model, contact_url, contact_form, angle, auto_state)
        SELECT p.id, date('now'), ?, ?, ?, ?, 1, ?, 'form'
          FROM prospects p JOIN form_jobs f ON f.prospect_id = p.id
         WHERE p.id = ? AND p.status = 'checked' AND p.c_route IS NULL AND f.outreach_id IS NULL`)
        .bind(item.draft.subject, formText(item.full), item.draft.model, contact.url, item.draft.angle || null, p.id),
      db.prepare(`UPDATE form_jobs SET outreach_id = (SELECT MAX(id) FROM outreach WHERE prospect_id = ?)
        WHERE prospect_id = ? AND outreach_id IS NULL`).bind(p.id, p.id),
    );
  } else {
    statements.push(db.prepare(`UPDATE outreach SET draft_body = ?, contact_url = ?, contact_form = 1,
          auto_state = 'form', updated_at = datetime('now')
        WHERE id = ? AND auto_state IS NULL AND founder_status = 'drafted'
          AND EXISTS (SELECT 1 FROM form_jobs WHERE prospect_id = ? AND outreach_id = ?)`)
      .bind(formText(p.draft_body), contact.url, oldDraft, p.id, oldDraft));
  }
  statements.push(db.prepare(`UPDATE prospects SET c_route = 'form', status = 'digested', updated_at = datetime('now')
    WHERE id = ? AND c_route IS NULL AND EXISTS (SELECT 1 FROM form_jobs WHERE prospect_id = ?)`).bind(p.id, p.id));
  await db.batch(statements);
}

export async function routeContacts(env, { limit = 15, now = new Date() } = {}) {
  const db = env.DB;
  const hold = restaurantHold("restaurants", etParts(now).ymd) ? 1 : 0;
  // Advance past rejected domains too, so a full batch of implausible URLs cannot block later rows.
  const cursor = await db.prepare("SELECT value FROM meta WHERE key = 'contact_route_cursor'").first();
  const { results = [] } = await db.prepare(`SELECT ${PICK_COLUMNS}, p.status,
      o.id AS outreach_id, o.contact_url AS draft_url, o.contact_form AS draft_form, o.draft_body
    FROM prospects p
    LEFT JOIN checks c ON c.id = (SELECT MAX(id) FROM checks WHERE prospect_id = p.id)
    LEFT JOIN outreach o ON o.id = ${LATEST}
    WHERE ${MAY_ROUTE} AND NOT (p.category = 'restaurants' AND ? = 1)
    ORDER BY p.id <= ?, p.id LIMIT ?`).bind(hold, Number(cursor?.value) || 0, limit).all();

  for (const p of results) {
    if (!plausible(p)) continue;
    try {
      const contact = formContact(p);
      if (contact) await enqueueForm(env, p, contact);
      else await sendToDeepSearch(db, p.id, "no_form");
    } catch (e) {
      console.error(`prospector: contact route failed for ${p.id}:`, e?.message);
    }
  }
  if (results.length) await metaSet(db, "contact_route_cursor", String(results.at(-1).id));
}
