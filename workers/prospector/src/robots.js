import { readCapped } from "../../shared/site-check.js";
import { PROSPECTOR_UA } from "./contacts.js";

// True when the "User-agent: *" group (or ours) contains exactly "Disallow: /".
export function robotsDisallowsAll(text) {
  let agents = [];
  let inAgents = false;
  for (const raw of text.split(/\r?\n/)) {
    const m = /^\s*([A-Za-z-]+)\s*:\s*(.*?)\s*$/.exec(raw.replace(/#.*$/, ""));
    if (!m) continue;
    const field = m[1].toLowerCase();
    if (field === "user-agent") {
      if (!inAgents) { agents = []; inAgents = true; }
      agents.push(m[2].toLowerCase());
    } else {
      inAgents = false;
      if (field === "disallow" && m[2] === "/" && agents.some((a) => a === "*" || a.includes("mobiusprospector"))) return true;
    }
  }
  return false;
}

export async function robotsBlocked(domainOrUrl, fetchImpl = fetch) {
  const origin = domainOrUrl instanceof URL ? domainOrUrl.origin : `https://${domainOrUrl}`;
  try {
    const res = await fetchImpl(`${origin}/robots.txt`, {
      headers: { "User-Agent": PROSPECTOR_UA, Accept: "text/plain" },
      signal: AbortSignal.timeout(3000),
    });
    if (res.status !== 200) {
      try { await res.body.cancel(); } catch {}
      return false;
    }
    return robotsDisallowsAll(await readCapped(res, 32 * 1024));
  } catch {
    return false; // no robots.txt we can read: nothing to respect
  }
}
