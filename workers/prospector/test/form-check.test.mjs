import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { botCheck, classifyForm, mapFields, policyBlock } from "../../shared/form-check.js";
import { fixtureVerdict } from "../scripts/form-pc.mjs";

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
  "patient-intake": ["blocked_policy", "intake", []],
  "no-solicitations": ["blocked_policy", "Page restricts solicitations or commercial inquiries", []],
  honeypot: ["dry_run", null, basic],
  "budget-required": ["blocked_fields", "unsupported required fields", []],
  "truthful-fields": ["dry_run", null, [...basic, "business", "website", "topic", "contact_permission"]],
  "required-terms": ["blocked_fields", "unsupported required fields", []],
};

test("every form fixture returns its expected verdict", () => {
  assert.deepEqual(readdirSync(fixtures).sort(), Object.keys(outcomes).map((name) => name + ".html").sort());
  for (const [name, [state, reason, fields]] of Object.entries(outcomes)) {
    assert.deepEqual(fixtureVerdict(read(name)), { state, reason, fields }, name);
  }
});

test("bot checks include inline, invisible, post-render and unknown verification markers", () => {
  for (const [name, expected] of Object.entries(bots)) assert.equal(botCheck(read(name)), expected, name);
  for (const markup of ["<div class='cf-turnstile'></div>", "Solve this math question", "Please verify that you're human", "6 × 8 ="]) {
    assert.ok(botCheck(markup), markup);
  }
  assert.equal(botCheck(read("plain-contact")), null);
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

test("declining vendor, sales and marketing inquiries blocks the whole page", () => {
  for (const text of ["No solicitation", "No vendors, please.", "Vendor requests are not welcome.",
    "Please do not use this form for marketing.", "We don’t accept inquiries from vendors.", "No cold calls.",
    "Sales inquiries are not considered."]) assert.ok(policyBlock(text), text);
  assert.equal(policyBlock("Get in touch with our sales team."), null);
});

