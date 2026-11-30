(function () {
  try { if (window.top !== window) return; } catch (_) { return; }
  var doc = document, nav = navigator, url = new URL(location.href), opt = url.searchParams.get("notrack");
  try {
    if (opt === "1") localStorage.setItem("mbx_notrack", "1");
    if (opt === "0") localStorage.removeItem("mbx_notrack");
    if (localStorage.getItem("mbx_notrack") === "1") return;
  } catch (_) {}
  if (opt === "1" || nav.doNotTrack === "1" || nav.globalPrivacyControl || nav.webdriver) return;

  var sid, count = 0, heatClicks = 0, queue = [], path = url.pathname.slice(0, 200);
  try {
    sid = sessionStorage.getItem("mbx_sid");
    count = Number(sessionStorage.getItem("mbx_events")) || 0;
    heatClicks = Number(sessionStorage.getItem("mbx_heat_clicks")) || 0;
  } catch (_) {}
  if (!sid) {
    sid = Array.from(crypto.getRandomValues(new Uint8Array(8)), function (n) {
      return ("0" + n.toString(16)).slice(-2);
    }).join("");
    try { sessionStorage.setItem("mbx_sid", sid); } catch (_) {}
    count = heatClicks = 0;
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

  var ref = doc.referrer ? new URL(doc.referrer) : url, viewWidth = innerWidth;
  var view = {
    ref_host: ref.hostname.replace(/^www\./, "") === url.hostname.replace(/^www\./, "") ? "" : host(ref),
    width: viewWidth < 640 ? "s" : viewWidth < 1024 ? "m" : "l"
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

  // Only use CSS identifiers that need no escaping and keep each path segment short.
  var cssId = /^-?[a-z_][a-z0-9_-]*$/i;
  var transientClass = /\d{2,}|^(?:is|has)-|(?:^|[-_])(?:\d+|open|active|hover|focus|selected|current|disabled|expanded|hidden)(?:$|[-_])/i;
  function selector(el) {
    var parts = [], simple = [];
    while (el && parts.length < 6) {
      var tag = el.localName, id = el.id;
      if (!cssId.test(tag)) break;
      if (id && id.length <= 64 && cssId.test(id)) {
        parts.unshift(tag + "#" + id);
        simple.unshift(parts[0]);
        break;
      }
      var step = tag, used = 0, index = 1, matches = 0, peers = 0, before = true;
      for (var i = 0; i < el.classList.length && used < 2; i++) {
        var name = el.classList[i];
        if (name.length <= 24 && cssId.test(name) && !transientClass.test(name)) {
          step += "." + name;
          used++;
        }
      }
      var parent = el.parentElement;
      for (var peer = parent && parent.firstElementChild; peer; peer = peer.nextElementSibling) {
        if (peer === el) before = false;
        if (peer.localName === tag && peer.namespaceURI === el.namespaceURI) {
          peers++;
          if (peer.matches(step)) matches++;
          if (before) index++;
        }
      }
      var nth = ":nth-of-type(" + index + ")";
      parts.unshift(step + (matches > 1 ? nth : ""));
      simple.unshift(tag + (peers > 1 ? nth : ""));
      if (id) break;
      el = parent;
    }
    var result = parts.join(">");
    if (result.length > 200) result = simple.join(">");
    return result.length && result.length <= 200 ? result : "html:nth-of-type(0)";
  }

  var recent = [], raging = false;
  function nearby(a, b) {
    return b.t - a.t <= 800 && Math.hypot(b.x - a.x, b.y - a.y) <= 30;
  }
  function rageAt(point) {
    if (recent.length && !nearby(recent[recent.length - 1], point)) {
      recent = [];
      raging = false;
    }
    var rage = !raging && recent.length === 2 && nearby(recent[0], point);
    if (rage) raging = true;
    recent.push(point);
    if (recent.length > 2) recent.shift();
    return rage;
  }

  function relative(position, size) {
    return size > 0 ? Math.round(1000 * Math.max(0, Math.min(1, position / size))) : 0;
  }
  function heatClick(e, linkButton) {
    if (e.button !== 0 || !e.detail || heatClicks >= 100 || count >= 300) return;
    var box = e.target.getBoundingClientRect(), x = Math.round(e.pageX), y = Math.round(e.pageY);
    add("hm_click", {
      sel: selector(e.target), rx: relative(e.clientX - box.left, box.width),
      ry: relative(e.clientY - box.top, box.height), x: x, y: y, vw: innerWidth,
      dh: doc.documentElement.scrollHeight, rage: rageAt({ x: x, y: y, t: performance.now() }),
      linkButton: linkButton
    });
    heatClicks++;
    try { sessionStorage.setItem("mbx_heat_clicks", String(heatClicks)); } catch (_) {}
  }

  doc.addEventListener("click", function (e) {
    if (!e.target.closest) return;
    var el = e.target.closest("a,button");
    heatClick(e, !!el);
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

  var depth = 0, maxReach = 0, sentReach = false;
  function measureReach(height) {
    maxReach = Math.max(maxReach, height > 0 ? Math.min(100, 100 * (scrollY + innerHeight) / height) : 100);
  }
  function scroll() {
    var documentHeight = doc.documentElement.scrollHeight, height = documentHeight - innerHeight;
    measureReach(documentHeight);
    var reached = height > 0 ? 100 * scrollY / height : 100;
    while (depth < 100 && reached >= depth + 25) {
      depth += 25;
      add("scroll", { depth: depth });
    }
  }
  window.addEventListener("scroll", scroll, { passive: true });
  window.addEventListener("load", scroll);
  window.addEventListener("resize", function () { measureReach(doc.documentElement.scrollHeight); });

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
  // Reach is the deepest point of the whole view, so it goes out once, when the page is finally left.
  function sendReach() {
    if (sentReach) return;
    measureReach(doc.documentElement.scrollHeight);
    // Use the opening width so reach and pageview stay in the same bucket across a resize.
    add("reach", { pct: Math.round(maxReach), vw: viewWidth });
    sentReach = true;
  }
  doc.addEventListener("visibilitychange", function () { if (doc.hidden) hide(); else show(); });
  window.addEventListener("pagehide", function () { sendReach(); hide(); });
  window.addEventListener("pageshow", function (e) {
    if (e.persisted) {
      // Restored from the back/forward cache: other pages may have used the session's caps meanwhile,
      // and this restored view reports its own reach when it is left again.
      try {
        count = Number(sessionStorage.getItem("mbx_events")) || 0;
        heatClicks = Number(sessionStorage.getItem("mbx_heat_clicks")) || 0;
      } catch (_) {}
      sentReach = false;
      maxReach = 0;
      measureReach(doc.documentElement.scrollHeight);
    }
    show();
  });
  setInterval(flush, 10000);
})();
