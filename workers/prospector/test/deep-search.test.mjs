import test from "node:test";
import assert from "node:assert/strict";
import { searchOwnSite } from "../src/deep-search.js";
import { PROSPECTOR_UA } from "../src/contacts.js";

function fixture(host, files, dns = () => ({ Answer: [{ type: 15, data: "10 mx.example.test." }] })) {
  const hits = [];
  const website = "https://" + host;
  const fetchImpl = async (value, options) => {
    const url = new URL(value);
    hits.push(url.href);
    if (url.hostname === "cloudflare-dns.com") {
      return Response.json(dns(url.searchParams.get("name")));
    }
    assert.equal(url.hostname, host);
    assert.equal(options.method, "GET");
    assert.equal(options.redirect, "manual");
    assert.equal(options.headers["User-Agent"], PROSPECTOR_UA);
    const file = files[url.pathname];
    if (!file) return new Response(null, { status: 404 });
    if (file instanceof Response) return file;
    return new Response(file, { headers: { "content-type": "text/html" } });
  };
  return { hits, search: () => searchOwnSite({ website }, { fetchImpl }) };
}

test("finds a privacy page in the fourth child sitemap", async () => {
  const { hits, search } = fixture("privacy-shop.test", {
    "/sitemap.xml": "<sitemapindex>" + [1, 2, 3, 4].map((n) => "<sitemap><loc>/pages-" + n + ".xml</loc></sitemap>").join("") + "</sitemapindex>",
    "/pages-1.xml": "<urlset><url><loc>/products</loc></url></urlset>",
    "/pages-2.xml": "<urlset><url><loc>/store</loc></url></urlset>",
    "/pages-3.xml": "<urlset><url><loc>/services</loc></url></urlset>",
    "/pages-4.xml": "<urlset><url><loc>https://privacy-shop.test/privacy-policy</loc></url></urlset>",
    "/privacy-policy": "<p>Contact info@privacy-shop.test if you have a question.</p>",
    "/": "<p>Welcome</p>",
  });
  const result = await search();
  assert.equal(result.email, "info@privacy-shop.test");
  assert.equal(result.source, "https://privacy-shop.test/privacy-policy");
  assert.deepEqual(hits.slice(0, 6).map((url) => new URL(url).pathname), [
    "/robots.txt", "/sitemap.xml", "/pages-1.xml", "/pages-2.xml", "/pages-3.xml", "/pages-4.xml",
  ]);
});

test("honors robots on the sitemap, homepage, sitemap pages, and redirect destinations", async () => {
  const rules = "User-agent: MobiusProspector\nDisallow: /sitemap.xml\nDisallow: /privacy\nDisallow: /private\n";
  const { hits, search } = fixture("robots-shop.test", {
    "/robots.txt": rules,
    "/": '<a href="/privacy">Privacy</a><a href="/%70rivacy">Privacy</a><a href="/%2e%2e%2fprivacy">Privacy</a>' +
      '<a href="/about">About</a><a href="https://other.test/contact">Contact</a>',
    "/about": new Response(null, { status: 302, headers: { Location: "/%70rivate" } }),
    "/private": "info@robots-shop.test",
  });
  assert.equal((await search()).email, undefined);
  assert.deepEqual(hits.map((url) => new URL(url).pathname), ["/robots.txt", "/", "/about"]);

  const blockedHome = fixture("no-home.test", {
    "/robots.txt": "User-agent: *\nDisallow: /\n",
  });
  assert.equal((await blockedHome.search()).email, undefined);
  assert.deepEqual(blockedHome.hits, ["https://no-home.test/robots.txt"]);
});

test("robots prefers the exact MobiusProspector token and falls back to wildcard", async () => {
  const host = "robots-agents.test";
  const short = "User-agent: mobius\nDisallow: /\n";
  const wildcard = "User-agent: *\nDisallow: /about\n";
  const exact = "User-agent: MobiusPROSPECTOR\nAllow: /about\n";
  const page = { "/": '<a href="/about">About</a>', "/about": "info@" + host };
  for (const [rules, aboutAllowed] of [[short, true], [short + wildcard, false], [short + wildcard + exact, true]]) {
    const { hits, search } = fixture(host, { ...page, "/robots.txt": rules });
    assert.equal((await search()).email, aboutAllowed ? "info@" + host : undefined);
    assert.ok(hits.includes("https://" + host + "/"));
    assert.equal(hits.includes("https://" + host + "/about"), aboutAllowed);
  }
});

test("tries lower-ranked published addresses after a null MX", async () => {
  const { hits, search } = fixture("mx-fallback.test", {
    "/": '<p>Contact <a href="mailto:hello@mx-fallback.test">hello@mx-fallback.test</a> or mxfallback@gmail.com.</p>',
  }, (domain) => ({ Answer: [{ type: 15, data: domain === "mx-fallback.test" ? "0 ." : "10 mx.example.test." }] }));
  assert.equal((await search()).email, "mxfallback@gmail.com");
  assert.deepEqual(hits.map((url) => new URL(url).searchParams.get("name")).filter(Boolean), ["mx-fallback.test", "gmail.com"]);
});

test("a protected address does not hide a plain address on the same page", async () => {
  const { hits, search } = fixture("two-emails.test", {
    "/": '<a href="/cdn-cgi/l/email-protection" data-cfemail="112233">office@two-emails.test</a>' +
      '<p>Our address is info@two-emails.test.</p>',
  });
  assert.equal((await search()).email, "info@two-emails.test");
  assert.ok(!hits.some((url) => url.includes("/cdn-cgi")));
});

test("ignores protected emails and a designer’s email, even at a free-mail provider", async () => {
  const { hits, search } = fixture("hidden-shop.test", {
    "/": '<a href="/contact">Contact</a><a href="/about">About</a>',
    "/contact": '<a href="/cdn-cgi/l/email-protection" data-cfemail="112233">[email protected]</a>',
    "/about": '<p>Website designed by <a href="mailto:designstudio@gmail.com">designstudio@gmail.com</a></p>',
  });
  assert.equal((await search()).email, undefined);
  assert.ok(hits.some((url) => url.endsWith("/about")));
  assert.ok(!hits.some((url) => /cdn-cgi|cloudflare-dns/.test(url)));
});

test("reads linked uncompressed PDF text and skips filtered streams", async () => {
  const pdf = (value) => new Response(value, { headers: { "content-type": "application/pdf" } });
  const { search } = fixture("pdf-shop.test", {
    "/": '<a href="/brochure.pdf">Brochure</a><a href="/menu.pdf">Menu</a>',
    "/brochure.pdf": pdf("%PDF-1.4\n<< /Filter /FlateDecode >>\nstream\nBT (hello@pdf-shop.test) Tj ET\nendstream"),
    "/menu.pdf": pdf("%PDF-1.4\n<< /Length 52 >>\nstream\nBT [(Email us: ) 4 (orders@pdf-shop.test)] TJ ET\nendstream"),
  });
  assert.equal((await search()).email, "orders@pdf-shop.test");
});

test("bounds document requests even with a long list of links", async () => {
  const { hits, search } = fixture("many-pages.test", {
    "/": Array.from({ length: 30 }, (_, i) => '<a href="/staff/' + i + '">Staff</a>').join(""),
  });
  assert.equal((await search()).email, undefined);
  assert.equal(hits.length, 13); // twelve document requests and the robots file
});

test("fetches at most ten sitemap files within the document budget", async () => {
  const { hits, search } = fixture("many-sitemaps.test", {
    "/sitemap.xml": "<sitemapindex>" + Array.from({ length: 20 }, (_, i) => "<sitemap><loc>/pages-" + i + ".xml</loc></sitemap>").join("") + "</sitemapindex>",
    "/": '<a href="/about">About</a><a href="/privacy">Privacy</a>',
  });
  await search();
  assert.equal(hits.filter((url) => url.endsWith(".xml")).length, 10);
  assert.equal(hits.length, 13);
});

test("deep search matches encoded robots rules and request paths consistently", async () => {
  const { hits, search } = fixture("encoded-robots.test", {
    "/robots.txt": "User-agent: *\nDisallow: /%70rivacy\nDisallow: /about?token=%61\nDisallow: /terms%2A\n",
    "/": '<a href="/privacy">Privacy</a><a href="/%70rivacy-policy">Privacy</a>' +
      '<a href="/about?token=%61">About</a><a href="/terms">Terms</a>',
    "/terms": "<p>info@encoded-robots.test</p>",
  });
  assert.equal((await search()).email, "info@encoded-robots.test");
  assert.deepEqual(hits.filter((hit) => hit.includes("encoded-robots.test/")).map((hit) => new URL(hit).pathname),
    ["/robots.txt", "/sitemap.xml", "/", "/terms"]);
});

test("deep search treats a robots file beyond the byte cap as unavailable", async () => {
  const prefix = "#" + "x".repeat(32 * 1024 - 2) + "\n";
  for (const suffix of ["", "User-agent: *\nDisallow: /privacy\n"]) {
    const { hits, search } = fixture(suffix ? "truncated-robots.test" : "complete-robots.test", {
      "/robots.txt": new Response(prefix + suffix),
      "/": '<a href="/privacy">Privacy</a>',
    });
    const result = await search();
    if (suffix) {
      assert.equal(result.robotsUnavailable, true);
      assert.deepEqual(hits, ["https://truncated-robots.test/robots.txt"]);
    } else {
      assert.equal(result.robotsUnavailable, undefined);
      assert.ok(hits.some((url) => url.endsWith("/privacy")));
    }
  }
});

test("deep search accepts only published text, mailto links and structured data", async () => {
  const host = "published-only.test";
  const hidden = [
    '<!-- <a href="mailto:info@HOST">info@HOST</a> -->',
    '<!-- <script type="application/ld+json">{"email":"info@HOST"}</script> -->',
    '<script>const link = \'<a href="mailto:info@HOST">info@HOST</a>\';</script>',
    '<script data-type="application/ld+json">{"email":"info@HOST"}</script>',
    '<style>p::after { content: "info@HOST"; }</style>',
    '<div hidden><div><a href="mailto:info@HOST">info@HOST</a></div></div>',
    '<div style="display:none">info@HOST</div>',
    '<div aria-hidden="true"><meta itemprop="email" content="info@HOST"></div>',
    '<template><a href="mailto:info@HOST">info@HOST</a></template>',
    '<input type="hidden" itemprop="email" value="info@HOST" content="info@HOST">',
    '<div data-href="mailto:info@HOST" title=\'href="mailto:info@HOST"\'></div>',
    '<a data-href="mailto:info@HOST">Email us</a>',
  ].join("").replaceAll("HOST", host);
  const unpublished = fixture(host, { "/": hidden });
  assert.equal((await unpublished.search()).email, undefined);
  assert.ok(!unpublished.hits.some((url) => url.includes("cloudflare-dns")));

  for (const markup of [
    '<p>Contact support@HOST</p>',
    '<a href="mailto:support@HOST">Email us</a>',
    '<head><script type="application/ld+json">{"@graph":[{"email":"support@HOST"}]}</script></head>',
    '<meta content="support@HOST" itemprop="email">',
  ]) {
    assert.equal((await fixture(host, { "/": hidden + markup.replaceAll("HOST", host) }).search()).email, "support@" + host);
  }
});

test("deep search skips addresses hidden on the element or an ancestor", async () => {
  const host = "hidden-elements.test";
  const email = "info@" + host;
  const link = '<a href="mailto:' + email + '">' + email + '</a>';
  for (const attribute of ["hidden", 'aria-hidden="TRUE"', 'type="HIDDEN"',
    'style="color:red; DISPLAY : none !important"', 'style="visibility : hidden"']) {
    const markup = '<div ' + attribute + '><div>' + link + '</div></div>' +
      '<a ' + attribute + ' href="mailto:' + email + '">' + email + '</a>';
    const { hits, search } = fixture(host, { "/": markup });
    assert.equal((await search()).email, undefined, attribute);
    assert.ok(!hits.some((url) => url.includes("cloudflare-dns")), attribute);
    const visible = '<p aria-hidden="false">Contact support@' + host + '</p>';
    assert.equal((await fixture(host, { "/": markup + visible }).search()).email, "support@" + host, attribute);
  }
});
