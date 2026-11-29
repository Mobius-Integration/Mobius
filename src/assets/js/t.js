(function () {
  var doc = document, nav = navigator, url = new URL(location.href), opt = url.searchParams.get("notrack");
  try {
    if (opt === "1") localStorage.setItem("mbx_notrack", "1");
    if (opt === "0") localStorage.removeItem("mbx_notrack");
    if (localStorage.getItem("mbx_notrack") === "1") return;
  } catch (_) {}
  if (opt === "1" || nav.doNotTrack === "1" || nav.globalPrivacyControl || nav.webdriver) return;

  var sid, count = 0, queue = [], path = url.pathname.slice(0, 200);
  try {
    sid = sessionStorage.getItem("mbx_sid");
    count = Number(sessionStorage.getItem("mbx_events")) || 0;
  } catch (_) {}
  if (!sid) {
    sid = Array.from(crypto.getRandomValues(new Uint8Array(8)), function (n) {
      return ("0" + n.toString(16)).slice(-2);
    }).join("");
    try { sessionStorage.setItem("mbx_sid", sid); } catch (_) {}
    count = 0;
  }

  function clean(s, max) { return (s || "").replace(/\s+/g, " ").trim().slice(0, max || 80); }
  function host(link) {
    return /^(?:[a-z0-9-]+\.)*[a-z][a-z0-9-]*\.?$/i.test(link.hostname) ? link.hostname.slice(0, 100) : "";
  }

  function add(name, event) {
    if (count >= 300) return;
    event.name = name;
    event.path = path;
    event.t = Date.now();
    queue.push(event);
    count++;
    try { sessionStorage.setItem("mbx_events", String(count)); } catch (_) {}
  }

  var fetching = false;
  function flush() {
    while (queue.length) {
      var size = Math.min(queue.length, 30), body;
      do {
        body = JSON.stringify({ sid: sid, events: queue.slice(0, size) });
        if (new Blob([body]).size <= 16384) break;
      } while (--size);
      if (!size) return;
      try {
        if (nav.sendBeacon && nav.sendBeacon("/api/e", body)) {
          queue.splice(0, size);
          continue;
        }
      } catch (_) {}
      if (fetching) return;
      var pending;
      try {
        pending = fetch("/api/e", { method: "POST", body: body, keepalive: true, credentials: "omit" });
      } catch (_) {
        return;
      }
      var batch = queue.splice(0, size);
      fetching = true;
      pending.then(function () {
        fetching = false;
        flush();
      }, function () {
        queue = batch.concat(queue);
        fetching = false;
      });
      return;
    }
  }

  var ref = doc.referrer ? new URL(doc.referrer) : url;
  var view = {
    ref_host: ref.hostname.replace(/^www\./, "") === url.hostname.replace(/^www\./, "") ? "" : host(ref),
    width: innerWidth < 640 ? "s" : innerWidth < 1024 ? "m" : "l"
  };
  ["utm_source", "utm_medium", "utm_campaign"].forEach(function (key) {
    if (url.searchParams.has(key)) view[key] = clean(url.searchParams.get(key), 60);
  });
  add("pageview", view);

  doc.addEventListener("toggle", function (e) {
    var el = e.target;
    if (el.tagName !== "DETAILS") return;
    var summary = el.querySelector("summary"), industry = summary && summary.querySelector(".ind-name");
    var section = el.closest("section[id]"), heading = "";
    if (!section) {
      doc.querySelectorAll("h1,h2,h3,h4,h5,h6").forEach(function (h) {
        if (h.compareDocumentPosition(el) & 4) heading = h.textContent;
      });
    }
    add(el.open ? "expand" : "collapse", {
      label: clean(el.getAttribute("data-track-label") || (summary && summary.getAttribute("data-track-label")) ||
        (industry && industry.textContent) || (summary && summary.textContent)),
      section: clean(section ? section.id : heading)
    });
  }, true);

  doc.addEventListener("click", function (e) {
    var el = e.target.closest("a,button");
    if (e.target.closest("summary")) return;
    var pick = e.target.closest("[data-industry]");
    if (pick) add("industry_pick", { label: clean(pick.getAttribute("data-industry")) });
    if (!el) return;
    var raw = el.getAttribute("href") || "", link, kind = "", href = "";
    try { if (raw) link = new URL(raw, url); } catch (_) {}
    if (raw.charAt(0) === "#") { kind = "anchor"; href = raw.split("?")[0]; }
    else if (link && /^https?:$/.test(link.protocol)) {
      kind = link.origin === url.origin ? "internal" : "outbound";
      href = kind === "internal" ? link.pathname : host(link);
    } else if (link && /^(tel|mailto):$/.test(link.protocol)) kind = link.protocol.slice(0, -1);
    add("click", { label: clean(el.getAttribute("data-track-label") || el.getAttribute("aria-label") || el.textContent), kind: kind, href: href.slice(0, 200) });
  }, true);

  doc.addEventListener("change", function (e) {
    var el = e.target;
    if (el.matches("select#home-interest, select[name=interest]")) add("industry_pick", { label: clean(el.value) });
    if (el.matches("input[type=checkbox]") && el.form) add("chip", { label: clean(el.value), on: el.checked });
  });

  function formLabel(form) {
    var source = form.querySelector('input[type=hidden][name=source]');
    return clean((source && source.getAttribute("value")) || form.id);
  }
  var started = new WeakSet();
  function start(e) {
    var form = e.target.form || e.target.closest("form");
    if (!form || started.has(form)) return;
    started.add(form);
    add("form_start", { label: formLabel(form) });
  }
  doc.addEventListener("focusin", start);
  doc.addEventListener("input", start);
  doc.addEventListener("submit", function (e) {
    add("form_submit", { label: formLabel(e.target) });
  }, true);

  var depth = 0;
  function scroll() {
    var height = doc.documentElement.scrollHeight - innerHeight;
    var reached = height > 0 ? 100 * scrollY / height : 100;
    while (depth < 100 && reached >= depth + 25) {
      depth += 25;
      add("scroll", { depth: depth });
    }
  }
  window.addEventListener("scroll", scroll, { passive: true });
  window.addEventListener("load", scroll);

  var since = doc.hidden ? null : performance.now(), visible = 0;
  function hide() {
    if (since !== null) {
      var total = Math.min(1800, visible + (performance.now() - since) / 1000);
      add("leave", { secs: Math.floor(total) - Math.floor(visible) });
      visible = total;
      since = null;
    }
    flush();
  }
  function show() { if (since === null && !doc.hidden) since = performance.now(); }
  doc.addEventListener("visibilitychange", function () { if (doc.hidden) hide(); else show(); });
  window.addEventListener("pagehide", hide);
  window.addEventListener("pageshow", show);
  setInterval(flush, 10000);
})();
