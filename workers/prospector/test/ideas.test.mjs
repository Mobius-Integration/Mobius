import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { buildIdeasContext, ideasInput, ideasOk, ideasPrompt, IDEAS_SCHEMA } from "../src/ideas.js";
import { composeDraft, processReplies } from "../src/replykit.js";
import { doneStudioTurn, failStudioTurn, fallbackStudioTurns, nextStudioTurn } from "../src/studio-turns.js";

const good = {
  ideas: [
    { title: "Make color booking easier", what: "When someone asks about color, you can send the right booking options and a prep note automatically.", package_id: "sprint" },
    { title: "Collect prep details once", what: "You can send a prep form after a keratin booking and put the answers next to the appointment.", package_id: "custom" },
    { title: "Bring regulars back", what: "You can send a friendly nudge with a booking link when someone is due for another haircut.", package_id: "sprint" },
  ],
};
const body = (what) => ({ ideas: [{ ...good.ideas[0], what }, ...good.ideas.slice(1)] });
const ctx = { name: "Salon Allure", category: "salon", tools: ["Vagaro"], reply: "Yes please!" };

test("ideas validator accepts and cleans strict JSON with three grounded ideas", () => {
  const marked = { ideas: [{ ...good.ideas[0], title: "**Make color booking easier**" }, ...good.ideas.slice(1)] };
  assert.deepEqual(ideasOk("\x60\x60\x60json\n" + JSON.stringify(marked) + "\n\x60\x60\x60", ctx), good.ideas);
  assert.equal(IDEAS_SCHEMA.additionalProperties, false);
  assert.equal(IDEAS_SCHEMA.properties.ideas.items.additionalProperties, false);
  const named = body("You can send a Vagaro booking option once someone asks about color.");
  assert.ok(ideasOk(named, ctx));
  assert.ok(ideasOk(named, { tools: [], reply: "Yes, we use Vagaro." }));
  assert.equal(ideasOk(named, { tools: [], reply: "Yes." }), null);
});

test("ideas validator rejects fabricated prices, packages, tools and results", () => {
  for (const what of [
    "You can have this setup at your salon for only $299.",
    "You can use Calendly to send the right booking options to your customers.",
    "You can collect the styling details your customer enters using BookingGenius.",
    "Use ScheduleMagic to send your regulars a reminder after a quiet spell.",
    "You can save 25% of your time with automatic booking reminders.",
    "You can get 12 more bookings each week using automatic reminders.",
    "You can reuse a reminder we built for our clients.",
    "You can solve the legal compliance issue with your current booking tool.",
    "You can send a testimonial from a local stylist after each booking.",
    "You can use https://example.test/contact to send a prep form to your customer.",
    "You can send your draft to booking@example.test after each appointment.",
    "You can include [booking choices] when customers ask about color.",
  ]) assert.equal(ideasOk(body(what), ctx), null, what);
  for (const package_id of ["unknown", "checkup"]) {
    assert.equal(ideasOk({ ideas: [{ ...good.ideas[0], package_id }, ...good.ideas.slice(1)] }, ctx), null);
  }
});

test("ideas validator rejects the wrong count, fields, length, repeated titles and patient records", () => {
  for (const ideas of [
    good.ideas.slice(1),
    [...good.ideas, good.ideas[0]],
    [{ ...good.ideas[0], title: "Booking" }, ...good.ideas.slice(1)],
    [{ ...good.ideas[0], what: "Send reminders." }, ...good.ideas.slice(1)],
    [{ ...good.ideas[0], extra: "surprise" }, ...good.ideas.slice(1)],
    [{ ...good.ideas[0], title: "*Bring regulars back*" }, ...good.ideas.slice(1)],
  ]) assert.equal(ideasOk({ ideas }, ctx), null);
  const records = body("You can move patient records into your scheduling tool after an appointment.");
  for (const category of ["dental-medical", "chiro", "therapy", "medical"]) {
    assert.equal(ideasOk(records, { category }), null);
  }
});

test("ideas validator rejects moving symptoms and other health details for a dentist", () => {
  const dentist = { category: "dentist" };
  for (const what of [
    "You can copy each patient's symptoms into a spreadsheet after they book.",
    "You can email diagnoses to your front desk after each visit.",
    "You can copy each patient’s medications into the scheduling tool.",
    "You can forward clinical notes to your team after each appointment.",
  ]) assert.equal(ideasOk(body(what), dentist), null, what);
  assert.ok(ideasOk(body("You can send patients a reminder when they book their next appointment."), dentist));
});

test("ideas validator rejects numeric result claims with qualifiers", () => {
  for (const result of ["30 new bookings", "30 more bookings", "30 extra bookings", "30 additional confirmed bookings"]) {
    const what = `You can get ${result} each month with automatic reminders.`;
    assert.equal(ideasOk(body(what), ctx), null, what);
  }
  assert.equal(ideasOk(body("You can send a prep reminder 2 days before bookings for color."), ctx), null);
});

test("ideas validator rejects broad patient health details for medical categories", () => {
  for (const what of [
    "You can email each patient's blood pressure to your front desk after every visit.",
    "You can send heart rate and weight readings to your team after each appointment.",
    "You can copy glucose and lab results into the scheduling tool after visits.",
    "You can forward x-rays and scans to your front desk when patients check in.",
    "You can text vitals and treatment notes to the hygienist before each cleaning.",
    "You can save allergies and health history into the booking tool automatically.",
    "You can share insurance details and measurements with your team after booking.",
  ]) for (const category of ["dentist", "chiro", "medical"]) assert.equal(ideasOk(body(what), { category }), null, category + ": " + what);
  assert.ok(ideasOk(body("You can send patients a friendly reminder when it's time to book their cleaning."), { category: "dentist" }));
  assert.ok(ideasOk(body("You can send a gentle check-in with a booking link when a member's weights class fills up."), ctx));
});

test("ideas validator rejects any digit, counted gains and growth promises", () => {
  for (const what of [
    "You can send a reminder 24 hours before each color appointment.",
    "You can get thirty happy customers each month with friendly reminders.",
    "You can get 30 happy customers each month with friendly reminders.",
    "You can welcome dozens of new clients through your booking tool every week.",
    "You can bring in twenty more bookings with a friendly nudge to regulars.",
    "You can double your bookings by nudging regulars when they're due again.",
    "You can boost your revenue with a friendly nudge whenever a regular is due.",
    "You can increase sales by sending a friendly note after each appointment.",
  ]) assert.equal(ideasOk(body(what), ctx), null, what);
  assert.equal(ideasOk({ ideas: [{ ...good.ideas[0], title: "Book in 3 clicks" }, ...good.ideas.slice(1)] }, ctx), null);
  assert.ok(ideasOk(body("You can welcome new clients with a friendly prep note once they book color."), ctx));
});

test("idea drafts group packages, include the last open Saturday and omit the promise", () => {
  const text = composeDraft({ first: "Ana", name: "Salon Allure", intent: "yes", busywork: true, ideas: good.ideas, saturdays: [" Dec 12 ", "Dec 19"] });
  assert.match(text, /^Hi Ana,\n\nThanks for the yes! Here are three ideas for Salon Allure:/);
  assert.match(text, /1\. Make color booking easier:/);
  assert.match(text, /2\. Collect prep details once:/);
  assert.match(text, /3\. Bring regulars back:/);
  assert.match(text, /- 48-Hour Automation Sprint: \$997 one-time, live 48 hours after you give us access \(idea 1 and 3\)/);
  assert.equal(text.match(/\$997/g).length, 1);
  assert.match(text, /- Custom Tools & AI: a fixed quote after a free scoping call \(idea 2\)/);
  assert.match(text, /I have Saturday Dec 19 open for one build, if one of these clicks\./);
  assert.match(text, /Which one would save you the most time\?/);
  assert.match(text, /And which booking or scheduling tool do you use, if any\?/);
  assert.doesNotMatch(text, /within one business day|Dec 12/);
});

test("idea drafts use the existing call and question wording and skip known booking tools", () => {
  const opts = { name: "Salon Allure", busywork: true, ideas: good.ideas, hasBookingTool: true };
  const other = composeDraft({ ...opts, intent: "other" });
  assert.match(other, /Which one would save you the most time\?/);
  assert.doesNotMatch(other, /which booking or scheduling tool|Saturday/);
  const call = composeDraft({ ...opts, intent: "call" });
  assert.match(call, /^Hi there,\n\nThanks, happy to talk\. What day and time work for you this week\? Ten minutes is plenty to start\.\n\nIn the meantime, here are three ideas for Salon Allure:\n\n1\. /);
  assert.equal(call.match(/Ten minutes is plenty/g).length, 1);
  assert.doesNotMatch(call, /Thanks for the yes/);
  assert.doesNotMatch(call, /within one business day|Which one would/);
  const question = composeDraft({ ...opts, intent: "question", answer: "We can work with what you already use." });
  assert.match(question, /Thanks for writing back\. We can work with what you already use\.\n\nHere are the three ideas for Salon Allure I mentioned:\n\n1\. /);
  assert.doesNotMatch(question, /Thanks for the yes|happy to talk/);
  assert.match(other, /^Hi there,\n\nThanks for the yes! Here are three ideas for Salon Allure:/);
  assert.doesNotMatch(question, /within one business day/);
  assert.match(composeDraft({ ...opts, intent: "question" }), /Good question\. I'd rather give you a proper answer/);
  const withPackages = (ids) => composeDraft({ ...opts, intent: "yes", ideas: good.ideas.map((idea, i) => ({ ...idea, package_id: ids[i] })) });
  assert.match(withPackages(["tuneup", "launch", "partner"]), /Tune-Up: from \$497 for a fix plan, or from \$997 done for you \(idea 1\).*\n.*from \$1,497 \(idea 2\).*\n.*\$297 a month, month to month \(idea 3\)/);
  assert.match(withPackages(["partner-plus", "sprint", "sprint"]), /\$597 a month, month to month \(idea 1\)/);
});

test("ideas context excludes the signature and footer, and respects robots.txt", async () => {
  const urls = [];
  const fetchImpl = async (url) => {
    urls.push(url);
    return new Response("User-agent: *\nDisallow: /");
  };
  const data = { ...ctx, city: "Tampa", website: "https://salon.example.test", booking: "Vagaro" };
  const signature = "We saw your haircuts.\r\n\r\nMario Barillas\r\nFounder\r\nSample Street address";
  const footer = "We saw your haircuts.\n\nReply STOP to unsubscribe.\nSample Street address";
  const address = "We saw your haircuts.\n\n100 Sample Street address\nUnsubscribe here.";
  for (const first_email of [signature, footer, address]) {
    const context = await buildIdeasContext({ ...data, first_email }, { fetchImpl });
    const prompt = ideasPrompt(context);
    assert.match(prompt, /We saw your haircuts/);
    assert.match(prompt, /Tampa|Vagaro/);
    assert.doesNotMatch(prompt, /Mario Barillas|Sample Street address|unsubscribe/);
    assert.equal(context.homepage, "");
    assert.equal(context.hasBookingTool, true);
    assert.deepEqual(ideasInput(prompt).ctx, context);
  }
  assert.deepEqual(urls, Array(3).fill("https://salon.example.test/robots.txt"));
});

test("ideas context checks robots.txt on the exact homepage and redirect origins", async () => {
  const http = "http://www.salon.example.test";
  const www = "https://www.salon.example.test";
  const apex = "https://salon.example.test";
  const allowed = new Response(null, { status: 404 });
  const blocked = () => new Response("User-agent: *\nDisallow: /");
  const redirect = (origin) => new Response(null, { status: 302, headers: { Location: `${origin}/welcome` } });
  const cases = [
    [www, [[`${www}/robots.txt`, blocked()]], ""],
    [
      apex, [
        [`${apex}/robots.txt`, allowed], [`${apex}/`, redirect(www)],
        [`${www}/robots.txt`, blocked()],
      ], "",
    ],
    [
      http, [
        [`${http}/robots.txt`, allowed], [`${http}/`, redirect(www)],
        [`${www}/robots.txt`, blocked()],
      ], "",
    ],
    [
      apex, [
        [`${apex}/robots.txt`, allowed], [`${apex}/`, redirect(www)],
        [`${www}/robots.txt`, allowed],
        [`${www}/welcome`, new Response("<p>Color and keratin</p>", { headers: { "Content-Type": "text/html" } })],
      ], "Color and keratin",
    ],
  ];
  for (const [website, steps, homepage] of cases) {
    const urls = [];
    const fetchImpl = async (url) => {
      urls.push(url);
      return steps.find(([expected]) => expected === url)?.[1]
        ?? new Response("Unexpected page", { headers: { "Content-Type": "text/html" } });
    };
    const context = await buildIdeasContext({ ...ctx, website }, { fetchImpl });
    assert.deepEqual(urls, steps.map(([url]) => url));
    assert.equal(context.homepage, homepage);
  }
});

test("ideas context reads only visible, bounded homepage text and detects booking embeds", async () => {
  const fetchImpl = async (url, init) => {
    assert.match(init.headers["User-Agent"], /MobiusProspector/);
    assert.ok(init.signal instanceof AbortSignal);
    if (url.endsWith("/robots.txt")) return new Response("", { status: 404 });
    assert.equal(url, "https://salon.example.test/");
    return new Response('<script src="https://www.glossgenius.com/embed">script text with Calendly</script><style>style text</style>'
      + "<!-- comment text --><p>Color &amp; keratin</p>" + "x".repeat(405 * 1024) + '<a href="https://vagaro.com">Book</a>',
    { headers: { "Content-Type": "text/html" } });
  };
  const context = await buildIdeasContext({ ...ctx, website: "salon.example.test/services" }, { fetchImpl });
  assert.match(context.homepage, /^Color & keratin/);
  assert.doesNotMatch(context.homepage, /script text|style text|comment text/);
  assert.equal(context.homepage.length, 3000);
  assert.deepEqual(context.tools, ["GlossGenius"]);
  assert.equal(context.hasBookingTool, true);
});

test("ideas context excludes hidden content and only matches tool names in visible text", async () => {
  const site = { ...ctx, website: "https://salon.example.test" };
  const hidden = '<section hidden="until-found"><section>Booksy</section><p>Fresha</p></section>'
    + '<div hidden>Mailchimp</div>'
    + '<div aria-hidden="true">Calendly</div><p style="display: none !important">Jobber</p>'
    + '<div style="visibility: hidden">Jane App</div><script>/* Vagaro and Square Appointments */</script>'
    + '<p data-tool="Acuity">Color and keratin</p>';
  const contextFor = (html) => buildIdeasContext(site, {
    fetchImpl: async (url) => url.endsWith("/robots.txt")
      ? new Response(null, { status: 404 }) : new Response(html, { headers: { "Content-Type": "text/html" } }),
  });
  const context = await contextFor(hidden);
  assert.equal(context.homepage, "Color and keratin");
  assert.deepEqual(context.tools, []);
  assert.equal(context.hasBookingTool, false);

  const withTools = await contextFor(hidden + '<p>Book with Setmore</p><script src="https://glossgenius.com/embed"></script>');
  assert.deepEqual(withTools.tools, ["GlossGenius", "Setmore"]);
  assert.equal(withTools.hasBookingTool, true);

  const square = await contextFor(hidden + '<iframe src="https://square.site/book/salon">Resy</iframe>');
  assert.deepEqual(square.tools, ["Square"]);
  assert.equal(square.hasBookingTool, true);
});

test("hidden elements end at their own close or implicit end so the next visible paragraph survives", async () => {
  const site = { ...ctx, website: "https://salon.example.test" };
  const contextFor = (html) => buildIdeasContext(site, {
    fetchImpl: async (url) => url.endsWith("/robots.txt")
      ? new Response(null, { status: 404 }) : new Response(html, { headers: { "Content-Type": "text/html" } }),
  });
  assert.equal((await contextFor("<p hidden>Booksy<p>Color and keratin")).homepage, "Color and keratin");
  assert.deepEqual((await contextFor("<p hidden>Booksy<p>Color and keratin")).tools, []);
  assert.equal((await contextFor("<p hidden>Booksy<div>Color and keratin</div>")).homepage, "Color and keratin");
  assert.equal((await contextFor("<ul><li hidden>Booksy<li>Balayage</ul>")).homepage, "Balayage");
  assert.equal((await contextFor("<div hidden><p>Booksy<p>Fresha</div><p>Color and keratin</p>")).homepage, "Color and keratin");
  assert.equal((await contextFor("<div hidden><div>Booksy</div>Fresha</div><p>Color</p>")).homepage, "Color");
});

test("ideas validator rejects claims about who we serve and any health advice", () => {
  for (const what of [
    "We serve hundreds of Tampa Bay businesses with this same workflow for booking color.",
    "We've helped many local salons send a prep note before each color appointment.",
    "We work with other salons that send a prep note before every color booking.",
    "Salons like yours already use this to send prep notes before each color appointment.",
    "You can join dozens of Tampa Bay businesses sending prep notes before appointments.",
    "Other local studios already use this to send a reminder before each class.",
    "You can remind students before class to bring water and stay hydrated the whole time.",
    "You can send new members a simple diet plan after their first class with you.",
  ]) assert.equal(ideasOk(body(what), ctx), null, what);
  assert.ok(ideasOk(body("You can send a friendly prep note when someone books color, so they know what to expect."), ctx));
});

test("ideas context treats body as the end of an unclosed head and ignores commented-out widgets", async () => {
  const site = { ...ctx, website: "https://salon.example.test" };
  const contextFor = (html) => buildIdeasContext(site, {
    fetchImpl: async (url) => url.endsWith("/robots.txt")
      ? new Response(null, { status: 404 }) : new Response(html, { headers: { "Content-Type": "text/html" } }),
  });
  const open = await contextFor("<html><head><title>Salon</title><body><p>Book through Vagaro</p></body></html>");
  assert.equal(open.homepage, "Book through Vagaro");
  assert.deepEqual(open.tools, ["Vagaro"]);
  const retired = await contextFor('<!-- <iframe src="https://www.vagaro.com/salonallure"></iframe> --><p>Call us to book</p>');
  assert.deepEqual(retired.tools, []);
  assert.equal(retired.hasBookingTool, false);
  const live = await contextFor('<!-- old --><iframe src="https://www.vagaro.com/salonallure"></iframe><p>Call us to book</p>');
  assert.deepEqual(live.tools, ["Vagaro"]);
  assert.equal(live.hasBookingTool, true);
});

test("ideas prompt fixes the three-idea shape, the package guide and the rules", () => {
  const prompt = ideasPrompt({ name: "Salon Allure", tools: [], reply: "Yes" });
  assert.match(prompt, /Idea one: a customer-facing win that runs itself.*Package: sprint\./);
  assert.match(prompt, /Idea two: a behind-the-scenes win.*Package: custom/);
  assert.match(prompt, /Idea three: a different win of either kind built around something specific named in their site text or the first email/);
  assert.match(prompt, /idea three must not be another win-back/);
  assert.match(prompt, /a signed waiver or payment landing on the right booking.*sign-up details going straight into their email list.*staff schedules built from the bookings/);
  assert.match(prompt, /launch only when the information says they have no working website/);
  assert.match(prompt, /A plain contact or registration form is never an idea on its own/);
  assert.match(prompt, /Worked example, for a plumbing company/);  assert.match(prompt, /sentence case/);
  assert.match(prompt, /Never give health, diet, exercise, or hydration advice/);
  assert.match(prompt, /Only call something an assistant or AI assistant/);
});

// An in-memory SQL fake exercises binding and transactions without a D1 connection.
function setup(t, { pc = true, ai = good } = {}) {
  const sql = new DatabaseSync(":memory:");
  t.after(() => sql.close());
  sql.exec(`
    CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT);
    CREATE TABLE prospects (id INTEGER PRIMARY KEY, name TEXT, domain TEXT, website TEXT, category TEXT, kind TEXT, track TEXT, city TEXT);
    CREATE TABLE outreach (id INTEGER PRIMARY KEY, draft_subject TEXT, draft_body TEXT);
    CREATE TABLE checks (id INTEGER PRIMARY KEY, prospect_id INTEGER, booking TEXT);
    CREATE TABLE replies (id INTEGER PRIMARY KEY, prospect_id INTEGER, outreach_id INTEGER, thread_id TEXT, from_addr TEXT, from_name TEXT,
      text TEXT, state TEXT DEFAULT 'new', note TEXT, updated_at TEXT, attempts INTEGER DEFAULT 0, intent TEXT, writeup_id INTEGER, draft_id TEXT, draft_to TEXT);
    CREATE TABLE studio_messages (id TEXT, author TEXT, content TEXT, created_at TEXT DEFAULT (datetime('now')));
    CREATE TABLE studio_turns (id INTEGER PRIMARY KEY, input TEXT, kind TEXT, deep INTEGER, state TEXT DEFAULT 'pending', run_id INTEGER, role TEXT, step TEXT,
      prompt TEXT, schema_json TEXT, created_at TEXT DEFAULT (datetime('now')), claimed_at TEXT, done_at TEXT, note TEXT, source_seq INTEGER DEFAULT 0);
  `);
  const DB = {
    prepare(query) {
      const stmt = sql.prepare(query);
      let args = [];
      return {
        bind(...params) { args = params; return this; },
        first: async () => stmt.get(...args),
        all: async () => ({ results: stmt.all(...args) }),
        run: () => ({ meta: { changes: stmt.run(...args).changes } }),
      };
    },
    async batch(stmts) {
      sql.exec("BEGIN");
      try {
        const results = stmts.map((stmt) => stmt.run());
        sql.exec("COMMIT");
        return results;
      } catch (e) {
        sql.exec("ROLLBACK");
        throw e;
      }
    },
  };
  const notes = [], aiCalls = [], drafts = [];
  const env = {
    DB, ACTION_KEY: "test-key".repeat(5), FOUNDER_TO: "founder@example.test", FROM_ADDRESS: "ops@example.test",
    MAILER: { async send(msg) { notes.push(msg); } },
    AI: { async run(_model, opts) { aiCalls.push(opts); return { response: JSON.stringify(ai) }; } },
  };
  const meta = (key, value) => sql.prepare("INSERT OR REPLACE INTO meta VALUES (?, ?)").run(key, value);
  if (pc) meta("studio_pc_seen", new Date().toISOString());
  const deps = {
    async callAgent(_cfg, action, payload) {
      assert.equal(action, "draft");
      drafts.push(payload);
      return { ok: true, draft_id: "draft-" + drafts.length };
    },
    async createWriteup() {
      return { ok: true, id: 99, findings: [{ title: "Make the booking form easier to use" }], filename: "writeup.pdf", pdf: new Uint8Array([1]) };
    },
  };
  function reply(id = 1, { subject = "An idea for Salon Allure", track = "client", text = "Yes please!" } = {}) {
    sql.prepare("INSERT INTO prospects VALUES (?, 'Salon Allure', '', '', 'salon', NULL, ?, 'Tampa')").run(id, track);
    sql.prepare("INSERT INTO outreach VALUES (?, ?, ?)").run(id, subject, "I saw you offer color.\n\nMario Barillas\nPrivate footer");
    sql.prepare("INSERT INTO replies (id, prospect_id, outreach_id, thread_id, from_addr, from_name, text) VALUES (?, ?, ?, ?, 'hello@example.test', 'Ana Doe', ?)").run(id, id, id, "thread-" + id, text);
  }
  return { env, sql, notes, aiCalls, drafts, reply, meta,
    tick: (limit) => processReplies(env, {}, new Date(), deps, limit),
    turn: () => sql.prepare("SELECT * FROM studio_turns ORDER BY id LIMIT 1").get(),
    state: () => sql.prepare("SELECT state, note, attempts FROM replies WHERE id = 1").get(),
  };
}

test("busywork queues at most two new Codex turns per run, apart from the draft limit", async (t) => {
  const f = setup(t);
  for (const id of [1, 2, 3, 4]) f.reply(id);
  assert.equal(await f.tick(2), 0);
  assert.equal(f.sql.prepare("SELECT COUNT(*) AS n FROM studio_turns WHERE kind = 'ideas'").get().n, 2);
  assert.equal(f.sql.prepare("SELECT COUNT(*) AS n FROM replies WHERE state = 'new'").get().n, 4);
  assert.equal(await f.tick(2), 0);
  assert.equal(f.sql.prepare("SELECT COUNT(*) AS n FROM studio_turns WHERE kind = 'ideas'").get().n, 4);
});

test("busywork queues one Codex turn and leaves the reply new without counting against the limit", async (t) => {
  const f = setup(t);
  f.reply();
  assert.equal(await f.tick(1), 0);
  assert.equal(f.drafts.length, 0);
  assert.equal(f.aiCalls.length, 0);
  assert.equal(f.notes.length, 0);
  assert.deepEqual({ ...f.state() }, { state: "new", note: "ideas: waiting for Codex", attempts: 0 });
  assert.equal(f.turn().kind, "ideas");
  assert.equal(f.turn().input, "reply:1");
  assert.match(f.turn().prompt, /I saw you offer color/);
  assert.doesNotMatch(f.turn().prompt, /Private footer/);
  f.reply(2, { track: "partner" });
  assert.equal(await f.tick(1), 1);
  assert.equal(f.drafts[0].threadId, "thread-2");
  assert.equal(f.sql.prepare("SELECT COUNT(*) AS n FROM studio_turns").get().n, 1);
});

test("busywork drafts a completed Codex result and deletes it after the Gmail draft", async (t) => {
  const f = setup(t);
  f.reply();
  f.meta("open_saturdays", '["Dec 12", "Dec 19"]');
  await f.tick();
  const turn = await nextStudioTurn(f.env);
  assert.deepEqual(turn, { id: 1, kind: "ideas", prompt: f.turn().prompt, schema: IDEAS_SCHEMA, profile: "mobius-write", effort: "medium", timeoutMs: 300000 });
  assert.equal(await f.tick(), 0);
  assert.equal(await doneStudioTurn(f.env, turn.id, good), true);
  assert.equal(f.notes.length, 0);
  assert.equal(f.turn().state, "done");
  const result = f.sql.prepare("SELECT value FROM meta WHERE key = 'ideas:1'");
  assert.deepEqual(JSON.parse(result.get().value).ideas, good.ideas);
  assert.equal(await f.tick(), 1);
  assert.match(f.drafts[0].body, /Make color booking easier:[\s\S]*What it costs:[\s\S]*Saturday Dec 19/);
  assert.equal(f.drafts[0].attachment, undefined);
  assert.equal(f.aiCalls.length, 0);
  assert.equal(f.notes.length, 1);
  assert.equal(result.get(), undefined);
  assert.equal(f.state().state, "drafted");
});

test("busywork uses Workers AI for a stale turn or an offline PC", async (t) => {
  for (const pc of [true, false]) {
    const f = setup(t, { pc });
    f.reply();
    if (pc) {
      await f.tick();
      f.sql.exec("UPDATE studio_turns SET created_at = datetime('now','-13 minutes')");
    }
    assert.equal(await f.tick(), 1);
    assert.match(f.drafts[0].body, /Make color booking easier/);
    assert.equal(f.aiCalls.length, 1);
    assert.equal(f.aiCalls[0].max_tokens, 900);
    assert.match(f.aiCalls[0].messages[1].content, /I saw you offer color/);
    assert.doesNotMatch(f.aiCalls[0].messages[1].content, /Private footer/);
  }
});

test("invalid Codex and Workers AI results fall back to the existing promise draft", async (t) => {
  const invalid = body("You can use this legal fix to guarantee more bookings.");
  const f = setup(t, { ai: invalid });
  f.reply();
  await f.tick();
  const turn = await nextStudioTurn(f.env);
  assert.equal(await doneStudioTurn(f.env, turn.id, invalid), false);
  assert.equal(f.turn().state, "fallback");
  assert.equal(f.turn().note, "Codex returned invalid ideas");
  assert.equal(await f.tick(), 1);
  assert.equal(f.aiCalls.length, 2);
  assert.equal(f.drafts[0].body, composeDraft({ first: "Ana", intent: "yes", busywork: true }));
  assert.match(f.drafts[0].body, /three ideas with prices within one business day/);
});

test("idea turns stay pending for twelve minutes and failures leave drafting to the reply kit", async (t) => {
  const f = setup(t);
  f.reply();
  await f.tick();
  f.sql.exec("UPDATE studio_turns SET created_at = datetime('now','-5 minutes')");
  await fallbackStudioTurns(f.env);
  assert.equal(f.turn().state, "pending");
  f.sql.exec("UPDATE studio_turns SET created_at = datetime('now','-13 minutes')");
  await fallbackStudioTurns(f.env);
  assert.equal(f.turn().state, "fallback");
  assert.equal(f.turn().note, "Turn exceeded twelve minutes");
  f.sql.exec("UPDATE studio_turns SET state='claimed', created_at=datetime('now')");
  assert.equal(await failStudioTurn(f.env, 1, "Codex timed out"), true);
  assert.equal(f.turn().state, "fallback");
  assert.equal(f.notes.length + f.drafts.length + f.aiCalls.length, 0);
});

test("website drafts keep their PDFs and partner drafts keep their referral terms", async (t) => {
  const f = setup(t);
  f.reply(1, { subject: "Question about your website" });
  f.reply(2, { track: "partner" });
  assert.equal(await f.tick(), 2);
  assert.equal(f.turn(), undefined);
  assert.deepEqual(f.drafts[0].attachment, { name: "writeup.pdf", b64: "AQ==" });
  assert.match(f.drafts[0].body, /write-up is attached/);
  assert.match(f.drafts[1].body, /mobiusintegration\.com\/partners/);
  assert.doesNotMatch(f.drafts[1].body, /three ideas/);
  assert.equal(f.aiCalls.length, 0);
});
