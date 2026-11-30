import test from "node:test";
import assert from "node:assert/strict";
import { onRequest } from "./e.js";

function setup() {
  const batches = [];
  const DB = {
    prepare(sql) {
      assert.match(sql, /^INSERT INTO site_events/);
      return { bind: (...values) => values };
    },
    async batch(rows) { batches.push(rows); },
  };
  const body = { sid: "0123456789abcdef", events: [{ name: "pageview", path: "/" }] };
  function send({ payload = body, url = "https://mobiusintegration.com/api/e", headers = {}, cf, env = { DB }, method = "POST" } = {}) {
    const request = new Request(url, {
      method,
      headers: { Origin: "https://mobiusintegration.com", ...headers },
      body: method === "POST" ? JSON.stringify(payload) : undefined,
    });
    if (cf) Object.defineProperty(request, "cf", { value: cf });
    return onRequest({ request, env });
  }
  return { send, body, batches };
}

test("allowlists names and fields, trims lengths and drops private headers and payloads", async () => {
  const { send, body, batches } = setup();
  body.events = [
    { name: "pageview", path: "/" + "p".repeat(250) + "?private=true", ref_host: "x".repeat(115) + ".com",
      label: "  " + "a".repeat(88), section: "b".repeat(90), width: "s", utm_source: "c".repeat(75),
      utm_medium: "d".repeat(75), utm_campaign: "e".repeat(75), message: "private" },
    { name: "click", kind: "mailto", href: "private@example.com" },
    { name: "click", kind: "internal", href: "/contact/?private=true" },
    { name: "click", kind: "outbound", href: "198.51.100.1" },
    { name: "chip", on: false },
    { name: "scroll", depth: 25 },
    { name: "leave", secs: 4000 },
    { name: "expand" }, { name: "collapse" }, { name: "industry_pick" }, { name: "form_start" }, { name: "form_submit" },
    { name: "keypress" }, null,
  ];
  const response = await send({
    cf: { country: "US" },
    headers: { "CF-Connecting-IP": "203.0.113.42", "User-Agent": "Android Chrome Headless" },
  });
  assert.equal(response.status, 204);
  assert.equal(batches.length, 1);
  const [rows] = batches;
  assert.deepEqual(rows.map((row) => row[2]), body.events.slice(0, 12).map((event) => event.name));
  const [view] = rows;
  assert.deepEqual(view.slice(0, 6), ["mobiusintegration.com", body.sid, "pageview", "/" + "p".repeat(199), "a".repeat(80), "b".repeat(80)]);
  assert.deepEqual(JSON.parse(view[6]), {
    width: "s", utm_source: "c".repeat(60), utm_medium: "d".repeat(60), utm_campaign: "e".repeat(60),
  });
  assert.deepEqual(view.slice(7, 11), ["x".repeat(100), "US", "tablet", 1]);
  assert.deepEqual(rows.slice(1, 7).map((row) => JSON.parse(row[6])),
    [{ kind: "mailto" }, { kind: "internal", href: "/contact/" }, { kind: "outbound", href: "" },
      { on: false }, { depth: 25 }, { secs: 1800 }]);
  assert.doesNotMatch(JSON.stringify(rows), /private|203\.0\.113\.42|198\.51\.100\.1|Headless/);
});

test("stores valid client times and falls back to server time for invalid timestamps", async (t) => {
  const now = Date.parse("2026-11-29T17:00:00.123Z");
  t.mock.method(Date, "now", () => now);
  const { send, body, batches } = setup();
  body.events = [
    now - 3600000, now - 86400000, now + 300000,
    now - 86400001, now + 300001, String(now - 3600000), null, undefined,
  ].map((t) => ({ ...body.events[0], t }));

  assert.equal((await send()).status, 204);
  assert.deepEqual(batches[0].map((row) => row[11]), [
    "2026-11-29 16:00:00", "2026-11-28 17:00:00", "2026-11-29 17:05:00",
    ...Array(5).fill("2026-11-29 17:00:00"),
  ]);
});

test("stores structural heatmap events without labels, typed values or IP addresses", async () => {
  const { send, body, batches } = setup();
  const click = { name: "hm_click", path: "/", sel: "section#intro>p.copy:nth-of-type(2)",
    rx: 100.9, ry: 900, x: 70, y: 80, vw: 639, dh: 2500, rage: true, linkButton: false };
  body.events = [
    { ...click, label: "private", section: "private", value: "private", ip: "203.0.113.42" },
    { ...click, rx: -2, ry: 1100, x: 100001, y: -100, vw: 6000, dh: 200001, rage: false, linkButton: true },
    { name: "reach", path: "/", pct: 55.8, vw: 640, label: "private", section: "private" },
    { name: "reach", path: "/", pct: 101, vw: 1024 },
    { name: "reach", path: "/", pct: -3, vw: 0 },
    ...["", "a[href]", "p,div", "<div>", "# café", "a".repeat(201)].map((sel) => ({ ...click, sel })),
    { ...click, rage: "true" },
    { name: "reach", pct: "50", vw: 820 },
  ];
  assert.equal((await send({ headers: { "CF-Connecting-IP": "203.0.113.42" } })).status, 204);
  const [rows] = batches;
  assert.deepEqual(rows.map((row) => row.slice(2, 6)), [
    ["hm_click", "/", "", ""], ["hm_click", "/", "", ""],
    ["reach", "/", "", ""], ["reach", "/", "", ""], ["reach", "/", "", ""],
  ]);
  assert.deepEqual(rows.map((row) => JSON.parse(row[6])), [
    { sel: click.sel, rx: 100, ry: 900, x: 70, y: 80, vw: 639, dh: 2500, rage: true, linkButton: false, width: "s" },
    { sel: click.sel, rx: 0, ry: 1000, x: 100000, y: 0, vw: 5000, dh: 200000, rage: false, linkButton: true, width: "l" },
    { pct: 55, vw: 640, width: "m" },
    { pct: 100, vw: 1024, width: "l" },
    { pct: 0, vw: 200, width: "s" },
  ]);
  assert.doesNotMatch(JSON.stringify(rows), /203\.0\.113\.42|private/);
});

test("accepts an allowed Origin or Referer and records the request host", async () => {
  const { send, batches } = setup();
  const url = "https://preview.mobius-dq3.pages.dev/api/e";
  assert.equal((await send({ url, headers: { Origin: "https://preview.mobius-dq3.pages.dev" } })).status, 204);
  assert.equal((await send({ headers: { Origin: "", Referer: "http://localhost:8080/" } })).status, 204);
  for (const headers of [
    { Origin: "https://mobiusintegration.com.evil.example" }, { Origin: "null" },
    { Origin: "", Referer: "" }, { Referer: "https://other.example" },
  ]) assert.equal((await send({ headers })).status, 204);
  assert.equal(batches.length, 2);
  assert.equal(batches[0][0][0], "preview.mobius-dq3.pages.dev");
});

test("ignores missing DB, non-POST requests, bad session IDs and oversized bodies", async () => {
  const { send, body, batches } = setup();
  for (const options of [
    { env: {} }, { method: "GET" }, { payload: { ...body, sid: "not valid" } },
    { headers: { "Content-Length": "16385" } }, { payload: { ...body, jumbo: "é".repeat(8192) } },
  ]) assert.equal((await send(options)).status, 204);
  assert.equal(batches.length, 0);
  assert.equal((await send({ payload: { ...body, events: Array(31).fill(body.events[0]) } })).status, 204);
  assert.equal(batches[0].length, 30);
});
