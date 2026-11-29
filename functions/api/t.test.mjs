import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { runInNewContext } from "node:vm";

const script = readFileSync(new URL("../../src/assets/js/t.js", import.meta.url), "utf8");

function tracker(sendBeacon, fetch) {
  const listeners = new Map();
  const target = { addEventListener: (name, listener) => listeners.set(name, listener) };
  let flush;
  const storage = { getItem: () => null, setItem() {} };
  runInNewContext(script, {
    window: target, document: { ...target, hidden: true }, navigator: { sendBeacon }, fetch,
    location: { href: "https://mobiusintegration.com/" },
    crypto: { getRandomValues: (bytes) => bytes.fill(1) },
    localStorage: storage, sessionStorage: storage, URL, Blob, innerWidth: 390,
    setInterval: (callback, ms) => {
      assert.equal(ms, 10000);
      flush = callback;
    },
  });
  const pick = (value) => listeners.get("change")({
    target: { value, matches: (selector) => selector.startsWith("select") },
  });
  return { flush, pick, pagehide: listeners.get("pagehide") };
}

test("a refused batch stays queued until the next flush accepts it", () => {
  const attempts = [];
  const { flush, pagehide } = tracker((url, body) => {
    assert.equal(url, "/api/e");
    attempts.push(body);
    return attempts.length > 1;
  }, () => { throw new TypeError("refused"); });

  flush();
  assert.equal(attempts.length, 1);
  pagehide();
  assert.deepEqual(attempts, [attempts[0], attempts[0]]);
  assert.equal(JSON.parse(attempts[1]).events[0].name, "pageview");
  flush();
  assert.equal(attempts.length, 2);
});

test("pagehide sends new events by beacon while a keepalive fetch is pending", () => {
  const beacons = [];
  let fetches = 0;
  const { flush, pick, pagehide } = tracker((_, body) => {
    beacons.push(JSON.parse(body).events);
    return beacons.length > 1;
  }, () => {
    fetches++;
    return new Promise(() => {});
  });

  flush();
  pick("Dentist");
  pagehide();
  assert.equal(fetches, 1);
  assert.equal(beacons.length, 2);
  assert.deepEqual(beacons[1].map(({ name, label }) => [name, label]), [["industry_pick", "Dentist"]]);
});

test("a rejected keepalive fetch restores the batch ahead of newer events", async () => {
  const beacons = [];
  let reject, fetches = 0;
  const { flush, pick } = tracker((_, body) => {
    beacons.push(JSON.parse(body).events);
    return beacons.length > 2;
  }, (_, options) => {
    fetches++;
    assert.equal(options.keepalive, true);
    return new Promise((_, fail) => { reject = fail; });
  });

  flush();
  pick("Dentist");
  flush();
  assert.equal(fetches, 1);
  assert.equal(beacons.length, 2);
  assert.deepEqual(beacons[1].map(({ name }) => name), ["industry_pick"]);

  reject(new TypeError("refused"));
  await Promise.resolve();
  assert.equal(beacons.length, 2);
  flush();
  assert.deepEqual(beacons[2], [...beacons[0], ...beacons[1]]);
  assert.equal(fetches, 1);
});
