#!/usr/bin/env node
// Read every Mobius mailbox (read-only) through the `recent` action of scripts/agent/Code.gs.
//
// Each mailbox runs its own copy of Code.gs as a web app. This PC holds a local config, never in git:
//   _planning/tools/inboxes.local.json   (the whole _planning folder is gitignored)
//   { "mailboxes": [ { "name": "mario", "email": "mario@mobiusintegration.com",
//                      "url": "https://script.google.com/macros/s/.../exec", "secret": "..." } ] }
// A mailbox with no url or secret yet is skipped, so the list can include inboxes that don't exist yet.
// Adding a mailbox is a config change only: deploy the same Code.gs in that account, add an entry.
//
// Usage (from workers/prospector):
//   node scripts/inbox-read.mjs                      last 24 hours, every configured mailbox
//   node scripts/inbox-read.mjs --since 3d           3 days (also 12h, or a date like 2026-12-01)
//   node scripts/inbox-read.mjs --query "from:x@y.com" --max 50 --mailbox mario
//   node scripts/inbox-read.mjs --full               print each message's body too
//   node scripts/inbox-read.mjs --json               everything as JSON
//   node scripts/inbox-read.mjs --config path/to/inboxes.local.json
// It only reads: the script it calls never sends, labels, archives, marks read or deletes.

import { readFileSync, existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";

const HERE = dirname(fileURLToPath(import.meta.url));
export const DEFAULT_CONFIG = resolve(HERE, "../../../_planning/tools/inboxes.local.json");
const URL_RE = /^https:\/\/script\.google\.com\/(?:a\/[^/]+\/)?macros\/s\/[\w-]+\/exec$/;

export function parseSince(value, now = Date.now()) {
  if (!value) return new Date(now - 24 * 3600e3);
  const rel = /^(\d+)\s*([hdw])$/i.exec(String(value).trim());
  if (rel) return new Date(now - Number(rel[1]) * { h: 3600e3, d: 86400e3, w: 604800e3 }[rel[2].toLowerCase()]);
  const d = new Date(value);
  if (isNaN(d.getTime())) throw new Error(`bad --since: ${value} (use 12h, 3d, 1w or a date)`);
  return d;
}

export function parseArgs(argv) {
  const opts = { since: null, query: "", max: 25, mailbox: null, json: false, full: false, config: process.env.INBOX_CONFIG || DEFAULT_CONFIG };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const next = () => { if (i + 1 >= argv.length) throw new Error(`${a} needs a value`); return argv[++i]; };
    if (a === "--since") opts.since = next();
    else if (a === "--query") opts.query = next();
    else if (a === "--max") opts.max = Math.max(1, Math.min(100, Number(next()) || 25));
    else if (a === "--mailbox") opts.mailbox = next();
    else if (a === "--config") opts.config = next();
    else if (a === "--json") opts.json = true;
    else if (a === "--full") opts.full = true;
    else throw new Error(`unknown option ${a}`);
  }
  return opts;
}

// Mailboxes ready to call, and the ones skipped (with why).
export function loadConfig(text) {
  const cfg = JSON.parse(text);
  const list = Array.isArray(cfg) ? cfg : cfg.mailboxes;
  if (!Array.isArray(list)) throw new Error("config needs a \"mailboxes\" list");
  const ready = [], skipped = [];
  for (const m of list) {
    const name = String(m?.name || m?.email || "?");
    if (!m?.url || !m?.secret) skipped.push({ name, email: m?.email || "", why: "not set up yet (no url or secret)" });
    else if (!URL_RE.test(m.url)) skipped.push({ name, email: m.email || "", why: "url is not a script.google.com /exec address" });
    else if (String(m.secret).length < 32) skipped.push({ name, email: m.email || "", why: "secret is shorter than 32 characters" });
    else ready.push({ name, email: m.email || "", url: m.url, secret: String(m.secret) });
  }
  return { ready, skipped };
}

export async function readMailbox(box, { since, query = "", max = 25 }, fetchImpl = fetch) {
  const res = await fetchImpl(box.url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ action: "recent", token: box.secret, since: since.toISOString(), query, max }),
    redirect: "follow", // Apps Script answers a POST with a redirect to the stored response
    signal: AbortSignal.timeout(120e3),
  });
  const text = await res.text();
  let data;
  try { data = JSON.parse(text); } catch {
    throw new Error(`HTTP ${res.status}, not JSON (is the web app deployed with access "Anyone"?)`);
  }
  if (!data.ok) {
    const hint = data.error === "unknown action" || data.error === "unauthorized"
      ? " (check the secret, the READ_TOKEN_SHA256 script property, and that the newest Code.gs is deployed as a new version)" : "";
    throw new Error(String(data.error || "failed") + hint);
  }
  return data;
}

// Call every mailbox at once; one failing doesn't stop the others.
export async function readAll(boxes, opts, fetchImpl = fetch) {
  const settled = await Promise.allSettled(boxes.map((b) => readMailbox(b, opts, fetchImpl)));
  const mailboxes = [], threads = [];
  settled.forEach((r, i) => {
    const b = boxes[i];
    if (r.status === "rejected") {
      mailboxes.push({ name: b.name, email: b.email, ok: false, error: String(r.reason?.message || r.reason) });
      return;
    }
    const d = r.value;
    mailboxes.push({ name: b.name, email: d.me || b.email, ok: true, threads: d.threads.length, more: !!d.more });
    for (const t of d.threads) threads.push({ mailbox: b.name, me: d.me || b.email, ...t });
  });
  threads.sort((a, b) => String(b.last_date).localeCompare(String(a.last_date)));
  return { mailboxes, threads };
}

export function summarize({ mailboxes, threads }, skipped = [], { full = false } = {}) {
  const lines = [];
  for (const m of mailboxes) {
    lines.push(m.ok ? `✓ ${m.name} <${m.email}>: ${m.threads} thread(s)${m.more ? " (more available, raise --max or narrow --since)" : ""}`
      : `✗ ${m.name}${m.email ? ` <${m.email}>` : ""}: ${m.error}`);
  }
  for (const s of skipped) lines.push(`- ${s.name}${s.email ? ` <${s.email}>` : ""}: skipped, ${s.why}`);
  for (const t of threads) {
    const last = t.messages[t.messages.length - 1];
    const flags = t.labels.filter((l) => l === "UNREAD" || l === "INBOX").join(",");
    lines.push("", `[${t.mailbox}] ${String(t.last_date).slice(0, 16).replace("T", " ")}  ${t.subject || "(no subject)"}${flags ? `  {${flags}}` : ""}`);
    if (!full) {
      lines.push(`   ${last.from} → ${last.to}${t.messages.length > 1 ? `  (${t.messages.length} messages)` : ""}`);
      lines.push(`   ${last.snippet}`);
      continue;
    }
    for (const m of t.messages) {
      lines.push(`   --- ${m.date.slice(0, 16).replace("T", " ")}  ${m.from} → ${m.to}${m.cc ? ` cc ${m.cc}` : ""}`);
      lines.push(...m.body.split(/\r?\n/).map((l) => `   ${l}`));
      if (m.truncated) lines.push("   [cut at 5000 characters]");
    }
  }
  return lines.join("\n");
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (!existsSync(opts.config)) {
    console.error(`No config at ${opts.config}. See the header of this file for its shape.`);
    process.exit(2);
  }
  let { ready, skipped } = loadConfig(readFileSync(opts.config, "utf8"));
  if (opts.mailbox) {
    const want = opts.mailbox.toLowerCase();
    const match = (b) => b.name.toLowerCase() === want || b.email.toLowerCase() === want;
    ready = ready.filter(match);
    skipped = skipped.filter(match);
  }
  if (!ready.length) {
    console.error(summarize({ mailboxes: [], threads: [] }, skipped) || "No mailboxes in the config.");
    console.error("No mailbox is set up yet.");
    process.exit(2);
  }
  const result = await readAll(ready, { since: parseSince(opts.since), query: opts.query, max: opts.max });
  if (opts.json) console.log(JSON.stringify({ ...result, skipped }, null, 2));
  else console.log(summarize(result, skipped, { full: opts.full }));
  if (result.mailboxes.every((m) => !m.ok)) process.exit(1);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((err) => { console.error(String(err?.message || err)); process.exit(1); });
}
