const BODY_LIMIT = 16 * 1024;
const NAMES = new Set([
  "pageview", "expand", "collapse", "click", "industry_pick", "chip",
  "form_start", "form_submit", "scroll", "leave", "hm_click", "reach",
]);
const UTM = ["utm_source", "utm_medium", "utm_campaign"];
const CLICK_KINDS = new Set(["internal", "anchor", "tel", "mailto", "outbound"]);
const HEAT_SELECTOR = /^[a-z0-9#._:>()\- ]{1,200}$/i;
const HEAT_FIELDS = { rx: [0, 1000], ry: [0, 1000], x: [0, 100000], y: [0, 100000], dh: [0, 200000] };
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
  const heat = event.name === "hm_click" || event.name === "reach";
  if (heat) {
    const fields = event.name === "hm_click" ? HEAT_FIELDS : { pct: [0, 100] };
    for (const [key, [min, max]] of Object.entries({ ...fields, vw: [200, 5000] })) {
      if (!Number.isFinite(event[key])) return null;
      extra[key] = Math.min(max, Math.max(min, Math.floor(event[key])));
    }
    extra.width = extra.vw < 640 ? "s" : extra.vw < 1024 ? "m" : "l";
  }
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
    case "hm_click":
      if (typeof event.sel !== "string" || !HEAT_SELECTOR.test(event.sel) || typeof event.rage !== "boolean") return null;
      extra.sel = event.sel;
      extra.rage = event.rage;
      if (typeof event.linkButton === "boolean") extra.linkButton = event.linkButton;
      break;
  }
  return [event.name, pathname(event.path), heat ? "" : clean(event.label, 80), heat ? "" : clean(event.section, 80),
    JSON.stringify(extra), ref];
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
    const rows = [];
    for (const event of body.events.slice(0, 30)) {
      if (!NAMES.has(event?.name)) continue;
      const fields = eventFields(event);
      if (fields) rows.push(insert.bind(host, body.sid, ...fields, country, device, bot, clientTime(event.t, now)));
    }
    if (rows.length) await env.DB.batch(rows);
  } catch {
    // Collection is best effort, including when the table has not been created yet.
  }
  return response;
}
