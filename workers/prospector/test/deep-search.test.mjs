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

test("tries lower-ranked published addresses after a null MX", async () => {
  const { hits, search } = fixture("mx-fallback.test", {
    "/": '<p>Contact <a href="mailto:hello@mx-fallback.test">hello@mx-fallback.test</a> or info@gmail.com.</p>',
  }, (domain) => ({ Answer: [{ type: 15, data: domain === "mx-fallback.test" ? "0 ." : "10 mx.example.test." }] }));
  assert.equal((await search()).email, "info@gmail.com");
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
