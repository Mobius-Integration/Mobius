// Contact route lookup: the contact page link and an email address the business publishes on its own
// website, so the founder (or the auto-sender) can write to them without hunting. Read-only GETs, like a
// visitor clicking around: the home page, then up to four likely pages on the same site (contact, team or
// attorneys, about, locations), skipping anything the site's robots.txt disallows. It reads mailto: links,
// addresses written out as text, and the email in a page's structured data (JSON-LD and microdata).
//
// It never guesses an address, and never decodes an address a site hides from bots (Cloudflare's email
// protection, HTML-entity tricks): that is the owner saying "not for scrapers", so those sites get the
// contact page link, and `hidden` is set so the board can say why there's no email.

import { attributes, hidden, voidTags } from "../../shared/form-check.js";
import { readCappedBytes } from "../../shared/site-check.js";

const MAX_BYTES = 150 * 1024;
// The prospector's honest identity, for the checks and the contact lookup alike.
export const PROSPECTOR_UA = "Mozilla/5.0 (compatible; MobiusProspector/1.0; +https://mobiusintegration.com)";

const FREE_MAIL = new Set([
  "gmail.com", "googlemail.com", "yahoo.com", "ymail.com", "rocketmail.com", "outlook.com", "hotmail.com", "live.com", "msn.com",
  "aol.com", "icloud.com", "me.com", "mac.com", "comcast.net", "att.net", "sbcglobal.net", "verizon.net", "bellsouth.net",
  "tampabay.rr.com", "rr.com", "spectrum.net", "frontier.com", "frontiernet.net", "earthlink.net", "protonmail.com", "proton.me",
]);
// Mailboxes a business answers. Preferred over a person's address when a site lists both.
const ROLE = /^(info|contact|hello|hi|office|admin|team|sales|bookings?|reservations?|orders?|events?|catering|manager|owner|appointments?|frontdesk|reception|service|inquir(y|ies)|enquir(y|ies)|mail)$/;
const NEVER_LOCAL = /^(no-?reply|do-?not-?reply|mailer-daemon|postmaster|abuse|privacy|dmca|unsubscribe|bounces?|webmaster|hostmaster|security|legal|careers|jobs|hr|resumes?)$/;
const PLACEHOLDER_LOCAL = /^(you|your(name|email)?|name|firstname|first\.?last|email|user(name)?|example|test|someone|john\.?doe|jane\.?doe|me)$/;
const JUNK_DOMAIN = /(^|\.)(example\.(com|org|net)|domain\.(com|tld)|email\.com|test\.com|sentry\.io|wixpress\.com|wix\.com|squarespace\.com|godaddy\.com|wordpress\.(com|org)|mysite\.com|yoursite\.com|yourdomain\.com|company\.com|sitename\.com|website\.com|address\.com)$/;
const ASSET = /\.(png|jpe?g|gif|svg|webp|avif|css|js|ico|bmp|tiff?|mp4|webm|woff2?)$/i;
// "Website by jane@studio.com": the web designer's address, not the business's.
const DESIGNER = /\b(design(ed)?|develop(ed|ment)|website|site|web|powered|hosted|built|created|made|marketing|managed)\s+(by|with)\b[^@]{0,80}$/i;
const EMAIL_RE = /^[a-z0-9][a-z0-9._%+-]{0,63}@[a-z0-9-]+(\.[a-z0-9-]+)*\.[a-z]{2,24}$/;

// Misspelled free-mail domains and TLDs ("gmial.com", "yahoo.con"): an address like this always bounces.
const TYPO_DOMAIN = /^(g(mial|mai|mal|amil|nail|mil|maill)|yaho|yahooo|yhoo|yaoo|hotmial|hotmai|hotmil|hotmal|outlok|outloo|iclod|icoud|aoll|aool)\.[a-z]+$|\.(con|cmo|cpm|ocm|vom|xom|comm|co\.com|nte|ner|og|ogr)$/;
// Words in a business name that say nothing about who it is, ignored when matching a free-mail address to it.
const NAME_FILLER = new Set(["the", "and", "inc", "llc", "co", "corp", "company", "of", "at", "by", "in", "on", "for",
  "salon", "spa", "nails", "nail", "hair", "beauty", "studio", "studios", "dance", "yoga", "fitness", "gym", "academy",
  "school", "center", "centre", "family", "services", "service", "group", "shop", "bar", "lounge", "boutique", "tampa", "fl"]);

export const isFreeMail = (domain) => FREE_MAIL.has(String(domain || "").toLowerCase());
export const isTypoDomain = (domain) => TYPO_DOMAIN.test(String(domain || "").toLowerCase());

// Does a free-mail mailbox name plausibly belong to this business? True when the name holds a distinctive
// word of the business name (4+ letters), the first six letters of the site's domain label, or the
// business's initials plus more. A person's own name ("maria.lopez") can't be told from a stranger's, so
// that counts as no match: the email goes to the founder to judge, not out automatically.
export function freeMailMatchesBusiness(local, { name = "", domain = "" } = {}) {
  const l = String(local || "").toLowerCase().replace(/[^a-z0-9]/g, "");
  if (l.length < 3) return false;
  const label = rootOf(String(domain || "").toLowerCase().replace(/^www\./, "")).split(".")[0].replace(/[^a-z0-9]/g, "");
  if (label.length >= 5 && (l.includes(label.slice(0, 6)) || label.includes(l))) return true;
  const words = String(name || "").toLowerCase().replace(/'s\b/g, "").split(/[^a-z0-9]+/).filter(Boolean);
  if (words.some((w) => w.length >= 4 && !NAME_FILLER.has(w) && l.includes(w))) return true;
  const initials = words.filter((w) => !["the", "and", "of", "inc", "llc"].includes(w)).map((w) => w[0]).join("");
  return initials.length >= 3 && l.startsWith(initials);
}

// Pre-send check on an address the auto-sender is about to write to for the first time.
// -> { ok: true } | { reject: reason } | { review: reason }
export function emailSendVerdict(email, { name = "", domain = "" } = {}) {
  const e = String(email || "").trim().toLowerCase();
  const [local, dom] = e.split("@");
  if (!local || !dom) return { reject: "There's no valid email address on file." };
  if (isTypoDomain(dom)) return { reject: `${dom} looks like a misspelled email domain.` };
  if (!isFreeMail(dom)) return { ok: true };
  if (ROLE.test(local) || PLACEHOLDER_LOCAL.test(local)) return { reject: `${local}@${dom} is a placeholder, not a real mailbox.` };
  if (!freeMailMatchesBusiness(local, { name, domain })) return { review: `The ${dom} address doesn't match the business name, so it may be old or someone else's. Check it before sending.` };
  return { ok: true };
}

export const hostOf = (u) => {
  try { return new URL(u).hostname.toLowerCase().replace(/^www\./, ""); } catch { return ""; }
};
// The last two labels. Good enough for the .com/.net/.org/.us sites in this list (not for .co.uk).
export const rootOf = (h) => h.split(".").slice(-2).join(".");

// How closely an address belongs to a site: 30 on the site's own domain, 20 on a common free-mail
// provider (many small businesses use one), 10 on a domain that is clearly a variant of the site's, else -1.
// The auto-sender only uses 20 and up.
export function emailBase(email, siteUrl) {
  const site = hostOf(siteUrl);
  const e = String(email || "").trim().toLowerCase();
  if (!site || !EMAIL_RE.test(e)) return -1;
  const dom = e.split("@")[1];
  const siteRoot = rootOf(site);
  if (dom === siteRoot || dom.endsWith("." + siteRoot)) return 30;
  if (FREE_MAIL.has(dom)) return 20;
  const siteLabel = siteRoot.split(".")[0];
  const label = rootOf(dom).split(".")[0];
  return label.length >= 4 && siteLabel.length >= 4 && (siteLabel.includes(label) || label.includes(siteLabel)) ? 10 : -1;
}

// True when the page hides an address from bots (Cloudflare's email protection).
export const hasObfuscatedEmail = (html) => /data-cfemail|\/cdn-cgi\/l\/email-protection/i.test(html);

// Every address on the page: mailto: links, addresses written out as text, and the email in JSON-LD or
// microdata. Scripts, styles and tags are blanked with spaces of the same length, so a match's position
// still lines up with the HTML.
export function emailCandidates(html) {
  const text = html
    .replace(/<(script|style|noscript|svg|template)\b[\s\S]*?<\/\1>/gi, (s) => " ".repeat(s.length))
    .replace(/<[^>]*>/g, (s) => " ".repeat(s.length));
  const list = [];
  for (const m of html.matchAll(/href\s*=\s*["']?\s*mailto:([^"'?#\s>]+)/gi)) {
    let v = m[1];
    try { v = decodeURIComponent(v); } catch { /* keep as written */ }
    list.push({ value: v, at: m.index, mailto: true });
  }
  for (const m of text.matchAll(/[A-Za-z0-9][A-Za-z0-9._%+-]{0,63}@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,24}/g)) {
    list.push({ value: m[0], at: m.index, mailto: false });
  }
  for (const m of html.matchAll(/<script\b[^>]*type\s*=\s*["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi)) {
    addJsonLdEmails(list, m[1], m.index);
  }
  for (const m of html.matchAll(/itemprop\s*=\s*["']email["'][^>]*?(?:content\s*=\s*["']([^"']+)["']|>\s*([^<\s][^<]*?)\s*<)/gi)) {
    const v = String(m[1] || m[2] || "").trim().replace(/^mailto:/i, "");
    if (v) list.push({ value: v, at: m.index, mailto: true });
  }
  return { list, text };
}

function addJsonLdEmails(list, json, at) {
  let data;
  try { data = JSON.parse(json); } catch { return; }
  const stack = [data];
  for (let guard = 0; stack.length && guard < 500; guard++) {
    const v = stack.pop();
    if (Array.isArray(v)) stack.push(...v);
    else if (v && typeof v === "object") {
      for (const [k, val] of Object.entries(v)) {
        if (k === "email" && typeof val === "string") list.push({ value: val.replace(/^mailto:/i, ""), at, mailto: true });
        else if (val && typeof val === "object") stack.push(val);
      }
    }
  }
}

const RAW_CONTACT_TAGS = new Set(["script", "style", "title", "textarea", "xmp", "iframe", "noembed", "noframes"]);
const HIDDEN_CONTACT_TAGS = new Set(["template", "noscript", "svg", "canvas", "select"]);

// Walk the fetched markup without executing scripts or reading external stylesheets.
// Preserve text offsets for the designer-credit filter.
function publishedEmailCandidates(html) {
  const list = [], stack = [], text = [];
  const tokens = /<!--[\s\S]*?(?:--!?>|$)|<[!?][^>]*(?:>|$)|<\/?([a-z][\w:-]*)(?=[\s/>])((?:[^"'<>]|"[^"]*"|'[^']*')*)>|<\/?[a-z][\s\S]*$|[^<]+|</gi;
  let match;
  while ((match = tokens.exec(html))) {
    const [token, tagName, attrText] = match;
    const tag = tagName?.toLowerCase();
    const at = match.index;
    const parent = stack.at(-1);
    if (!tag) {
      text.push(!parent?.hidden && !parent?.head && !token.startsWith("<") ? token : " ".repeat(token.length));
      continue;
    }

    if (token.startsWith("</")) {
      const end = stack.findLastIndex((entry) => entry.tag === tag);
      if (end >= 0) stack.length = end;
    } else {
      const attrs = attributes(attrText);
      const invisible = parent?.hidden || hidden(attrs) || attrs.type?.trim().toLowerCase() === "hidden" ||
        HIDDEN_CONTACT_TAGS.has(tag) ||
        Object.hasOwn(attrs, "data-cfemail") || /\/cdn-cgi\/l\/email-protection/i.test(attrs.href || "");
      if (tag === "plaintext") break;
      if (RAW_CONTACT_TAGS.has(tag)) {
        const closing = new RegExp("</" + tag + "\\s*>", "gi");
        closing.lastIndex = tokens.lastIndex;
        const end = closing.exec(html);
        if (!end) break;
        if (!invisible && tag === "script" && attrs.type?.trim().toLowerCase() === "application/ld+json") {
          addJsonLdEmails(list, html.slice(tokens.lastIndex, end.index), at);
        }
        tokens.lastIndex = closing.lastIndex;
      } else {
        const raw = attrText.includes("&") ? attributes(attrText, (value) => value) : attrs;
        const microdata = raw.itemprop?.split(/\s+/).includes("email");
        if (!invisible && microdata && tag === "meta" && raw.content) {
          list.push({ value: raw.content, at, mailto: true });
        }
        if (!invisible && ((!parent?.head && (tag === "a" || tag === "area")) || (tag === "link" && microdata))) {
          const mailto = /^\s*mailto:([^"'?#\s>]+)/i.exec(raw.href || "");
          if (mailto) {
            let value = mailto[1];
            try { value = decodeURIComponent(value); } catch { /* keep as written */ }
            list.push({ value, at, mailto: true });
          }
        }
        if (!voidTags.has(tag) && !(tag === "svg" && token.endsWith("/>"))) {
          stack.push({ tag, hidden: invisible, head: parent?.head || tag === "head" });
        }
      }
    }
    text.push(" ".repeat(tokens.lastIndex - at));
  }

  const visible = text.join("");
  for (const m of visible.matchAll(/[A-Za-z0-9][A-Za-z0-9._%+-]{0,63}@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,24}/g)) {
    list.push({ value: m[0], at: m.index, mailto: false });
  }
  return { list, text: visible };
}

// Ranked addresses for the business at siteUrl, retaining page order for ties.
export function rankedEmails(html, siteUrl, { publishedOnly = false } = {}) {
  const { list, text } = (publishedOnly ? publishedEmailCandidates : emailCandidates)(html);
  const ranks = new Map();
  for (const c of list) {
    const e = String(c.value).trim().toLowerCase().replace(/^mailto:/, "").replace(/[.,;:]+$/, "");
    if (e.length > 254 || !EMAIL_RE.test(e) || ASSET.test(e)) continue;
    const [local, dom] = e.split("@");
    if (NEVER_LOCAL.test(local) || PLACEHOLDER_LOCAL.test(local) || JUNK_DOMAIN.test(dom) || isTypoDomain(dom)) continue;
    if (FREE_MAIL.has(dom) && ROLE.test(local)) continue; // info@gmail.com: a theme's placeholder
    if (DESIGNER.test(text.slice(Math.max(0, c.at - 160), c.at).replace(/\s+/g, " "))) continue;
    let rank = emailBase(e, siteUrl);
    if (rank < 0) continue;
    if (ROLE.test(local)) rank += 3;
    if (c.mailto) rank += 1;
    if (!(ranks.get(e) >= rank)) ranks.set(e, rank);
  }
  return Array.from(ranks, ([email, rank]) => ({ email, rank })).sort((a, b) => b.rank - a.rank);
}

export function bestEmailRanked(html, siteUrl) {
  return rankedEmails(html, siteUrl)[0] ?? null;
}

export function bestEmail(html, siteUrl) {
  const b = bestEmailRanked(html, siteUrl);
  return b ? b.email : null;
}

export const hrefOf = (attrs) => ((/\shref\s*=\s*["']([^"']+)["']/i.exec(" " + attrs) || /\shref\s*=\s*([^\s>"']+)/i.exec(" " + attrs)) || [])[1];
export const labelOf = (inner) => inner.replace(/<[^>]+>/g, " ").replace(/&nbsp;/gi, " ").replace(/\s+/g, " ").trim();
const NOT_A_PAGE = /\.(pdf|docx?|xlsx?|png|jpe?g|gif|svg|webp|zip|mp4)(\?|$)/i;

// The site's own contact page, or null: a link whose text says "contact" (or "get in touch") or whose
// path has /contact, on the same host. A link with both wins.
export function contactPageLink(html, pageUrl) {
  const site = hostOf(pageUrl);
  if (!site) return null;
  let fallback = null;
  for (const m of html.matchAll(/<a\b([^>]*)>([\s\S]{0,300}?)<\/a>/gi)) {
    const href = hrefOf(m[1]);
    if (!href || /^\s*(#|mailto:|tel:|sms:|javascript:)/i.test(href)) continue;
    const byText = /\b(contact(\s+us)?|get in touch|reach us)\b/i.test(labelOf(m[2]));
    const byPath = /\/contact/i.test(href);
    if (!byText && !byPath) continue;
    let u;
    try { u = new URL(href.trim(), pageUrl); } catch { continue; }
    if (!/^https?:$/.test(u.protocol) || hostOf(u.toString()) !== site || NOT_A_PAGE.test(u.pathname)) continue;
    u.hash = "";
    if (byText && byPath) return u.toString();
    if (!fallback) fallback = u.toString();
  }
  return fallback;
}

// Other pages on the same site where a business lists an email: a team or attorneys page, the about page,
// a locations page. Best first, at most `limit`.
const PAGE_HINTS = [
  [/contact|get in touch/i, 0],
  [/attorneys?|lawyers?|our[- ]team|\bteam\b|\bstaff\b|\bpeople\b|meet |doctors?|providers?|professionals?/i, 1],
  [/\babout\b/i, 2],
  [/locations?|\boffices?\b|visit us|find us|\bhours\b/i, 3],
];
export function candidateLinks(html, pageUrl, limit = 3) {
  const site = hostOf(pageUrl);
  if (!site) return [];
  const found = new Map();
  for (const m of html.matchAll(/<a\b([^>]*)>([\s\S]{0,300}?)<\/a>/gi)) {
    const href = hrefOf(m[1]);
    if (!href || /^\s*(#|mailto:|tel:|sms:|javascript:)/i.test(href)) continue;
    let u;
    try { u = new URL(href.trim(), pageUrl); } catch { continue; }
    if (!/^https?:$/.test(u.protocol) || hostOf(u.toString()) !== site || NOT_A_PAGE.test(u.pathname) || u.pathname === "/") continue;
    u.hash = "";
    const hay = `${labelOf(m[2])} ${u.pathname}`;
    const hint = PAGE_HINTS.find(([re]) => re.test(hay));
    if (!hint) continue;
    const key = u.toString();
    if (!(found.get(key) <= hint[1])) found.set(key, hint[1]);
  }
  return [...found.entries()].sort((a, b) => a[1] - b[1]).slice(0, limit).map((e) => e[0]);
}

export const hasContactForm = (html) => /<form\b[\s\S]*?(type\s*=\s*["']?email|<textarea\b)/i.test(html);

// robots.txt: may our crawler fetch this path? The group for our own name wins over "*"; the longest
// matching rule wins; Allow beats Disallow on a tie. No file or no rules: allowed.
export function robotsAllows(robotsText, path, normalize = (value) => value) {
  const groups = [];
  let cur = null;
  for (const raw of String(robotsText || "").split(/\r?\n/)) {
    const line = raw.replace(/#.*$/, "").trim();
    const m = /^([A-Za-z-]+)\s*:\s*(.*)$/.exec(line);
    if (!m) continue;
    const f = m[1].toLowerCase();
    const v = m[2].trim();
    if (f === "user-agent") {
      if (!cur || cur.rules.length) { cur = { agents: [], rules: [] }; groups.push(cur); }
      cur.agents.push(v.toLowerCase());
    } else if (cur && (f === "allow" || f === "disallow")) cur.rules.push([f, v]);
  }
  const own = groups.filter((g) => g.agents.includes("mobiusprospector"));
  const use = own.length ? own : groups.filter((g) => g.agents.includes("*"));
  const normalized = normalize(path);
  let best = null;
  for (const g of use) {
    for (const [f, v] of g.rules) {
      if (!v) continue;
      const end = v.endsWith("$");
      const parts = (end ? v.slice(0, -1) : v).split("*").map(normalize);
      const re = new RegExp("^" + parts.map((part) => part.replace(/[.*+?^$(){}|[\]\\]/g, "\\$&")).join(".*") + (end ? "$" : ""));
      const len = parts.join("*").length + Number(end);
      if (re.test(normalized) && (!best || len > best.len || (len === best.len && f === "allow"))) best = { len, allow: f === "allow" };
    }
  }
  return best ? best.allow : true;
}

async function getText(url, userAgent, timeoutMs, maxBytes) {
  try {
    const res = await fetch(url, { redirect: "follow", headers: { "User-Agent": userAgent, Accept: "text/plain" }, signal: AbortSignal.timeout(timeoutMs) });
    if (!res.ok) { try { await res.body.cancel(); } catch { /* no body */ } return ""; }
    return new TextDecoder().decode(await readCappedBytes(res, maxBytes));
  } catch {
    return "";
  }
}

async function getPage(url, userAgent, timeoutMs) {
  try {
    const res = await fetch(url, {
      redirect: "follow",
      headers: { "User-Agent": userAgent, Accept: "text/html" },
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok || !(res.headers.get("content-type") || "").includes("html")) {
      try { await res.body.cancel(); } catch { /* no body */ }
      return null;
    }
    const html = new TextDecoder().decode(await readCappedBytes(res, MAX_BYTES));
    return { url: res.url || url, html };
  } catch {
    return null;
  }
}

// Can this address's domain receive mail? A DNS lookup (MX, else an address record) over Cloudflare's
// resolver. A bounce hurts the sender's reputation, so the auto-sender skips domains that can't. If the
// lookup itself fails we can't tell, so the address passes.
const mxCache = new Map();
export async function mxOk(domain, { fetchImpl = fetch } = {}) {
  const d = String(domain || "").toLowerCase();
  if (!d) return false;
  if (mxCache.has(d)) return mxCache.get(d);
  let ok = true;
  const ask = async (type) => {
    const res = await fetchImpl(`https://cloudflare-dns.com/dns-query?name=${encodeURIComponent(d)}&type=${type}`, { headers: { accept: "application/dns-json" }, signal: AbortSignal.timeout(4000) });
    if (!res.ok) throw new Error(`DNS ${res.status}`);
    return res.json();
  };
  try {
    const mx = await ask("MX");
    if (mx.Status === 3) ok = false; // the domain doesn't exist
    else {
      const records = (mx.Answer || []).filter((a) => a.type === 15);
      if (records.length) ok = records.some((a) => String(a.data).trim().split(/\s+/)[1] !== "."); // "0 ." is a null MX: no mail
      else {
        const a = await ask("A");
        ok = (a.Answer || []).some((r) => r.type === 1);
      }
    }
  } catch {
    ok = true;
  }
  mxCache.set(d, ok);
  return ok;
}

// { email, rank, url, form, hidden, pages, error }. `url` is the contact page link (null if none); `form`
// is true when that page has a contact form; `hidden` is true when a page hides an address from bots.
// Never throws.
export async function findContact(p, { userAgent, timeoutMs = 8000, maxPages = 4 } = {}) {
  const start = p.final_url || p.website;
  const home = await getPage(start, userAgent, timeoutMs);
  if (!home) return { email: null, rank: -1, url: null, form: false, hidden: false, pages: 0, error: "The page didn't load for the contact lookup." };
  const origin = new URL(home.url).origin;
  let best = bestEmailRanked(home.html, home.url);
  let hidden = hasObfuscatedEmail(home.html);
  let url = contactPageLink(home.html, home.url);
  let form = false;

  const queue = [];
  if (url && url !== home.url) queue.push(url);
  for (const u of candidateLinks(home.html, home.url)) if (u !== home.url && !queue.includes(u)) queue.push(u);
  // No contact link on the home page: try the usual paths, since many sites have one anyway.
  if (!url) for (const path of ["/contact", "/contact-us"]) { const u = origin + path; if (!queue.includes(u)) queue.push(u); }

  let robots = null;
  let pages = 0;
  let sawContact = !url || url === home.url;
  if (url === home.url || !url) form = hasContactForm(home.html);
  for (const u of queue) {
    if (pages >= maxPages) break;
    // Done once we hold an address on the business's own domain and have looked at the contact page.
    if (best && best.rank >= 30 && sawContact) break;
    if (robots === null) robots = await getText(`${origin}/robots.txt`, userAgent, 3000, 32 * 1024);
    let path;
    try { path = new URL(u).pathname; } catch { continue; }
    if (!robotsAllows(robots, path)) continue;
    const page = await getPage(u, userAgent, timeoutMs);
    if (!page) continue;
    pages++;
    const b = bestEmailRanked(page.html, page.url);
    if (b && (!best || b.rank > best.rank)) best = b;
    hidden = hidden || hasObfuscatedEmail(page.html);
    if (u === url || (!url && /contact/i.test(path))) {
      sawContact = true;
      form = form || hasContactForm(page.html);
      url = url || page.url;
    }
  }
  return { email: best ? best.email : null, rank: best ? best.rank : -1, url, form, hidden, pages, error: null };
}
