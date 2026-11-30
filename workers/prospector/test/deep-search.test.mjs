import test from "node:test";
import assert from "node:assert/strict";
import { searchOwnSite } from "../src/deep-search.js";
import { PROSPECTOR_UA } from "../src/contacts.js";

function fixture(host, files) {
  const hits = [];
  const website = "https://" + host;
  const fetchImpl = async (value, options) => {
    const url = new URL(value);
    hits.push(url.href);
    if (url.hostname === "cloudflare-dns.com") {
      return Response.json({ Answer: [{ type: 15, data: "10 mx.example.test." }] });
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

test("finds the address on a privacy page via a sitemap index", async () => {
  const { hits, search } = fixture("privacy-shop.test", {
    "/sitemap.xml": "<sitemapindex><sitemap><loc>/pages.xml</loc></sitemap></sitemapindex>",
    "/pages.xml": "<urlset><url><loc>https://privacy-shop.test/privacy-policy</loc></url></urlset>",
    "/privacy-policy": "<p>Contact info@privacy-shop.test if you have a question.</p>",
    "/": "<p>Welcome</p>",
  });
  const result = await search();
  assert.equal(result.email, "info@privacy-shop.test");
  assert.equal(result.source, "https://privacy-shop.test/privacy-policy");
  assert.deepEqual(hits.slice(0, 3), ["https://privacy-shop.test/robots.txt", "https://privacy-shop.test/sitemap.xml", "https://privacy-shop.test/pages.xml"]);
});

test("honors robots on the sitemap, homepage, sitemap pages, and redirect destinations", async () => {
  const rules = "User-agent: MobiusProspector\nDisallow: /sitemap.xml\nDisallow: /privacy\nDisallow: /private\n";
  const { hits, search } = fixture("robots-shop.test", {
    "/robots.txt": rules,
    "/": '<a href="/privacy">Privacy</a><a href="/about">About</a><a href="https://other.test/contact">Contact</a>',
    "/about": new Response(null, { status: 302, headers: { Location: "/private" } }),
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
