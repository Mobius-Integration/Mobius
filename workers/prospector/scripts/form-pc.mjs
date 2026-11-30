// Uses FORMS_BOARD_URL_FILE and either FORMS_AGENT_TOKEN or FORMS_AGENT_TOKEN_FILE.
import { appendFile, mkdir, readFile, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import { botCheck, classifyForm, mapFields, policyBlock, reportableFieldName, visibleText } from "../../shared/form-check.js";
import { hostOf, robotsAllows } from "../src/contacts.js";

const BOARD = /^https:\/\/mobiusintegration\.com\/ops\/b\/\d{9,11}\/[A-Za-z0-9_-]{43}$/;
const UA_SUFFIX = " MobiusProspector/1.0 (+https://mobiusintegration.com)";
const LOG_DIR = "D:/Mobius/_planning/agents/logs/forms";
const CONTROLS = "input, textarea, select, button";
const HEADINGS = "h1, h2, h3, h4, h5, h6";
const TEXT_BLOCKS = "label, p";
const MEDICAL = /\b(?:medical|dental|dentist|clinic|hospital|healthcare|physician|orthodontics|chiropractic)\b/i;
const fieldName = (field) => reportableFieldName(field.name) ? field.name : "field " + (field.index + 1);
const report = (state, reason = null, fields = []) => ({ state, reason, fields });
const safeUrl = (value, site, base) => {
  try {
    const url = new URL(value, base);
    return /^https?:$/.test(url.protocol) && !url.username && !url.password && hostOf(url.href) === site ? url : null;
  } catch {
    return null;
  }
};

function inspect(html, pageText, forms) {
  const bot = botCheck(html);
  if (bot) return report("blocked_captcha", bot);
  const blocked = policyBlock(pageText);
  if (blocked) return report("blocked_policy", blocked);
  const classified = forms.map((form) => ({ ...form, ...classifyForm(form.html, form.context ?? pageText) }));
  const contact = classified.filter((form) => form.kind === "contact");
  if (contact.length !== 1) return report("blocked_policy", contact.length ? "ambiguous form" : classified[0]?.kind || "other");
  const [form] = contact;
  const { fills, blockers } = mapFields(form.html);
  return blockers.length || fills.length > 50 ? report("blocked_fields", "unsupported required fields") : { form, fills };
}

export function fixtureVerdict(html) {
  const markup = html.replace(/<(script|style|template|noscript)\b[^>]*>[\s\S]*?<\/\1\s*>|<!--[\s\S]*?-->/gi, "");
  const pageText = visibleText(markup);
  const title = visibleText(markup.match(/<title\b[^>]*>([\s\S]*?)<\/title\s*>/i)?.[1]);
  const siteContext = MEDICAL.test(pageText) ? "medical" : "";
  const forms = [], blocks = [];
  let heading = "";
  for (const [element, tag] of markup.matchAll(/<(form|h[1-6]|label|p)\b(?:[^"'<>]|"[^"]*"|'[^']*')*>[\s\S]*?<\/\1\s*>/gi)) {
    if (tag.toLowerCase() === "form") {
      forms.push({ html: element, context: [title, heading, ...blocks, siteContext].join(" ") });
    } else if (/^h/i.test(tag)) {
      heading = visibleText(element);
    } else {
      const text = visibleText(element);
      if (text) {
        blocks.push(text);
        if (blocks.length > 2) blocks.shift();
      }
    }
  }
  const result = inspect(html, pageText, forms);
  return result.state ? result : report("dry_run", null, result.fills.map(fieldName));
}

export function loadChrome() {
  const require = createRequire(import.meta.url);
  const fromMobius = createRequire("D:/Mobius/package.json");
  for (const load of [
    () => fromMobius("playwright"), () => fromMobius("playwright-core"),
    () => require("./forms/node_modules/playwright-core"),
  ]) {
    try { return load().chromium; }
    catch (error) { if (error.code !== "MODULE_NOT_FOUND") throw error; }
  }
  throw new Error("Install the forms helper dependency with npm ci --prefix scripts/forms.");
}

async function snapshot(page) {
  const main = await page.evaluate(({ selectors, headings, textBlocks, medical }) => {
    function visible(el) {
      if (el.closest("[hidden], [inert], [aria-hidden=true], template") ||
          !el.checkVisibility({ opacityProperty: true, visibilityProperty: true })) return false;
      const box = el.getBoundingClientRect();
      return box.width > 1 && box.height > 1 && box.right > 0 && box.left < innerWidth && box.bottom + scrollY > 0 &&
        !["1px", "rect(0px, 0px, 0px, 0px)"].includes(getComputedStyle(el).clip);
    }

    const text = document.body?.innerText || "";
    const siteContext = new RegExp(medical, "i").test(text) ? "medical" : "";
    const outsideForms = (selector) => [...document.querySelectorAll(selector)].filter((el) =>
      visible(el) && !el.closest("form") && el.innerText.trim());
    const headingNodes = outsideForms(headings);
    const blockNodes = outsideForms(textBlocks);
    return {
      html: document.documentElement.outerHTML,
      text,
      invalid: [...document.querySelectorAll("form [aria-invalid=true]")].some(visible),
      forms: Array.from(document.forms, (form, index) => {
        if (!visible(form)) return null;
        const duplicate = form.cloneNode(true);
        const fields = [...form.querySelectorAll(selectors)];
        const copies = [...duplicate.querySelectorAll(selectors)];
        fields.forEach((field, i) => {
          if (!visible(field) || field.form !== form || field.matches(":disabled")) copies[i].setAttribute("hidden", "");
          if (field.type === "checkbox") copies[i].toggleAttribute("checked", field.checked);
          const labelled = (field.getAttribute("aria-labelledby") || "").split(/\s+/).map((id) => document.getElementById(id)?.textContent).filter(Boolean);
          const labels = Array.from(field.labels || [], (label) => label.textContent);
          if (labelled.length || labels.length) copies[i].setAttribute("aria-label", [...labelled, ...labels, field.getAttribute("aria-label")].filter(Boolean).join(" "));
        });
        const precedes = (el) => !el.contains(form) && Boolean(el.compareDocumentPosition(form) & Node.DOCUMENT_POSITION_FOLLOWING);
        const heading = headingNodes.findLast(precedes)?.innerText;
        const blocks = blockNodes.filter(precedes).slice(-2).map((el) => el.innerText);
        return { index, html: duplicate.outerHTML, context: [document.title, heading, ...blocks, siteContext].join(" "),
          external: Array.from(form.elements).some((field) => !form.contains(field)) };
      }).filter(Boolean),
    };
  }, { selectors: CONTROLS, headings: HEADINGS, textBlocks: TEXT_BLOCKS, medical: MEDICAL.source });
  const childFrames = page.frames().filter((frame) => frame !== page.mainFrame());
  const embedded = await Promise.all(childFrames.map((frame) => frame.evaluate(() => ({
    html: document.documentElement.outerHTML,
    text: document.body?.innerText || "",
  })).catch(() => null)));
  for (const frame of embedded.filter(Boolean)) {
    main.html += "\n" + frame.html;
    main.text += "\n" + frame.text;
  }
  return main;
}

const platforms = [
  ["wix", /wixstatic\.com|wixsite\.com|wix-forms/i], ["squarespace", /squarespace\.com|sqs-block-form/i],
  ["gravity-forms", /gravityforms|gform_wrapper/i], ["wpforms", /wpforms/i], ["contact-form-7", /wpcf7|contact-form-7/i],
  ["hubspot", /hsforms\.com|hubspot-form/i], ["webflow", /website-files\.com|webflow\.com/i],
  ["shopify", /cdn\.shopify\.com|myshopify\.com/i], ["wordpress", /wp-content|wp-includes/i],
];

function makeRobots(context, userAgent) {
  const rules = new Map();
  return async (url) => {
    if (!rules.has(url.origin)) {
      const response = await context.request.get(new URL("/robots.txt", url).href, {
        headers: { "User-Agent": userAgent }, maxRedirects: 0, timeout: 6000,
      }).catch(() => null);
      let text = null;
      if (response) {
        try {
          if (response.ok()) {
            const body = await response.text();
            if (body.length <= 64 * 1024 && !/<(?:!doctype|html)\b/i.test(body) && !botCheck(body)) text = body;
          } else if ([404, 410].includes(response.status())) text = "";
        } finally { await response.dispose(); }
      }
      rules.set(url.origin, text);
    }
    const text = rules.get(url.origin);
    if (text === null) return "robots unavailable";
    return robotsAllows(text, url.pathname + url.search) ? null : "robots disallows path";
  };
}

async function saveScreenshot(target, id, suffix, dir) {
  await mkdir(dir, { recursive: true });
  await target.screenshot({ path: join(dir, id + "-" + Date.now() + "-" + suffix + ".png"), timeout: 4500 });
}

// Load the top document one response at a time so redirects get their own domain and robots checks.
async function openForm(page, flow, url, robots, site) {
  for (let hop = 0; hop < 6; hop++) {
    const blocked = await robots(url);
    if (blocked) return report("blocked_policy", blocked);
    flow.navigation = url.href;
    flow.redirect = null;
    const response = await page.goto(url.href, { waitUntil: "domcontentloaded", timeout: 10_000 }).catch(() => null);
    if (!flow.redirect) {
      if (!response) return report("failed", "page error");
      await page.waitForLoadState("load", { timeout: 2500 }).catch(() => {});
      return response.status() >= 400 ? report("failed", "page error") : null;
    }
    url = safeUrl(flow.redirect, site, url);
    if (!url) return report("blocked_policy", "outside business site");
    url.hash = "";
  }
  return report("failed", "page error");
}

// Hold the browser request until the Worker atomically reserves its dispatch.
export async function permitFormPost(flow, dispatch, post) {
  if (flow.usedPost) return null;
  flow.usedPost = true;
  const startedAt = Date.now();
  flow.pendingDispatch = (async () => {
    flow.dispatched = await Promise.resolve().then(dispatch).catch(() => {
      flow.dispatchUncertain = true;
      return false;
    });
    // A suspended helper can wake after the Worker has reconciled its stale lock.
    if (flow.dispatched && Date.now() - startedAt >= 15_000) {
      flow.dispatchUncertain = true;
      flow.dispatched = false;
    }
    return flow.dispatched ? post() : null;
  })();
  return flow.pendingDispatch;
}

async function prepareBrowser(browser, job) {
  // Keep Chrome's own UA, including its installed version, and append our identity.
  const probe = await browser.newPage();
  const userAgent = await probe.evaluate((suffix) => navigator.userAgent + suffix, UA_SUFFIX);
  await probe.close();
  const context = await browser.newContext({ userAgent, serviceWorkers: "block", acceptDownloads: false });
  const flow = { phase: "open", navigation: "", redirect: null, usedPost: false, responseError: false, bot: null };
  const robots = makeRobots(context, userAgent);
  await context.routeWebSocket("**/*", (socket) => socket.close());
  const page = await context.newPage();
  page.setDefaultTimeout(4500);
  await context.route("**/*", async (route) => {
    const request = route.request();
    let document = false;
    try { document = request.isNavigationRequest() && request.frame() === page.mainFrame(); } catch { /* early frame */ }
    flow.bot ||= botCheck(request.url());
    if (flow.bot) return route.abort();
    const read = ["GET", "HEAD"].includes(request.method());
    if (flow.phase === "fill" || (flow.phase === "open" && !read)) return route.abort();
    if (flow.phase === "open" && document) {
      if (request.url() !== flow.navigation) return route.abort();
      try {
        const response = await route.fetch({ maxRedirects: 0, timeout: 8000 });
        try {
          const headers = response.headers();
          flow.bot ||= headers["cf-mitigated"] === "challenge" ? "Cloudflare challenge" : null;
          const location = headers.location;
          if (response.status() >= 300 && response.status() < 400 && location) {
            flow.redirect = location;
            return await route.abort();
          }
          return await route.fulfill({ response });
        } finally { await response.dispose(); }
      } catch {
        return route.abort().catch(() => {});
      }
    }
    if (flow.phase === "submit" && (document || !read)) {
      const url = safeUrl(request.url(), job.site);
      if (!url || (!read && request.method() !== "POST")) return route.abort();
      // Handle HTTP redirects explicitly to prevent re-posts to 307/308 targets.
      try {
        const fetchOnce = () => route.fetch({ maxRedirects: 0, timeout: 9000 });
        const response = read ? await fetchOnce() : await permitFormPost(flow, flow.dispatch, fetchOnce);
        if (!response) return route.abort();
        try {
          const headers = response.headers();
          flow.bot ||= headers["cf-mitigated"] === "challenge" ? "Cloudflare challenge" : null;
          const location = headers.location;
          const status = response.status();
          if (status >= 300 && status < 400 && location) {
            const target = safeUrl(location, job.site, url);
            if (!target || ([307, 308].includes(status) && !read) || await robots(target)) {
              flow.responseError = true;
              return await route.abort();
            }
            // A form document can redirect, but Chromium must not follow a chain without our checks.
            if (document) {
              target.hash = "";
              flow.redirect = target.href;
              return await route.abort();
            }
            if (!read) {
              // Redirecting an AJAX POST makes its final effect unclear. Keep the attempt single.
              return await route.fulfill({ status: 204 });
            }
          }
          if (status >= 400) flow.responseError = true;
          return await route.fulfill({ response });
        } finally { await response.dispose(); }
      } catch {
        flow.responseError = true;
        return route.abort().catch(() => {});
      }
    }
    return route.continue();
  });
  return { context, page, robots, flow };
}

const confirmation = /\b(?:thank you|thanks) (?:for (?:contacting|reaching out|your (?:message|inquiry|submission))|we (?:received|have received|got))|\b(?:message|inquiry|form) (?:was |has been )?(?:sent|submitted|received)\b|(?:^|[.!?]\s+)(?:thank you|thanks)(?=[.!]|$)/im;
const formError = /\b(?:something went wrong|submission failed|there (?:was|is) an error|unable to send|could not send|please (?:try again|correct the following))\b/i;

export async function submitOnce(page, submit, flow, before, startUrl, fields, approve) {
  const queued = () => report("queued", null, fields);
  const unconfirmed = (reason = "confirmation unavailable") => report("unconfirmed", reason, fields);
  try {
    const initial = new URL(startUrl);
    if (!await approve().catch(() => false)) return queued();
    const deadline = Date.now() + 15_000;
    let sent = false;
    flow.phase = "submit";
    await submit.click({ timeout: 3500 });
    while (Date.now() < deadline && !flow.bot && !flow.responseError && flow.dispatched !== false) {
      if (flow.redirect) {
        const target = flow.redirect;
        flow.redirect = null;
        const response = await page.goto(target, { waitUntil: "domcontentloaded", timeout: Math.max(1, deadline - Date.now()) });
        if (response?.ok() && !flow.redirect) sent = true;
      }
      const remaining = deadline - Date.now();
      if (remaining <= 0 || flow.bot || flow.responseError) break;
      const state = await Promise.race([snapshot(page).catch(() => null), delay(remaining, null, { ref: false })]);
      flow.bot ||= state && botCheck(state.html);
      if (state) {
        const current = safeUrl(page.url(), hostOf(startUrl));
        const navigated = current && (current.pathname + current.search !== initial.pathname + initial.search);
        if (navigated || (confirmation.test(state.text) && !confirmation.test(before.text))) sent = true;
        if ((state.invalid && !before.invalid) || (formError.test(state.text) && !formError.test(before.text))) flow.responseError = true;
      }
      if (!flow.bot && !flow.responseError) await delay(Math.max(0, Math.min(300, deadline - Date.now())));
    }
    await flow.pendingDispatch?.catch(() => {});
    if (flow.dispatchUncertain) return unconfirmed();
    if (!flow.dispatched) return queued();
    if (flow.bot) return unconfirmed(flow.bot);
    if (flow.responseError) return unconfirmed();
    return report(sent ? "submitted" : "unconfirmed", null, fields);
  } catch {
    await flow.pendingDispatch?.catch(() => {});
    // Even a click timeout can happen after the browser has dispatched the submission.
    return flow.dispatched || flow.dispatchUncertain ? unconfirmed() : queued();
  } finally {
    flow.phase = "fill";
  }
}

export async function runFormJob(browser, job, { approve, dispatch, logDir = LOG_DIR } = {}) {
  const initial = safeUrl(job.url, job.site);
  if (!initial) return report("blocked_policy", "outside business site");
  initial.hash = "";
  const fields = [];
  let context;
  try {
    const browserTask = await prepareBrowser(browser, job);
    ({ context } = browserTask);
    const { page, flow, robots } = browserTask;
    const openError = await openForm(page, flow, initial, robots, job.site);
    const before = await snapshot(page).catch(() => null);
    if (flow.bot) return report("blocked_captcha", flow.bot);
    if (!before) return openError || report("failed", "page error");
    const bot = botCheck(before.html);
    if (bot) return report("blocked_captcha", bot);
    if (openError) return openError;
    const result = inspect(before.html, before.text, before.forms);
    if (result.state) return result;

    const { form, fills } = result;
    const formLocator = page.locator("form").nth(form.index);
    const submitting = formLocator.locator("button, input").filter({ visible: true });
    const submitButtons = await submitting.evaluateAll((controls, index) => controls.map((el, i) =>
      el.form === document.forms[index] && el.type === "submit" && !el.matches(":disabled") ? i : -1).filter((i) => i !== -1), form.index);
    if (form.external || submitButtons.length !== 1) return report("blocked_fields", "no safe submit button");
    const submit = await submitting.nth(submitButtons[0]).elementHandle();
    const submission = await submit.evaluate((el) => ({
      action: el.hasAttribute("formaction") ? el.formAction : el.form.action,
      method: el.hasAttribute("formmethod") ? el.formMethod : el.form.method,
      target: el.hasAttribute("formtarget") ? el.formTarget : el.form.target,
    }));
    const action = safeUrl(submission.action, job.site);
    if (!action) return report("blocked_policy", "outside business site");
    if (submission.method !== "post" || !["", "_self"].includes(submission.target)) return report("blocked_fields", "no safe submit button");
    const actionBlocked = await robots(action);
    if (actionBlocked) return report("blocked_policy", actionBlocked);
    flow.phase = "fill";
    if (job.dryRun !== false) await context.setOffline(true);

    const sender = job.sender || {};
    const split = (sender.name || "").split(" ");
    const values = { ...sender, firstName: split[0], lastName: split.slice(1).join(" "),
      subject: job.subject, message: job.message };
    if (fills.some((field) => field.key !== "generalTopic" && !values[field.key])) return report("blocked_fields", "missing sender fields");
    const handles = await formLocator.locator(CONTROLS).elementHandles();
    for (const field of fills) {
      const current = await snapshot(page);
      if (flow.bot) return report("blocked_captcha", flow.bot, fields);
      const check = inspect(current.html, current.text, current.forms);
      if (check.state) return { ...check, fields };
      const candidate = check.fills.find((f) => f.index === field.index);
      const handle = handles[field.index];
      if (check.form.index !== form.index || candidate?.key !== field.key || candidate?.name !== field.name || candidate.optionIndex !== field.optionIndex ||
          !handle || !await handle.isVisible() || !await handle.isEnabled()) return report("blocked_fields", "form changed", fields);
      if (field.key === "generalTopic") await handle.selectOption({ index: field.optionIndex });
      else await handle.fill(values[field.key]);
      fields.push(fieldName(field));
    }
    const after = await snapshot(page);
    if (flow.bot) return report("blocked_captcha", flow.bot, fields);
    const finalCheck = inspect(after.html, after.text, after.forms);
    if (finalCheck.state) return { ...finalCheck, fields };
    if (finalCheck.form.index !== form.index || finalCheck.form.html !== form.html) {
      return report("blocked_fields", "form changed", fields);
    }
    const expectations = fills.map((f) => ({ index: f.index, key: f.key, option: f.optionIndex, value: values[f.key] }));
    const ready = await formLocator.evaluate((el, { selectors, expectations }) => {
      const fields = el.querySelectorAll(selectors);
      return Array.from(el.elements).every((field) => !field.willValidate || field.validity.valid) &&
        expectations.every(({ index, key, option, value }) => {
          const field = fields[index];
          if (key === "generalTopic") return field?.selectedIndex === option;
          return field?.value === value;
        });
    }, { selectors: CONTROLS, expectations });
    if (!ready) {
      return report("blocked_fields", "unsupported required fields", fields);
    }
    if (job.dryRun !== false) {
      try { await saveScreenshot(formLocator, job.id, "dry-run", logDir); }
      catch { return report("failed", "screenshot failed", fields); }
      return report("dry_run", null, fields);
    }

    await submit.click({ trial: true });
    if (flow.bot) return report("blocked_captcha", flow.bot, fields);
    const platform = platforms.find(([, pattern]) => pattern.test(before.html))?.[0] || null;
    const details = { id: job.id, claimToken: job.claimToken, host: job.site, platform };
    flow.dispatch = () => dispatch(details);
    const outcome = await submitOnce(page, submit, flow, after, page.url(), fields, () => approve(details));
    if (outcome.state === "submitted" || outcome.state === "unconfirmed") {
      try { await saveScreenshot(page, job.id, outcome.state, logDir); }
      catch { console.error("Form " + job.id + " confirmation screenshot failed"); }
    }
    return outcome;
  } catch {
    return report("failed", "page error", fields);
  } finally {
    await context?.close().catch(() => {});
  }
}

async function start(once) {
  const file = process.env.FORMS_BOARD_URL_FILE;
  if (!file) throw new Error("Set FORMS_BOARD_URL_FILE to the signed board URL file.");
  let base = (await readFile(file, "utf8")).trim().replace(/\/$/, "");
  if (!BOARD.test(base)) throw new Error("The forms board URL is invalid.");
  const token = (process.env.FORMS_AGENT_TOKEN ||
    (process.env.FORMS_AGENT_TOKEN_FILE ? await readFile(process.env.FORMS_AGENT_TOKEN_FILE, "utf8") : "")).trim();
  if (!token || /\s/.test(token)) throw new Error("Set FORMS_AGENT_TOKEN or FORMS_AGENT_TOKEN_FILE.");
  const call = async (path, payload = {}) => fetch(base + "/forms/" + path, {
    method: "POST", headers: { "Content-Type": "application/json", Authorization: "Bearer " + token },
    body: JSON.stringify(payload), redirect: "error", signal: AbortSignal.timeout(10_000),
  });
  const chromium = loadChrome();
  let browser;
  do {
    try {
      if (!browser?.isConnected()) browser = await chromium.launch({ channel: "chrome" });
      const response = await call("claim");
      if (!response.ok) throw new Error("Form claim rejected.");
      const { job, fresh } = await response.json();
      if (typeof fresh === "string" && BOARD.test(fresh)) {
        base = fresh;
        await writeFile(file, fresh + "\n").catch(() => console.error("Could not save the refreshed forms board link."));
      }
      if (job) {
        const check = async (path, data) => {
          const response = await call(path, data);
          if (response.status !== 409 && !response.ok) throw new Error("Form authorization failed.");
          return response.ok;
        };
        const result = await runFormJob(browser, job, {
          approve: (data) => check("approve", data),
          dispatch: (data) => check("dispatch", data),
        });
        if (result) {
          let accepted = false;
          for (let retry = 0; retry < 3 && !accepted; retry++) {
            if (retry) await delay(2000);
            accepted = (await call("report", { id: job.id, claimToken: job.claimToken, ...result }).catch(() => null))?.ok;
          }
          if (!accepted) throw new Error("Form report rejected.");
        }
        const line = [new Date().toISOString(), "form", job.id, result?.state || "deferred", result?.reason, result?.fields.join(", ")].filter(Boolean).join(" ");
        console.log(line);
        try {
          await mkdir(LOG_DIR, { recursive: true });
          await appendFile(join(LOG_DIR, "forms-pc.log"), line + "\n");
        } catch {
          console.error("Could not write the local forms log.");
        }
      }
    } catch {
      console.error("Form helper could not complete this poll.");
      if (once) process.exitCode = 1;
    }
    if (!once) await delay(120_000);
  } while (!once);
  await browser?.close().catch(() => {});
}

async function main() {
  const args = process.argv.slice(2);
  if (args[0] === "--fixture" && args.length === 2) {
    console.log(JSON.stringify(fixtureVerdict(await readFile(args[1], "utf8"))));
  } else if (!args.length || args.length === 1 && args[0] === "--once") {
    await start(args.includes("--once"));
  } else {
    throw new Error("Use --once or --fixture <file>.");
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch(() => {
    console.error("Form helper could not start. Check its arguments and configuration.");
    process.exitCode = 1;
  });
}

