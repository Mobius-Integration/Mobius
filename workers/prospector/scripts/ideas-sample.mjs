import { readFile, writeFile } from "node:fs/promises";
import { buildIdeasContext, ideasOk, ideasPrompt, IDEAS_SCHEMA } from "../src/ideas.js";
import { composeDraft, replyIntent } from "../src/replykit.js";
import { runCodexTurn } from "./studio-pc.mjs";

const args = process.argv.slice(2);
const force = args.includes("--force");
const [fixturesFile, requested = "ideas-sample.md"] = args.filter((a) => a !== "--force");
if (!fixturesFile) {
  console.error("Usage: node scripts/ideas-sample.mjs fixtures.json [out.md] [--force]");
  process.exit(1);
}

const fixtures = JSON.parse(await readFile(fixturesFile, "utf8"));
const sections = ["# Busywork reply samples"];
for (const fixture of fixtures) {
  const ctx = await buildIdeasContext(fixture);
  sections.push("## " + ctx.name);
  let raw;
  try {
    raw = await runCodexTurn({ prompt: ideasPrompt(ctx), schema: IDEAS_SCHEMA, profile: "mobius-write", effort: "medium", timeoutMs: 300000 });
  } catch (e) {
    // Report known runner errors without including raw model output or CLI diagnostics.
    let reason = /^(?:Codex failed|Codex usage limit|Codex timed out|Codex returned invalid JSON)$/.test(e?.message)
      ? e.message : "Could not run Codex or read its output";
    if (e?.syscall === "spawn" && e.code === "EPERM") reason = "Permission denied when starting Codex";
    sections.push("Rejected: " + reason + ".");
    continue;
  }
  const ideas = ideasOk(raw, ctx);
  sections.push(ideas ? composeDraft({
    name: ctx.name, intent: replyIntent(ctx.reply), busywork: true, ideas, hasBookingTool: ctx.hasBookingTool,
  }) : "Rejected: Codex output did not pass the ideas validator.");
}
// Never clobber real drafts by accident: without --force, an existing file that holds a draft is kept
// and this run goes to a timestamped name beside it.
let out = requested;
if (!force) {
  const existing = await readFile(requested, "utf8").catch(() => "");
  if (/^Hi .+,\r?$/m.test(existing)) {
    const stamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
    out = requested.replace(/(?:\.md)?$/i, "-" + stamp + ".md");
    console.error("Kept " + requested + " (it has drafts); wrote " + out + " instead. Pass --force to overwrite.");
  }
}
await writeFile(out, sections.join("\n\n") + "\n", "utf8");
