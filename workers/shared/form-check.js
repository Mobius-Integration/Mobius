// Pure checks shared by the fixture runner and the Chrome helper.
const entities = { amp: "&", apos: "'", quot: '"', nbsp: " ", lt: "<", gt: ">", rsquo: "’", plus: "+" };
const decode = (s) => s.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (entity, key) => {
  if (key[0] !== "#") return entities[key.toLowerCase()] ?? entity;
  const n = /^#x/i.test(key) ? parseInt(key.slice(2), 16) : Number(key.slice(1));
  return n > 0 && n <= 0x10ffff ? String.fromCodePoint(n) : entity;
});
const rawTags = /<(script|style|template|noscript)\b[^>]*>[\s\S]*?<\/\1\s*>/gi;
export const visibleText = (html) => decode(String(html || "").replace(/<!--[\s\S]*?-->|<[^>]+>/g, " ")).replace(/\s+/g, " ").trim();
const words = (s) => s.replace(/([a-z])([A-Z])/g, "$1 $2").toLowerCase().replace(/[\W_]+/g, " ").trim();

const BOT_CHECKS = [
  ["reCAPTCHA", /recaptcha/i],
  ["hCaptcha", /h[-_ ]?captcha/i],
  ["Cloudflare Turnstile", /cf[-_ ]turnstile|challenges\.cloudflare\.com|turnstile\.render/i],
  ["Friendly Captcha", /friendly[-_ ]?captcha|frc-captcha|frc-widget|frcapi\.com/i],
  ["Wix CAPTCHA", /wix[-_ .]?(?:captcha|human[-_ ]?verification)|wix[\s\S]{0,120}captcha/i],
  ["Squarespace CAPTCHA", /(?:squarespace|sqs)[-_ .]?(?:captcha|human[-_ ]?verification)|sqs[\s\S]{0,120}captcha/i],
  ["Gravity Forms CAPTCHA", /(?:gravityforms|gravity[-_ ]forms|gfield|gform|gf)[-_ /][\w /-]*captcha/i],
  ["WPForms CAPTCHA", /wpforms[\w /-]*captcha/i],
  ["Contact Form 7 CAPTCHA", /(?:contact-form-7|wpcf7|cf7)[\w /-]*captcha|really-simple-captcha|captchac|captchar/i],
  ["Cloudflare challenge", /cf[-_]chl|_cf_chl_opt|\/cdn-cgi\/challenge-platform|checking your browser|just a moment\s*(?:…|\.{3})|enable javascript and cookies to continue|attention required[^<]{0,30}cloudflare|sorry, you have been blocked/i],
  ["Math challenge", /\b\d+\s*[+×÷−*]\s*\d+\b|\b\d+\s+(?:-|\/)\s+\d+\b|\b\d+\s*[-/]\s*\d+\s*[=?]|\bwhat\s+is\s+\d+\s*(?:[+\-×÷−*/]|plus|minus|times)\s*\d+|\b(?:solve|answer|security|verification|simple)\b.{0,35}\b(?:math|arithmetic|equation)\b|math[-_ ]?(?:quiz|challenge|question|captcha)/i],
  ["Robot verification", /\b(?:i\s*(?:['’]\s*m|am)|you are)\s+not\s+a\s+robot\b|\b(?:verify|prove|confirm)\s+(?:that\s+)?(?:you(?:['’]re| are)\s+)?(?:a\s+)?human\b|\bhuman verification\b/i],
  ["CAPTCHA or verification challenge", /captcha|data-sitekey|anti[-_ ]?bot|bot[-_ ]?(?:check|protection|verification)|geetest|arkoselabs|funcaptcha|security[-_ ]?(?:check|question|challenge)|(?:enter|type)\s+(?:the\s+)?(?:characters|code)\s+(?:shown|in the image)/i],
];

export const BOT_CHECK_NAMES = BOT_CHECKS.map(([name]) => name);
export const reportableFieldName = (name) => typeof name === "string" && /^[\p{L}\p{N}][\p{L}\p{N}_.: \-[\]]{0,99}$/u.test(name);
export const FORM_BLOCK_REASONS = [
  "outside business site", "robots disallows path", "robots unavailable", "Page restricts solicitations or commercial inquiries",
  "booking", "reservation", "quote", "intake", "careers", "newsletter", "login", "payment", "other",
  "ambiguous form", "unsupported required fields", "missing sender fields", "form changed", "no safe submit button",
  "page error", "form error", "helper interrupted", "confirmation unavailable", "screenshot failed", "draft disallowed",
];

export function botCheck(html) {
  const raw = decode(String(html || ""));
  const candidate = raw + "\n" + visibleText(raw);
  return BOT_CHECKS.find(([, pattern]) => pattern.test(candidate))?.[0] ?? null;
}

const barred = "(?:unsolicited|solicitation|sales|marketing|vendors?|advertis(?:ing|ers?)|promotional|pitches|seo (?:offers|services))";
const prohibited = new RegExp("\\b(?:no|not (?:intended |to be used |available )?for|never for|(?:do not|don't|does not|won't) (?:accept|allow|respond to|welcome|use.{0,35}for)|please (?:do not|don't) (?:send|contact us (?:with|for)|use.{0,35}for))\\s+(?:(?:any|business|commercial|third[- ]party|new|external)\\s+){0,3}" + barred, "i");

export function policyBlock(pageText) {
  const s = visibleText(pageText).replace(/[’‘]/g, "'");
  return prohibited.test(s) ||
    /\b(?:solicitations?|sales (?:pitches?|inquiries)|marketing (?:inquiries|messages)|vendor (?:inquiries|requests|proposals))\b.{0,35}\b(?:prohibited|not (?:accepted|welcome|permitted|allowed|considered)|will be ignored)\b|\b(?:customers?|existing clients?|patients?|support) (?:inquiries )?only\b|\b(?:only for|exclusively for) (?:customer support|current patients|existing clients)\b|\b(?:no|do not accept) (?:cold calls|business pitches|third[- ]party offers)\b|\b(?:do not|don't) (?:accept|welcome).{0,25}\b(?:from vendors|sales pitches|solicitations)\b/i.test(s)
    ? "Page restricts solicitations or commercial inquiries" : null;
}

const controlTags = new Set(["input", "textarea", "select", "button"]);
const voidTags = new Set("area base br col embed hr img input link meta param source track wbr".split(" "));
const honeypot = /\b(?:honey\s*pot|hpot|hp|trap|anti\s*spam|spam\s*trap|leave (?:this |the )?(?:field )?(?:blank|empty)|do not fill|don t fill|fax(?: number)?)\b/i;
const hidden = (a) => "hidden" in a || "inert" in a || a["aria-hidden"] === "true" ||
  /(?:^|[;\s])(?:display\s*:\s*none|visibility\s*:\s*(?:hidden|collapse)|opacity\s*:\s*0(?:[;\s!]|$))/i.test(a.style || "") ||
  /\b(?:left|top)\s*:\s*-(?:\d{3,})(?:px|rem|em)\b|\bclip-path\s*:\s*inset\(\s*50%/i.test(a.style || "") ||
  /(?:^|\s)(?:hidden|sr-only|visually-hidden|screen-reader-text|d-none|offscreen)(?:\s|$)/i.test(a.class || "");

function attributes(tag) {
  const attrs = Object.create(null);
  for (const m of tag.matchAll(/([^\s"'<>/=]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>\x60]+)))?/g)) {
    attrs[m[1].toLowerCase()] ??= decode(m[2] ?? m[3] ?? m[4] ?? "");
  }
  return attrs;
}

// Read native controls and their labels, including labels wrapped around a control.
function controls(html) {
  const stack = [], fields = [], labels = new Map();
  const clean = html.replace(rawTags, "").replace(/<!--[\s\S]*?-->/g, "");
  for (const m of clean.matchAll(/<\/?([a-z][\w:-]*)\b(?:[^"'<>]|"[^"]*"|'[^']*')*>|[^<]+/gi)) {
    const tag = m[1]?.toLowerCase();
    if (!tag) {
      for (const node of stack) if (node.tag === "label" || node.tag === "option") node.text += " " + m[0];
      continue;
    }
    if (m[0][1] === "/") {
      const end = stack.findLastIndex((node) => node.tag === tag);
      if (end !== -1) stack.length = end;
      continue;
    }
    const a = attributes(m[0].slice(tag.length + 1, -1));
    const node = { tag, a, text: "", skip: hidden(a) || honeypot.test(words([a.class, a.id, a.name].filter(Boolean).join(" "))) ||
      (["fieldset", "optgroup"].includes(tag) && "disabled" in a) || stack.some((parent) => parent.skip) };
    if (tag === "option") {
      if (stack.at(-1)?.tag === "option") stack.pop();
      const select = stack.findLast((parent) => parent.tag === "select");
      if (select) (select.options ??= []).push(node);
    }
    if (tag === "label" && a.for) labels.set(a.for, node);
    if (controlTags.has(tag)) {
      node.label = stack.findLast((parent) => parent.tag === "label");
      fields.push(node);
    }
    if (!voidTags.has(tag)) stack.push(node);
  }
  return fields.map((f, index) => {
    const label = labels.get(f.a.id)?.text || f.label?.text;
    const identity = words(decode([f.a["aria-label"], label, f.a.placeholder, f.a.autocomplete, f.a.name, f.a.id].filter(Boolean).join(" ")));
    const type = (f.a.type || (f.tag === "button" ? "submit" : "text")).toLowerCase();
    const required = "required" in f.a || f.a["aria-required"] === "true" || /\*\s*$|\b(?:is )?required\b/i.test(label || "");
    const name = f.a.name || f.a.id || visibleText(label || f.a["aria-label"] || "") || "field " + (index + 1);
    const prompt = words(decode(label || f.a["aria-label"] || f.a.title || ""));
    return { ...f, index, identity, prompt, type, required, name, skip: f.skip || type === "hidden" || "disabled" in f.a || honeypot.test(identity) };
  });
}

const intake = /\b(?:patient|insurance|date of birth|birth date|dob|birthdate|appointments?|symptoms?|medical history|health history|medications?|diagnosis|treatment history|health information)\b/;
const kinds = [
  ["intake", /\b(?:patient intake|medical history|insurance information|request an appointment|appointment request|book an appointment)\b/],
  ["reservation", /\b(?:reservations?|reserve (?:a |your )?(?:table|room|seat)|party size|number of guests)\b/],
  ["booking", /\b(?:booking|book (?:now|online|a session|a visit|a service|a call|a consultation)|schedule (?:a |your )?(?:visit|session|consultation|service|call)|preferred (?:date|time))\b/],
  ["quote", /\b(?:quotes?|estimates?|project budget|request (?:pricing|a proposal)|service request|request (?:a |our )?service)\b/],
  ["careers", /\b(?:careers?|job (?:application|opening)|apply (?:now|for a job)|employment|resume|cv)\b/],
  ["newsletter", /\b(?:newsletters?|subscribe|mailing list|email updates|join our list)\b/],
  ["login", /\b(?:log ?in|sign ?in|password|create (?:an |your )?account|username)\b/],
  ["payment", /\b(?:payment|billing|checkout|credit card|card number|payment amount|invoice|donate)\b/],
];
const contact = /\b(?:contact(?: us| form)?|general (?:contact|inquiries|enquiries|questions)|get in touch|send (?:us )?a message)\b/;
const medical = /\b(?:medical|dental|dentist|clinic|hospital|healthcare|physician|orthodontics|chiropractic)\b/;

export function classifyForm(formHtml, pageText = "") {
  const allFields = controls(formHtml);
  const fields = allFields.filter((f) => !f.skip);
  const formText = words(visibleText(formHtml.replace(rawTags, "").replace(/<option\b[^>]*>[\s\S]*?(?=<\/?(?:option|optgroup|select)\b)/gi, "")));
  const formTag = formHtml.match(/<form\b((?:[^"'<>]|"[^"]*"|'[^']*')*)>/i)?.[1] || "";
  const formAttrs = attributes(formTag);
  const formIdentity = words([formAttrs.id, formAttrs.class, formAttrs["aria-label"], formAttrs.title].filter(Boolean).join(" "));
  const page = words(visibleText(pageText));
  if (allFields.some((f) => !["submit", "button", "reset"].includes(f.type) &&
      intake.test(f.identity + " " + words((f.options || []).map((option) => option.text).join(" "))))) {
    return { kind: "intake", reason: "Patient, medical or appointment field" };
  }
  const purpose = [formAttrs.action && formAttrs.action.split("?")[0], formIdentity, formText, ...fields.map((f) => f.identity)].filter(Boolean).join(" ");
  const purposeWords = words(purpose);
  for (const [kind, pattern] of kinds) {
    if (pattern.test(purposeWords)) return { kind, reason: "Form indicates " + kind };
  }
  const mapped = mapFields(formHtml).fills;
  const hasMessage = mapped.some((f) => f.key === "message");
  const hasIdentity = mapped.some((f) => ["email", "name", "firstName", "lastName", "phone"].includes(f.key)) ||
    fields.some((f) => f.type === "tel" || /\bphone\b/.test(f.identity));
  const explicitContact = contact.test(formIdentity + " " + formText);
  const pagePurpose = kinds.find(([, pattern]) => pattern.test(page));
  if (pagePurpose && !/\bgeneral (?:contact|inquiries|enquiries|questions)\b/.test(formIdentity + " " + formText)) return { kind: pagePurpose[0], reason: "Page indicates a specialized form" };
  if (hasMessage && hasIdentity && (explicitContact || contact.test(page) || !medical.test(page))) {
    return { kind: "contact", reason: "General contact fields" };
  }
  return { kind: "other", reason: "Form is not clearly for general contact" };
}

function fieldKey({ tag, type, identity }) {
  if (type === "email" || /\be ?mail(?: address)?\b/.test(identity)) return "email";
  if (type === "tel" || /\b(?:phone|telephone|mobile|tel)\b/.test(identity)) return "phone";
  if (type === "url" || /\b(?:web ?site|web ?page|site url)\b/.test(identity)) return "website";
  if (/\b(?:company|business|organization|organisation)\b/.test(identity)) return "company";
  if (/\b(?:first|given|forename|fname)\b/.test(identity)) return "firstName";
  if (/\b(?:last|family|surname|lname)\b/.test(identity)) return "lastName";
  if (/\b(?:full ?name|name)\b/.test(identity)) return "name";
  if (/\b(?:subject|topic)\b/.test(identity)) return "subject";
  if (/\b(?:message|comments?|inquiry|enquiry|questions?)\b/.test(identity) ||
      (tag === "textarea" && /\b(?:how can we help|what can we help you with)\b/.test(identity))) return "message";
  return null;
}

export function mapFields(formHtml) {
  const fills = [], blockers = [];
  for (const f of controls(formHtml)) {
    if (f.skip || ["submit", "reset", "button", "image"].includes(f.type)) continue;
    const key = fieldKey(f);
    const freeText = f.tag === "textarea" || (f.tag === "input" && ["text", "email", "tel", "url", "search"].includes(f.type));
    const contactConsent = f.type === "checkbox" &&
      /^(?:yes )?(?:(?:i )?(?:agree|consent) to be contacted|(?:i )?give (?:you )?permission to contact me|you (?:may|can) contact me)(?: by email)?(?: (?:about|regarding) (?:my|this) (?:message|inquiry|enquiry|request))?(?: required)?$/.test(f.prompt);
    const unsupported = /\b(?:price|budget|requested service|service requested|preferred|confirmation code|password|postal|zip|street address|project details|project description|company size|business type|industry|number of employees|personal email|home phone|personal phone|pet name|child name|emergency contact)\b/.test(f.identity) || intake.test(f.identity);
    const generalTopic = f.tag === "select" && key === "subject" ? f.options?.findIndex((option) =>
      !option.skip && !("disabled" in option.a) && option.a.value !== "" &&
      /^(?:general (?:contact|inquir(?:y|ies)|enquir(?:y|ies)|questions?)|general)$/.test(words(decode(option.text)))) : -1;
    if (!unsupported && generalTopic >= 0) {
      fills.push({ name: f.name, index: f.index, key: "generalTopic", optionIndex: generalTopic });
    } else if (!unsupported && !("readonly" in f.a) && freeText && key && (key !== "phone" || f.required)) {
      fills.push({ name: f.name, index: f.index, key });
    } else if (!("readonly" in f.a) && f.required && contactConsent) {
      fills.push({ name: f.name, index: f.index, key: "contactConsent" });
    } else if (f.required || (f.type === "checkbox" && "checked" in f.a && !contactConsent)) blockers.push(f.name);
  }
  return { fills, blockers };
}

