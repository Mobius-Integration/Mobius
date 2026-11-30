import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { botCheck, classifyForm, mapFields, policyBlock } from "../../shared/form-check.js";
import { fixtureVerdict, runFormJob } from "../scripts/form-pc.mjs";

const fixtures = new URL("./fixtures/forms/", import.meta.url);
const read = (name) => readFileSync(new URL(name + ".html", fixtures), "utf8");
const bots = {
  "recaptcha-v2": "reCAPTCHA", "recaptcha-invisible": "reCAPTCHA", "recaptcha-enterprise": "reCAPTCHA",
  hcaptcha: "hCaptcha", turnstile: "Cloudflare Turnstile", "friendly-captcha": "Friendly Captcha", "wix-captcha": "Wix CAPTCHA",
  "squarespace-captcha": "Squarespace CAPTCHA", "gravity-captcha": "Gravity Forms CAPTCHA", "wpforms-captcha": "WPForms CAPTCHA",
  "cf7-captcha": "Contact Form 7 CAPTCHA", "math-challenge": "Math challenge", "robot-verification": "Robot verification",
  "cloudflare-challenge": "Cloudflare challenge", "unknown-captcha": "CAPTCHA or verification challenge",
};
const basic = ["name", "email", "message"];
const outcomes = {
  ...Object.fromEntries(Object.entries(bots).map(([name, reason]) => [name, ["blocked_captcha", reason, []]])),
  "plain-contact": ["dry_run", null, basic],
  booking: ["blocked_policy", "booking", []],
  "quote-before-form": ["blocked_policy", "quote", []],
  "patient-intake": ["blocked_policy", "intake", []],
  "no-solicitations": ["blocked_policy", "Page restricts solicitations or commercial inquiries", []],
  honeypot: ["dry_run", null, basic],
  "budget-required": ["blocked_fields", "unsupported required fields", []],
  "truthful-fields": ["dry_run", null, [...basic, "business", "website", "topic"]],
  "required-terms": ["blocked_fields", "unsupported required fields", []],
};

test("every form fixture returns its expected verdict", () => {
  assert.deepEqual(readdirSync(fixtures).sort(), Object.keys(outcomes).map((name) => name + ".html").sort());
  for (const [name, [state, reason, fields]] of Object.entries(outcomes)) {
    assert.deepEqual(fixtureVerdict(read(name)), { state, reason, fields }, name);
  }
});

test("the classifier uses only the nearest heading and two preceding text blocks", () => {
  const markup = read("plain-contact").replace("<form", "<h1>Book a session</h1><p>Request a quote</p>" +
    "<h2>Contact us</h2><p>Ask us a question</p><label>Send a message</label><form");
  assert.equal(fixtureVerdict(markup).state, "dry_run");
  assert.equal(fixtureVerdict(markup.replace("Contact us</h2>", "Book a session</h2>")).reason, "booking");
  assert.equal(fixtureVerdict(markup.replace("Send message</button>", "Request a quote</button>")).reason, "quote");
});

test("bot checks include inline, invisible, post-render and unknown verification markers", () => {
  for (const [name, expected] of Object.entries(bots)) assert.equal(botCheck(read(name)), expected, name);
  for (const markup of ["<div class='cf-turnstile'></div>", "Solve this math question", "Please verify that you're human", "6 × 8 ="]) {
    assert.ok(botCheck(markup), markup);
  }
  assert.equal(botCheck(read("plain-contact")), null);
});

test("detects arithmetic verification written in words and mixed notation", () => {
  for (const text of ["What is three plus four?", "seven minus 2", "Enter the sum of nine and 5",
    "Add twenty-one and thirty two", "What is <strong>three</strong> times five?"]) {
    assert.equal(botCheck("<label>" + text + "</label>"), "Math challenge", text);
  }
  assert.equal(botCheck("Add a message and send it to our team."), null);
});

test("medical and dental sites need a general form and every patient field blocks", () => {
  const contact = read("plain-contact").match(/<form[\s\S]+<\/form>/)[0];
  assert.equal(classifyForm(contact, "Dental clinic").kind, "other");
  assert.equal(classifyForm(contact, "Dental clinic | Contact us").kind, "contact");
  for (const label of ["Patient", "Insurance", "Date of birth", "Appointment", "Symptom list", "Medical history"]) {
    assert.equal(classifyForm(contact.replace("</form>", "<label>" + label + "<input></label></form>"), "Contact us").kind, "intake");
  }
  for (const [text, kind] of [
    ["Reserve a table", "reservation"], ["Request a quote", "quote"], ["Careers", "careers"],
    ["Subscribe to our newsletter", "newsletter"], ["Log in", "login"], ["Payment information", "payment"],
  ]) assert.equal(classifyForm(contact, text).kind, kind);
});

test("only supported names and truthful controls are fillable", () => {
  const markup = '<form><input name="first_name"><input name="last_name"><input name="phone" type="tel" required>' +
    '<input name="file" type="file" required><input name="date" type="date" required>' +
    '<input name="company_size" required><input name="personal_email" type="email" required>' +
    '<fieldset disabled><input name="subject" required></fieldset><input name="name" autocomplete="name" readonly required></form>';
  const { fills, blockers } = mapFields(markup);
  assert.deepEqual(fills.map((field) => field.key), ["firstName", "lastName", "phone"]);
  assert.deepEqual(blockers, ["file", "date", "company_size", "personal_email", "name"]);
  assert.deepEqual(mapFields(read("honeypot")).fills.map((field) => field.name), basic);
});

test("required unknown prompts block and only company fields get the business name", () => {
  const { fills, blockers } = mapFields(`<form>
    <label>How did you hear about us? <input name="subject" required></label>
    <label>How did you hear about us? <input name="source"></label>
    <label>Business description <input name="company" required></label>
    <label>What is the website of your former employer? <input name="website" type="url" required></label>
    <label>Name <input name="company_name" required></label>
    <label>Your business name <input name="details" required></label>
    <label>Location <select name="location" required><option>Downtown</option></select></label>
    <label>I consent to be contacted about my message. <input name="permission" type="checkbox" required></label>
  </form>`);
  assert.deepEqual(blockers, ["subject", "company", "website", "location", "permission"]);
  assert.deepEqual(fills.map(({ name, key }) => [name, key]), [["company_name", "name"], ["details", "company"]]);
});

test("declining vendor, sales and marketing inquiries blocks the whole page", () => {
  for (const text of ["No solicitation", "No vendors, please.", "Vendor requests are not welcome.",
    "Please do not use this form for marketing.", "We don’t accept inquiries from vendors.", "No cold calls.",
    "Sales inquiries are not considered.", "NO SOLICITING", "Do not solicit via this form.", "No solicitations",
    "No solicitors!", "Solicitors will be ignored", "We're not accepting vendors at this time.",
    "We are not currently accepting any vendor proposals", "No sales calls", "NO MARKETING"]) assert.ok(policyBlock(text), text);
  assert.equal(policyBlock("Get in touch with our sales team."), null);
  assert.equal(policyBlock("Meet our solicitors."), null);
});

test("the PC helper blocks POSTs and takes an offline preview without clicking Submit", async () => {
  const url = "https://fixture.test/contact";
  const html = read("plain-contact");
  const sender = { name: "Test Sender", email: "sender@fixture.test" };
  const message = "Fixture message";
  const fillValues = [];
  let routeRequest, offline = false, screenshot = false;
  const probe = (method) => routeRequest({
    request: () => ({ method: () => method, url: () => url, isNavigationRequest: () => false }),
    abort: () => "blocked", continue: () => "allowed",
  });
  const button = {
    filter() { return this; },
    evaluateAll: () => [0],
    nth: () => ({ elementHandle: () => ({
      evaluate: () => ({ action: url, method: "post", target: "" }),
    }) }),
  };
  const form = {
    locator: (selector) => selector === "button, input" ? button : {
      elementHandles: () => basic.map(() => ({
        isVisible: () => true, isEnabled: () => true,
        async fill(value) {
          assert.equal(offline, true);
          fillValues.push(value);
        },
      })),
    },
    evaluate: () => true,
    async screenshot() { screenshot = true; },
  };
  const page = {
    setDefaultTimeout() {},
    async goto() {
      assert.equal(await probe("POST"), "blocked");
      assert.equal(await probe("GET"), "allowed");
      return { status: () => 200 };
    },
    async waitForLoadState() {},
    async evaluate() {
      return { html, text: "", forms: [{ index: 0, html, context: "Contact us" }] };
    },
    frames: () => [],
    locator: () => ({ nth: () => form }),
  };
  const browser = {
    async newPage() { return { evaluate: () => "Fixture UA", close() {} }; },
    async newContext() {
      return {
        request: { get: async () => ({ ok: () => true, text: () => "", async dispose() {} }) },
        async routeWebSocket() {},
        async newPage() { return page; },
        async route(_pattern, handler) { routeRequest = handler; },
        async setOffline(value) {
          offline = value;
          assert.equal(await probe("GET"), "blocked");
          assert.equal(await probe("POST"), "blocked");
        },
        async close() {},
      };
    },
  };
  const result = await runFormJob(browser, { id: 1, url, site: "fixture.test", sender, message, dryRun: false },
    { logDir: fileURLToPath(fixtures) });
  assert.deepEqual(result, { state: "dry_run", reason: null, fields: basic });
  assert.deepEqual(fillValues, [sender.name, sender.email, message]);
  assert.equal(screenshot, true);
});
