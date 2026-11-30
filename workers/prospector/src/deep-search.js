// Read-only GETs on the business's own site, under the MobiusProspector user agent.
// Check robots before each path (including redirect targets). Use only addresses published in plain text.
import { readCapped, readCappedBytes } from "../../shared/site-check.js";
import { emailBase, hostOf, hrefOf, labelOf, mxOk, PROSPECTOR_UA, rankedEmails, robotsAllows } from "./contacts.js";
import { footerText, TEXT_SIGNATURE } from "./digest.js";
import { etParts, restaurantHold, sqlTime } from "./outbox-rules.js";

const ROBOTS_BYTES = 32 * 1024;
const PAGE_BYTES = 150 * 1024;
const PDF_BYTES = 1024 * 1024;
const MAX_PAGES = 12;
const MAX_SITEMAPS = 10;
const HINT = /\b(privacy|terms|accessibility|about|team|staff|locations?|faqs?|questions|menus?|contact)\b|get in touch/i;
const PDF = /\.pdf$/i;
const OTHER_FILE = /\.(?:docx?|xlsx?|pptx?|jpg|jpeg|png|webp|svg|gif|zip|mp[34]|xml|gz)$/i;

function ownUrl(value, from, host) {
  if (!value || /^\s*#/.test(value)) return null;
  try {
    const url = new URL(value.replace(/&amp;/gi, "&"), from);
    if (!/^https?:$/.test(url.protocol) || url.username || url.password || url.port || hostOf(url.href) !== host) return null;
    url.hash = "";
    if (/^\/cdn-cgi\//i.test(url.pathname)) return null;
    return url;
  } catch { return null; }
}

function pathHint(url) {
  try { return decodeURIComponent(url.pathname).replaceAll("_", " "); }
  catch { return url.pathname; }
}

function decodeRobotsPath(path) {
  return path.replace(/(?:%[\da-f]{2})+/gi, (escaped) => {
    try { return decodeURIComponent(escaped); }
    catch { return escaped.replace(/%[0-7][\da-f]/gi, decodeURIComponent); }
  });
}

function robotsPath(url) {
  const normalized = new URL(url);
  normalized.pathname = decodeRobotsPath(url.pathname).replace(/[%?#]/g, encodeURIComponent).replace(/\\/g, "/").replace(/\/{2,}/g, "/");
  return normalized.pathname + url.search;
}

function sitemapLinks(xml) {
  return Array.from(xml.matchAll(/<loc\b[^>]*>\s*(?:<!\[CDATA\[([\s\S]*?)\]\]>|([^<]*))\s*<\/loc>/gi),
    (match) => (match[1] ?? match[2]).trim());
}

// Small text-only subset of PDF. Ignore filtered streams and read the strings shown by Tj/TJ inside
// text objects. Scans, fonts needing character maps, and compressed streams are left alone.
function pdfText(pdf) {
  if (!pdf.startsWith("%PDF-")) return "";
  const lines = [];
  for (const [, dictionary, stream] of pdf.matchAll(/<<([^]*?)>>\s*stream\r?\n([^]*?)\r?\nendstream\b/g)) {
    if (/\/Filter\b/.test(dictionary)) continue;
    for (const [, block] of stream.matchAll(/\bBT\b([\s\S]*?)\bET\b/g)) {
      for (const [, text] of block.matchAll(/(\((?:[^()\\]|\\.)*\)|\[(?:[^\]\\]|\\.)*\])\s*T[Jj]\b/g)) {
        const parts = Array.from(text.matchAll(/\(((?:[^()\\]|\\.)*)\)/g),
          (match) => match[1].replace(/\\([()\\])/g, "$1"));
        lines.push(parts.join(""));
      }
    }
  }
  return lines.join("\n");
}

export async function searchOwnSite(p, { fetchImpl = fetch } = {}) {
  const sources = [];
  const site = p.final_url || p.website;
  const host = hostOf(site);
  const start = ownUrl(site, undefined, host);
  if (!start) return { sources };
  const robots = new Map();
  const seen = new Set();
  let requests = 0;
  let sitemapsFetched = 0;
  let robotsUnavailable = false;
  const get = (url) => fetchImpl(url.href, {
    method: "GET", redirect: "manual", headers: { "User-Agent": PROSPECTOR_UA }, signal: AbortSignal.timeout(4000),
  });

  async function rulesFor(origin) {
    if (!robots.has(origin)) {
      const url = new URL("/robots.txt", origin);
      sources.push(url.href);
      let rules = null;
      try {
        const res = await get(url);
        if (res.ok) {
          const bytes = res.body ? await readCappedBytes(res, ROBOTS_BYTES + 1) : new Uint8Array();
          if (bytes.length <= ROBOTS_BYTES) rules = new TextDecoder().decode(bytes);
        } else {
          await res.body?.cancel();
          if (res.status === 404 || res.status === 410) rules = "";
        }
      } catch { /* An unavailable robots file leaves the paths unchecked. */ }
      robots.set(origin, rules);
    }
    return robots.get(origin);
  }

  async function read(url, kind) {
    for (let redirects = 0; url && redirects <= 2 && requests < MAX_PAGES && !robotsUnavailable; redirects++) {
      if (kind === "sitemap" && sitemapsFetched >= MAX_SITEMAPS) return null;
      if (seen.has(url.href)) return null;
      seen.add(url.href);
      const rules = await rulesFor(url.origin);
      if (rules === null) {
        robotsUnavailable = true;
        return null;
      }
      const allowed = (path) => robotsAllows(rules, path, undefined, decodeRobotsPath);
      if (!allowed(robotsPath(url)) || !allowed(url.pathname + url.search)) return null;
      sources.push(url.href);
      requests++;
      if (kind === "sitemap") sitemapsFetched++;
      try {
        const res = await get(url);
        if ([301, 302, 303, 307, 308].includes(res.status)) {
          const next = ownUrl(res.headers.get("location"), url, host);
          await res.body?.cancel();
          url = next;
          continue;
        }
        const type = (res.headers.get("content-type") || "").toLowerCase();
        const pdf = kind !== "sitemap" && (type.includes("application/pdf") || PDF.test(url.pathname));
        if (!res.ok || !res.body || (kind !== "sitemap" && !pdf && !type.includes("html"))) {
          await res.body?.cancel();
          return null;
        }
        const body = await readCapped(res, pdf ? PDF_BYTES : PAGE_BYTES);
        return { url, body, pdf };
      } catch { return null; }
    }
    return null;
  }

  const pages = new Map();
  const pdfs = new Map();
  function add(value, from, label = "") {
    const u = ownUrl(value, from, host);
    if (!u || seen.has(u.href)) return;
    if (PDF.test(u.pathname)) pdfs.set(u.href, u);
    else if (!OTHER_FILE.test(u.pathname) && HINT.test(label + " " + pathHint(u))) pages.set(u.href, u);
  }

  const rootSitemap = new URL("/sitemap.xml", start);
  const sitemaps = new Map([[rootSitemap.href, rootSitemap]]);
  for (const u of sitemaps.values()) {
    if (robotsUnavailable || sitemapsFetched >= MAX_SITEMAPS || requests >= MAX_PAGES) break;
    const sitemap = await read(u, "sitemap");
    if (!sitemap) continue;
    const index = /<sitemapindex\b/i.test(sitemap.body);
    for (const value of sitemapLinks(sitemap.body)) {
      if (index) {
        const child = ownUrl(value, sitemap.url, host);
        if (child && !seen.has(child.href)) sitemaps.set(child.href, child);
      } else add(value, sitemap.url);
    }
  }

  async function inspect(u, discoverPages = false) {
    const page = await read(u, "page");
    if (!page) return null;
    if (!page.pdf) {
      for (const [, attrs, label] of page.body.matchAll(/<a\b([^>]*)>([\s\S]{0,300}?)<\/a>/gi)) {
        const href = hrefOf(attrs);
        const linked = ownUrl(href, page.url, host);
        if (linked && (discoverPages || PDF.test(linked.pathname))) add(href, page.url, labelOf(label));
      }
    }
    const markup = page.pdf ? pdfText(page.body) : page.body;
    for (const { email } of rankedEmails(markup, site, { publishedOnly: !page.pdf })) {
      if (emailBase(email, site) >= 20 && await mxOk(email.split("@")[1], { fetchImpl })) {
        return { email, source: page.url.href };
      }
    }
    return null;
  }

  let found = await inspect(new URL("/", start), true);
  for (const group of [pages, pdfs]) {
    for (const u of group.values()) {
      if (found || robotsUnavailable || requests >= MAX_PAGES) break;
      found = await inspect(u);
    }
  }
  return robotsUnavailable ? { robotsUnavailable, sources } : { ...found, sources };
}

const ACTIVE_JOB = "((d.state = 'queued' AND (d.tries = 0 OR d.updated_at <= datetime(?, '-6 hours'))) " +
  "OR (d.state = 'searching' AND d.updated_at < datetime(?, '-30 minutes')))";
const ACTIVE_PROSPECT = "p.c_route = 'deep' AND p.status IN ('checked', 'digested') AND p.domain NOT IN (SELECT value FROM suppression)";

async function finishSearch(env, p, claim, { email, source, sources, robotsUnavailable }) {
  const db = env.DB;
  const active = "EXISTS (SELECT 1 FROM deep_search WHERE prospect_id = p.id AND state = 'searching' AND updated_at = ?)";
  const retry = robotsUnavailable && claim.tries < 2;
  const statements = [];
  if (email) {
    // fillQueue adopts the latest eligible digested draft. A form draft needs its email footer back.
    statements.push(db.prepare("UPDATE outreach SET contact_email = ?, draft_body = CASE WHEN auto_state = 'form' THEN draft_body || ? ELSE draft_body END, " +
      "auto_state = NULL, updated_at = datetime('now') WHERE id = (" +
      "SELECT MAX(id) FROM outreach WHERE prospect_id = ?) AND founder_status = 'drafted' AND contact_email IS NULL " +
      "AND (auto_state IS NULL OR auto_state = 'form') AND EXISTS (SELECT 1 FROM prospects p WHERE p.id = ? AND p.status = 'digested' AND " +
      ACTIVE_PROSPECT + " AND " + active + ")").bind(email, footerText(env).slice(TEXT_SIGNATURE.length), p.id, p.id, claim.updated_at));
    statements.push(db.prepare("UPDATE prospects AS p SET c_email = ?, c_auto = 1, c_email_source = 'site-deep', " +
      "c_route = 'email', c_checked_at = COALESCE(c_checked_at, datetime('now')), updated_at = datetime('now') " +
      "WHERE p.id = ? AND " + ACTIVE_PROSPECT + " AND " + active)
      .bind(email, p.id, claim.updated_at));
  } else if (!retry) {
    statements.push(db.prepare("UPDATE outreach SET auto_state = 'parked', updated_at = datetime('now') " +
      "WHERE id = (SELECT MAX(id) FROM outreach WHERE prospect_id = ?) " +
      "AND EXISTS (SELECT 1 FROM prospects p WHERE p.id = ? AND p.status = 'digested' AND " + ACTIVE_PROSPECT + " AND " + active + ")")
      .bind(p.id, p.id, claim.updated_at));
    statements.push(db.prepare("UPDATE prospects AS p SET c_route = 'none', c_auto = 0, updated_at = datetime('now') " +
      "WHERE p.id = ? AND " + ACTIVE_PROSPECT + " AND " + active).bind(p.id, claim.updated_at));
  }
  statements.push(db.prepare("UPDATE deep_search SET state = ?, sources_tried = ?, found_email = ?, found_source = ?, tries = tries + 1 " +
    "WHERE prospect_id = ? AND state = 'searching' AND updated_at = ?")
    .bind(retry ? "queued" : email ? "found" : "none", JSON.stringify(sources), email ?? null, source ?? null, p.id, claim.updated_at));
  await db.batch(statements);
}

export async function runDeepSearch(env, { now = new Date(), fetchImpl = fetch } = {}) {
  const db = env.DB;
  const hold = restaurantHold("restaurants", etParts(now).ymd) ? 1 : 0;
  const time = sqlTime(now);
  const { results = [] } = await db.prepare("SELECT p.id, p.website, c.final_url FROM deep_search d JOIN prospects p ON p.id = d.prospect_id " +
    "LEFT JOIN checks c ON c.id = (SELECT MAX(id) FROM checks WHERE prospect_id = p.id) WHERE " +
    ACTIVE_JOB + " AND " + ACTIVE_PROSPECT + " AND NOT (p.category = 'restaurants' AND ? = 1) " +
    "ORDER BY d.updated_at, d.prospect_id LIMIT 3").bind(time, time, hold).all();
  for (const p of results) {
    try {
      const claim = await db.prepare("UPDATE deep_search AS d SET state = 'searching', updated_at = ? " +
        "WHERE prospect_id = ? AND " + ACTIVE_JOB + " RETURNING tries, updated_at").bind(time, p.id, time, time).first();
      if (claim) await finishSearch(env, p, claim, await searchOwnSite(p, { fetchImpl }));
    } catch (e) {
      console.error("prospector: deeper contact search failed for " + p.id + ":", e?.message);
    }
  }
}
