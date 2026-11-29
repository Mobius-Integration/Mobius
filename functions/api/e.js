const BODY_LIMIT = 16 * 1024;
const NAMES = new Set([
  "pageview", "expand", "collapse", "click", "industry_pick", "chip",
  "form_start", "form_submit", "scroll", "leave",
]);
const UTM = ["utm_source", "utm_medium", "utm_campaign"];
const CLICK_KINDS = new Set(["internal", "anchor", "tel", "mailto", "outbound"]);
const INSERT = `INSERT INTO site_events
  (host, sid, name, path, label, section, extra, ref_host, country, device, likely_bot, client_at)
  VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`;

const clean = (value, max) => typeof value === "string" ? value.replace(/\s+/g, " ").trim().slice(0, max) : "";
const pathname = (value) => typeof value === "string" && /^\/(?!\/)/.test(value) ? clean(value.split(/[?#]/)[0], 200) : "";

function clientTime(t, now) {
  const time = Number.isFinite(t) && t >= now - 86400000 && t <= now + 300000 ? t : now;
  return new Date(time).toISOString().replace("T", " ").slice(0, 19);
}

function domain(value) {
  // Accept DNS names only. Numeric and IPv6 addresses have no place in analytics.
  return typeof value === "string" && /^(?:[a-z0-9-]+\.)*[a-z][a-z0-9-]*\.?$/i.test(value)
    ? value.toLowerCase().slice(0, 100) : "";
}

function allowedSource(request) {
  const sources = ["Origin", "Referer"].map((name) => request.headers.get(name)).filter(Boolean);
  return sources.length > 0 && sources.every((source) => {
    const { protocol, hostname } = new URL(source);
    return /^https?:$/.test(protocol) && (hostname === "mobiusintegration.com" || hostname === "localhost" ||
      /^(?:[a-z0-9-]+\.)+mobius-dq3\.pages\.dev$/.test(hostname));
  });
}

async function readBody(request) {
  if (!request.body || Number(request.headers.get("content-length")) > BODY_LIMIT) return null;
  const bytes = new Uint8Array(BODY_LIMIT);
  const reader = request.body.getReader();
  let length = 0;
  while (true) {
    const { value, done } = await reader.read();
    if (done) return JSON.parse(new TextDecoder().decode(bytes.subarray(0, length)));
    if (length + value.byteLength > BODY_LIMIT) {
      reader.cancel().catch(() => {});
      return null;
    }
    bytes.set(value, length);
    length += value.byteLength;
  }
}

function eventFields(event) {
  const extra = {};
  let ref = "";
  switch (event.name) {
    case "pageview":
      ref = domain(event.ref_host);
      for (const key of UTM) if (typeof event[key] === "string") extra[key] = clean(event[key], 60);
      if (["s", "m", "l"].includes(event.width)) extra.width = event.width;
      break;
    case "click":
      if (CLICK_KINDS.has(event.kind)) extra.kind = event.kind;
      if (event.kind === "internal") extra.href = pathname(event.href);
      if (event.kind === "anchor" && typeof event.href === "string" && event.href.startsWith("#")) {
        extra.href = clean(event.href.split("?")[0], 200);
      }
      if (event.kind === "outbound") extra.href = domain(event.href);
      break;
    case "chip":
      if (typeof event.on === "boolean") extra.on = event.on;
      break;
    case "scroll":
      if ([25, 50, 75, 100].includes(event.depth)) extra.depth = event.depth;
      break;
    case "leave":
      if (Number.isFinite(event.secs)) extra.secs = Math.min(1800, Math.max(0, Math.floor(event.secs)));
      break;
  }
  return [event.name, pathname(event.path), clean(event.label, 80), clean(event.section, 80), JSON.stringify(extra), ref];
}

export async function onRequest({ request, env }) {
  const response = new Response(null, { status: 204 });
  try {
    if (request.method !== "POST" || !env.DB || !allowedSource(request)) return response;
    const now = Date.now();
    const body = await readBody(request);
    if (typeof body?.sid !== "string" || !/^[a-z0-9]{8,32}$/i.test(body.sid) || !Array.isArray(body.events)) return response;

    const host = domain(new URL(request.url).hostname);
    const country = /^[A-Z]{2}$/.test(request.cf?.country || "") ? request.cf.country : "";
    const ua = request.headers.get("User-Agent") || "";
    const device = /ipad|tablet|kindle|silk|android(?!.*mobile)/i.test(ua) ? "tablet"
      : /mobile|iphone|ipod|android/i.test(ua) ? "mobile" : "desktop";
    const bot = Number(/bot|crawl|spider|headless|preview|lighthouse|slurp|facebookexternalhit|curl|wget/i.test(ua));
    const insert = env.DB.prepare(INSERT);
    const rows = body.events.slice(0, 30).filter((event) => NAMES.has(event?.name))
      .map((event) => insert.bind(host, body.sid, ...eventFields(event), country, device, bot, clientTime(event.t, now)));
    if (rows.length) await env.DB.batch(rows);
  } catch {
    // Collection is best effort, including when the table has not been created yet.
  }
  return response;
}
