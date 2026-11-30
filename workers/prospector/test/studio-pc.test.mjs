import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { writeFile, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildPrompt, handleTurn, runCodexTurn, schema } from "../scripts/studio-pc.mjs";

test("Studio PC builds a complete prompt and matching JSON schema", () => {
  const prompt=buildPrompt({system:"rules",brief:{name:"Mobius"},history:[{author:"bot:studio",content:"Hello"}],input:"Palette?"});
  assert.match(prompt,/rules/); assert.match(prompt,/Brand brief/); assert.match(prompt,/Studio: Hello/); assert.match(prompt,/Palette\?/);
  assert.deepEqual(schema.required,["reply","mockup_html","options","palette","textures","brief_updates_json"]);
});

test("Studio PC sends valid Codex output to done", async () => {
  const root=await mkdtemp(join(tmpdir(),"studio-pc-test-"));
  try {
    const posted=[];
    const result={reply:"A reply",mockup_html:"",options:[],palette:[],textures:[],brief_updates:{}};
    const spawn=(cmd,args)=>{assert.equal(cmd,"codex");assert.equal(args[args.length-1],"-");const child=new EventEmitter();child.stderr=new EventEmitter();child.stdin={end(){const out=args[args.indexOf("-o")+1];writeFile(out,JSON.stringify(result)).then(()=>child.emit("close",0));}};child.kill=()=>{};return child;};
    const response=await handleTurn({id:14,deep:true,system:"system",brief:{},history:[],input:"Go"},{spawn,baseUrl:"https://board.test",fetchImpl:async(url,opts)=>{posted.push([url,JSON.parse(opts.body)]);return new Response("{}",{status:200});}});
    assert.equal(response.ok,true);assert.equal(response.id,14);assert.equal(posted[0][0],"https://board.test/studio/done");assert.equal(posted[0][1].result.reply,"A reply");
  } finally { await rm(root,{recursive:true,force:true}); }
});

test("Studio PC reports invalid output to fail", async () => {
  const posted=[];
  const spawn=(cmd,args)=>{const child=new EventEmitter();child.stderr=new EventEmitter();child.stdin={end(){writeFile(args[args.indexOf("-o")+1],"not json").then(()=>child.emit("close",0));}};child.kill=()=>{};return child;};
  const result=await handleTurn({id:15,deep:false,system:"",brief:{},history:[],input:"x"},{spawn,baseUrl:"https://board.test",fetchImpl:async(url,opts)=>{posted.push(url);return new Response("{}",{status:200});}});
  assert.equal(result.ok,false);assert.equal(posted[0],"https://board.test/studio/fail");
});

test("studio PC applies allowlisted custom profiles and reasoning effort", async () => {
  const variants = [
    [{ prompt: "Ideas", schema: {}, profile: "mobius-write", effort: "medium", deep: true }, "mobius-write", "medium"],
    [{ prompt: "Ideas", schema: {}, profile: "mobius-bulk", effort: "low" }, "mobius-bulk", "low"],
    [{ prompt: "Ideas", schema: {}, profile: "mobius-write & bad", effort: "HIGH", deep: true }, null, "high"],
    [{ prompt: "Ideas", schema: {} }, null, "medium"],
    [{ profile: "mobius-write", effort: "low", deep: true }, null, "high"],
  ];
  for (const [turn, profile, effort] of variants) {
    const spawn = (cmd, args) => {
      assert.equal(cmd, "codex");
      assert.equal(args.includes("--profile"), Boolean(profile));
      if (profile) assert.equal(args[args.indexOf("--profile") + 1], profile);
      assert.equal(args[args.indexOf("-c") + 1], "model_reasoning_effort=" + effort);
      assert.equal(args[args.indexOf("-s") + 1], "read-only");
      const child = new EventEmitter();
      child.stdin = { end(prompt) {
        if (turn.prompt) assert.equal(prompt, turn.prompt);
        writeFile(args[args.indexOf("-o") + 1], '{"ok":true}').then(() => child.emit("close", 0));
      } };
      child.kill = () => {};
      return child;
    };
    assert.deepEqual(await runCodexTurn(turn, spawn), { ok: true });
  }
});

test("studio PC accepts a custom timeout up to five minutes and keeps the 150-second default", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const variants = [
    [{ prompt: "Ideas", schema: {}, timeoutMs: 300000 }, 300000],
    [{ prompt: "Ideas", schema: {}, timeoutMs: 300001 }, 150000],
    [{ prompt: "Ideas", schema: {}, timeoutMs: "300000" }, 150000],
    [{ prompt: "Ideas", schema: {}, timeoutMs: 0 }, 150000],
    [{ prompt: "Ideas", schema: {} }, 150000],
    [{ timeoutMs: 300000 }, 150000],
  ];
  for (const [turn, timeout] of variants) {
    let started, killed = false;
    const ready = new Promise((resolve) => { started = resolve; });
    const spawn = () => {
      const child = new EventEmitter();
      child.stdin = { end: started };
      child.kill = () => { killed = true; };
      return child;
    };
    const run = assert.rejects(runCodexTurn(turn, spawn), /Codex timed out/);
    await ready;
    t.mock.timers.tick(timeout - 1);
    assert.equal(killed, false);
    t.mock.timers.tick(1);
    assert.equal(killed, true);
    await run;
  }
});

test("studio-pc saves a fresh board link the Worker hands back", async () => {
  const { main } = await import("../scripts/studio-pc.mjs");
  const { mkdtempSync, writeFileSync, readFileSync } = await import("node:fs");
  const { join } = await import("node:path");
  const { tmpdir } = await import("node:os");
  const dir = mkdtempSync(join(tmpdir(), "studio-pc-"));
  const file = join(dir, "board.url");
  const oldUrl = "https://mobiusintegration.com/ops/b/1700000000/" + "a".repeat(43);
  const newUrl = "https://mobiusintegration.com/ops/b/1999999999/" + "b".repeat(43);
  writeFileSync(file, oldUrl + "\n");
  process.env.STUDIO_BOARD_URL_FILE = file;
  const seen = [];
  const fetchImpl = async (url) => { seen.push(String(url)); return new Response(JSON.stringify({ turn: null, fresh: newUrl }), { status: 200 }); };
  await main({ once: true, fetchImpl });
  assert.equal(seen[0], oldUrl + "/studio/next");
  assert.equal(readFileSync(file, "utf8").trim(), newUrl);
  // A value that isn't a board link is ignored.
  const bad = async () => new Response(JSON.stringify({ turn: null, fresh: "https://evil.example/ops/b/1/x" }), { status: 200 });
  await main({ once: true, fetchImpl: bad });
  assert.equal(readFileSync(file, "utf8").trim(), newUrl);
});

test("Studio PC schema is strict-mode valid and maps back to the Worker's shape", async () => {
  const { schema, toStudioResult } = await import("../scripts/studio-pc.mjs");
  // Every object in the schema is closed and requires all of its properties (OpenAI strict mode).
  const walk = (s) => { if (s && s.type === "object") { assert.equal(s.additionalProperties, false); assert.deepEqual([...s.required].sort(), Object.keys(s.properties).sort()); Object.values(s.properties).forEach(walk); } if (s && s.items) walk(s.items); };
  walk(schema);
  const r = toStudioResult({ reply: "Hi", mockup_html: "", options: [], palette: [], textures: [], brief_updates_json: "{\"personality\":[\"warm\"]}" });
  assert.deepEqual(r.brief_updates, { personality: ["warm"] });
  assert.equal("brief_updates_json" in r, false);
  assert.deepEqual(toStudioResult({ reply: "x", mockup_html: "", options: [], palette: [], textures: [], brief_updates_json: "not json" }).brief_updates, {});
});
