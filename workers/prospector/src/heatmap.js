import { esc } from "./digest.js";
import { sqlTime } from "./outbox-rules.js";

const WIDTHS = { s: ["Phone", 390], m: ["Tablet", 820], l: ["Desktop", 1440] };
const PRODUCTION = "host = 'mobiusintegration.com' AND likely_bot = 0";
const PERIOD = "at >= ? AND at <= ?";
const WIDTH = "json_extract(extra, '$.width')";

export function isHeatmapPath(path) {
  return typeof path === "string" && path.length <= 200 &&
    /^\/(?:[a-z0-9][a-z0-9._-]*(?:\/[a-z0-9][a-z0-9._-]*)*\/?)?$/i.test(path) &&
    !/^\/(?:ops|api|assets|r|discord|cdn-cgi)(?:\/|$)/i.test(path);
}

export function heatmapOptions(params) {
  const path = params.get("path") || "/";
  const width = params.get("w");
  return {
    path: isHeatmapPath(path) ? path : "/",
    width: Object.hasOwn(WIDTHS, width) ? width : "l",
    days: params.get("days") === "30" ? 30 : 7,
    mode: params.get("mode") === "scroll" ? "scroll" : "clicks",
  };
}

function dateRange(days, now) {
  return [sqlTime(new Date(now.getTime() - days * 86400000)), sqlTime(now)];
}

export async function heatmapPaths(db, days, now = new Date()) {
  const { results } = await db.prepare(
    `SELECT path, COUNT(*) AS n FROM site_events
     WHERE name = 'pageview' AND ${PRODUCTION} AND ${PERIOD}
     GROUP BY path ORDER BY n DESC, path LIMIT 15`,
  ).bind(...dateRange(days, now)).all();
  return results.map((row) => row.path).filter(isHeatmapPath);
}

export function scrollBands(histogram) {
  // Phase 1 page views and views that never sent a reach event have no measured depth.
  const counts = new Map(histogram.map(({ pct, n }) => [pct, n]));
  const views = histogram.reduce((total, { n }) => total + n, 0);
  const bands = [];
  let reached = 0, half = null;
  for (let depth = 100; depth >= 0; depth--) {
    reached += counts.get(depth) || 0;
    if (half === null && views && reached * 2 >= views) half = depth;
    if (depth % 5 === 0) bands.unshift({ depth, share: views ? Math.round(100 * reached / views) : 0 });
  }
  return { views, bands, half };
}

// Plain-text reading of the click map for people who can't see the canvas. It runs in the viewer page
// too (serialized into its script), so it must stay self-contained.
export function summarizeClicks(locations, width, height) {
  const rows = ["top third", "middle third", "bottom third"];
  const cols = ["left", "centre", "right"];
  const regions = new Map();
  for (const { x, y, sel, rage } of locations) {
    if (!Number.isFinite(x) || !Number.isFinite(y)) continue;
    const row = rows[Math.min(2, Math.max(0, Math.floor(3 * y / Math.max(1, height))))];
    const col = cols[Math.min(2, Math.max(0, Math.floor(3 * x / Math.max(1, width))))];
    const name = `${row}, ${col}`;
    if (!regions.has(name)) regions.set(name, { region: name, n: 0, rage: 0, sels: new Map() });
    const region = regions.get(name);
    region.n++;
    if (rage) region.rage++;
    if (sel) region.sels.set(sel, (region.sels.get(sel) || 0) + 1);
  }
  const top = (region) => [...region.sels].sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1))[0]?.[0] || "";
  const all = [...regions.values()];
  return {
    spots: all.sort((a, b) => b.n - a.n || (a.region < b.region ? -1 : 1)).slice(0, 5)
      .map((region) => ({ region: region.region, n: region.n, sel: top(region) })),
    rage: all.filter((region) => region.rage).sort((a, b) => b.rage - a.rage || (a.region < b.region ? -1 : 1))
      .map((region) => ({ region: region.region, n: region.rage })),
  };
}

export async function loadHeatmap(db, { path, width, days }, now = new Date()) {
  const filter = `path = ? AND ${PERIOD} AND ${PRODUCTION} AND ${WIDTH} = ?`;
  const queries = [
    `SELECT COUNT(*) FILTER (WHERE name = 'pageview') AS views,
      COUNT(*) FILTER (WHERE name = 'hm_click') AS clicks,
      COUNT(*) FILTER (WHERE name = 'hm_click' AND json_extract(extra, '$.linkButton') = 0) AS dead
      FROM site_events WHERE name IN ('pageview', 'hm_click') AND ${filter}`,
    `SELECT json_extract(extra, '$.sel') AS sel, COUNT(*) AS n FROM site_events
      WHERE name = 'hm_click' AND ${filter} GROUP BY sel ORDER BY n DESC, sel LIMIT 10`,
    `SELECT ${["sel", "rx", "ry", "x", "y", "vw", "rage"].map((key) => `json_extract(extra, '$.${key}') AS ${key}`).join(", ")}
      FROM site_events WHERE name = 'hm_click' AND ${filter} ORDER BY at DESC, id DESC LIMIT 5000`,
    `SELECT json_extract(extra, '$.pct') AS pct, COUNT(*) AS n FROM site_events
      WHERE name = 'reach' AND ${filter} AND pct BETWEEN 0 AND 100 GROUP BY pct`,
  ];
  const [[totals], elements, points, reach] = (await db.batch(
    queries.map((sql) => db.prepare(sql).bind(path, ...dateRange(days, now), width)),
  )).map((reply) => reply.results);
  return { ...totals, elements, points, scroll: scrollBands(reach) };
}

export function renderHeatmap(base, options, paths) {
  const { path, days, width, mode } = options;
  const [screen, pixels] = WIDTHS[width];
  const choices = (items, selected) => items.map(([key, label]) =>
    `<option value="${esc(key)}"${key === selected ? " selected" : ""}>${esc(label)}</option>`).join("");
  const pages = [...new Set([...paths, path])].map((page) => [page, page]);
  const query = new URLSearchParams({ path, w: width, days });
  return {
    title: "Site heatmap",
    frame: true,
    styles: HEATMAP_CSS,
    script: `const summarizeClicks = ${summarizeClicks.toString()};\n(${runViewer.toString()})();`,
    body: `<main class="wrap heatmap" data-source="${esc(base)}/heatmap.json?${esc(query)}" data-mode="${mode}" data-screen="${screen.toLowerCase()}" data-days="${days}">
<a href="${esc(base)}#site-traffic">Back to Site traffic</a>
<h1>Site heatmap</h1>
<form class="heat-filters" action="${esc(base)}/heatmap" method="get">
  <label>Page<select name="path">${choices(pages, path)}</select></label>
  <label>Screen size<select name="w">${choices(Object.entries(WIDTHS).map(([key, [label, size]]) => [key, `${label} (${size} px)`]), width)}</select></label>
  <label>Date range<select name="days">${choices([["7", "Last 7 days"], ["30", "Last 30 days"]], String(days))}</select></label>
  <label>Mode<select name="mode">${choices([["clicks", "Clicks"], ["scroll", "Scroll"]], mode)}</select></label>
  <button class="btn primary" type="submit">Show heatmap</button>
</form>
<p class="stats" id="heat-status" role="status">Loading heatmap…</p>
<noscript><p>Enable JavaScript to view heatmaps.</p></noscript>
<div class="heat-layout">
  <div class="heat-stage" id="heat-stage">
    <div class="heat-preview" id="heat-preview" hidden>
      <iframe id="heat-frame" title="Live page preview" data-src="${esc(path)}" width="${pixels}" height="900" tabindex="-1" aria-hidden="true" inert></iframe>
    </div>
    <canvas id="heat-layer" aria-hidden="true" hidden></canvas>
    <div id="heat-markers" aria-hidden="true"></div>
  </div>
  <section class="panel heat-results" aria-labelledby="heat-heading">
    <h2 id="heat-heading">${mode === "scroll" ? "Scroll depth" : "Top clicked elements"}</h2>
    <p id="heat-note" class="muted"></p>
    <p id="heat-key" class="muted" hidden></p>
    ${mode === "scroll"
      ? `<details id="heat-depths" hidden><summary>Reach by page depth</summary><ul id="heat-list"></ul></details>`
      : `<ol id="heat-list"></ol>`}
  </section>
</div>
<section class="panel heat-text" aria-labelledby="heat-text-heading">
  <h2 id="heat-text-heading">Text summary of the map</h2>
  <ul id="heat-text"><li>Loading…</li></ul>
</section>
<p id="heat-preview-error" class="muted" role="status" hidden>The live page preview is unavailable.</p>
</main>`,
  };
}

const HEATMAP_CSS = `
.heatmap{max-width:1320px;--focus:#a65305}
@media(prefers-color-scheme:dark){.heatmap{--focus:#fbbf24}}
.heatmap h1{margin-top:12px}
.heat-filters{display:flex;flex-wrap:wrap;align-items:end;gap:10px;margin:18px 0}
.heat-filters label{display:grid;gap:4px;min-width:0;font-weight:600}
.heat-filters select{min-height:44px;max-width:min(80vw,18rem);border:1px solid var(--muted);border-radius:8px;padding:6px 8px;background:var(--card);color:var(--ink);font:inherit}
.heat-layout{display:grid;gap:16px;align-items:start}
.heat-stage{position:relative;min-width:0;overflow:hidden;border-radius:8px;background:var(--card)}
.heat-preview{position:absolute;top:0;left:0;transform-origin:top left;pointer-events:none}
.heat-preview iframe{display:block;border:0}
.heat-stage canvas,#heat-markers{position:absolute;inset:0;width:100%;height:100%;pointer-events:none}
.heat-marker{position:absolute;right:0;max-width:100%;transform:translateY(-100%);padding:2px 8px;background:#111827;color:#fff;font-size:13px;font-weight:700}
.heat-marker.half{width:100%;border-bottom:2px solid #fff;box-shadow:0 1px #111827;background:transparent;display:flex;justify-content:flex-start}
.heat-marker.half span{background:#111827;padding:1px 6px}
.heat-text{margin-top:16px}
.heat-text li{margin-bottom:4px;overflow-wrap:anywhere}
.heat-results p{margin:6px 0 10px}
.heat-results ol,.heat-results ul{margin:8px 0;padding-left:24px}
.heat-results li{margin-bottom:4px;overflow-wrap:anywhere}
.heat-results code{font-size:.875rem}
@media(max-width:760px){.heat-results{grid-row:1}}
@media(min-width:761px){.heat-layout{grid-template-columns:minmax(0,1fr) minmax(15rem,25%)}}
`;

function runViewer() {
  const root = document.querySelector(".heatmap");
  const frame = document.getElementById("heat-frame");
  const stage = document.getElementById("heat-stage");
  const preview = document.getElementById("heat-preview");
  const canvas = document.getElementById("heat-layer");
  const markers = document.getElementById("heat-markers");
  const status = document.getElementById("heat-status");
  const note = document.getElementById("heat-note");
  const key = document.getElementById("heat-key");
  const list = document.getElementById("heat-list");
  const text = document.getElementById("heat-text");
  const width = Number(frame.width);
  stage.style.maxWidth = `${width}px`;
  const scroll = root.dataset.mode === "scroll";
  let data, frameDoc, stageWidth;

  function drawClicks(ctx, height) {
    const rects = new Map();
    const locations = data.points.map((p) => {
      if (!rects.has(p.sel)) {
        let rect;
        try {
          // t.js sends "html:nth-of-type(0)" when it can't build a selector; that never matches, so use x/y.
          const matches = typeof p.sel === "string" && p.sel ? frameDoc.querySelectorAll(p.sel) : [];
          if (matches.length === 1) rect = matches[0].getBoundingClientRect();
        } catch { /* a selector from an older page may no longer resolve, or not parse */ }
        rects.set(p.sel, rect?.width && rect?.height ? rect : null);
      }
      const rect = rects.get(p.sel);
      return {
        x: rect ? rect.left + rect.width * p.rx / 1000 : p.x + (width === 1440 ? (width - p.vw) / 2 : 0),
        y: rect ? rect.top + rect.height * p.ry / 1000 : p.y,
        rage: p.rage,
        sel: p.sel,
      };
    });
    writeClickText(locations, height);
    const radius = 32;
    const stamp = document.createElement("canvas");
    stamp.width = stamp.height = radius * 2;
    const brush = stamp.getContext("2d");
    const gradient = brush.createRadialGradient(radius, radius, 0, radius, radius, radius);
    gradient.addColorStop(0, "rgba(0,0,0,.42)");
    gradient.addColorStop(1, "rgba(0,0,0,0)");
    brush.fillStyle = gradient;
    brush.fillRect(0, 0, stamp.width, stamp.height);
    for (const p of locations) ctx.drawImage(stamp, p.x - radius, p.y - radius);

    const ramp = document.createElement("canvas");
    ramp.width = 256;
    ramp.height = 1;
    const palette = ramp.getContext("2d");
    const colors = palette.createLinearGradient(0, 0, 256, 0);
    ["#2359ff", "#00bdff", "#46cf5b", "#ffe438", "#ff2b1a"].forEach((color, i) => colors.addColorStop(i / 4, color));
    palette.fillStyle = colors;
    palette.fillRect(0, 0, 256, 1);
    const rgb = palette.getImageData(0, 0, 256, 1).data;
    const pixels = ctx.getImageData(0, 0, canvas.width, canvas.height);
    for (let i = 0; i < pixels.data.length; i += 4) {
      const alpha = pixels.data[i + 3], color = alpha * 4;
      if (!alpha) continue;
      pixels.data[i] = rgb[color];
      pixels.data[i + 1] = rgb[color + 1];
      pixels.data[i + 2] = rgb[color + 2];
      pixels.data[i + 3] = Math.round(Math.min(210, alpha * 1.5));
    }
    ctx.putImageData(pixels, 0, 0);
    ctx.beginPath();
    for (const p of locations) {
      if (!p.rage || p.y < 0 || p.y > height) continue;
      ctx.moveTo(p.x + 9, p.y);
      ctx.arc(p.x, p.y, 9, 0, 2 * Math.PI);
    }
    ctx.strokeStyle = "#fff";
    ctx.lineWidth = 5;
    ctx.stroke();
    ctx.strokeStyle = "#b8180b";
    ctx.lineWidth = 3;
    ctx.stroke();
  }

  function drawScroll(ctx, height) {
    if (!data.scroll.views) return;
    for (const band of data.scroll.bands.slice(1)) {
      const hue = Math.round(218 * (1 - band.share / 100));
      ctx.fillStyle = `hsla(${hue}, 90%, 50%, .32)`;
      ctx.fillRect(0, (band.depth - 5) * height / 100, width, height / 20);
    }
  }

  function render() {
    if (!frameDoc || !stage.clientWidth) return;
    stageWidth = stage.clientWidth;
    preview.hidden = false;
    const height = frameDoc.documentElement.scrollHeight;
    const scale = Math.min(1, stageWidth / width);
    const pixels = Math.min(scale, 4096 / height, 4096 / width);
    frame.height = height;
    preview.style.transform = `scale(${scale})`;
    stage.style.height = `${Math.ceil(height * scale)}px`;
    if (!data) return;
    canvas.width = Math.max(1, Math.round(width * pixels));
    canvas.height = Math.max(1, Math.round(height * pixels));
    canvas.style.width = `${width * scale}px`;
    const ctx = canvas.getContext("2d", { willReadFrequently: !scroll });
    if (!ctx) return;
    canvas.hidden = false;
    ctx.setTransform(canvas.width / width, 0, 0, canvas.height / height, 0, 0);
    if (scroll) drawScroll(ctx, height);
    else if (data.points.length) drawClicks(ctx, height);
  }

  function fillSummary() {
    const { screen, days } = root.dataset;
    status.textContent = `${data.views} page view${data.views === 1 ? "" : "s"}, ${data.clicks} click${data.clicks === 1 ? "" : "s"}, ${screen}, last ${days} days`;
    if (scroll) {
      const { views, bands, half } = data.scroll;
      note.textContent = views ? `Scroll depth recorded for ${views} page views.` : "No scroll depth recorded yet.";
      if (!views) return writeText(["No scroll depth recorded for this page, screen size and date range."]);
      const share = (depth) => bands.find((band) => band.depth === depth)?.share ?? 0;
      writeText([25, 50, 75, 100].map((depth) => `${share(depth)}% of ${views} measured views reached ${depth}% of the page`));
      key.hidden = false;
      key.textContent = `At least half of measured views reached ${half}% of the page.`;
      document.getElementById("heat-depths").hidden = false;
      for (const { depth, share } of bands) {
        const li = document.createElement("li");
        li.textContent = `${share}% reached ${depth}% down the page`;
        list.append(li);
        if ([25, 50, 75].includes(depth)) marker(depth, `${depth}% down · ${share}% reached`);
      }
      marker(half, "Half reached here", true);
    } else {
      note.textContent = `${data.dead} click${data.dead === 1 ? "" : "s"} not on a link or button`;
      // Until the live preview loads (or if it never does), place clicks by their recorded page position.
      const raw = data.points.map((p) => ({ x: p.x, y: p.y, rage: p.rage, sel: p.sel }));
      writeClickText(raw, Math.max(1, ...raw.map((p) => p.y + 1)));
      if (data.clicks) {
        key.hidden = false;
        key.textContent = "Red rings mark repeated clicks.";
        if (data.clicks > data.points.length) key.textContent += " Map shows the latest 5,000 clicks.";
      }
      for (const { sel, n } of data.elements) {
        const li = document.createElement("li");
        const code = document.createElement("code");
        code.textContent = sel.length > 56 ? `…${sel.slice(-55)}` : sel;
        code.title = sel;
        li.append(code, ` · ${n} (${Math.round(100 * n / data.clicks)}%)`);
        list.append(li);
      }
    }
  }

  function writeText(lines) {
    text.replaceChildren(...lines.map((line) => {
      const li = document.createElement("li");
      li.textContent = line;
      return li;
    }));
  }

  function writeClickText(locations, height) {
    if (!locations.length) return writeText(["No clicks recorded for this page, screen size and date range."]);
    const { spots, rage } = summarizeClicks(locations, width, height);
    const plural = (n, word) => `${n} ${word}${n === 1 ? "" : "s"}`;
    writeText([
      ...spots.map(({ region, n, sel }) => `${region}: ${plural(n, "click")}${sel ? `, mostly on ${sel}` : ""}`),
      ...(rage.length
        ? rage.map(({ region, n }) => `Repeated clicks, ${region}: ${plural(n, "burst")}`)
        : ["No repeated-click bursts."]),
      ...(data.clicks > locations.length ? [`Based on the latest ${locations.length} clicks.`] : []),
    ]);
  }

  function marker(depth, label, half = false) {
    const row = document.createElement("div"), text = document.createElement("span");
    row.className = half ? "heat-marker half" : "heat-marker";
    row.style.top = `${depth}%`;
    text.textContent = label;
    row.append(text);
    markers.append(row);
  }

  frame.addEventListener("load", () => {
    if (frame.contentDocument?.URL === "about:blank") return;
    frameDoc = frame.contentDocument;
    if (!frameDoc?.documentElement) {
      document.getElementById("heat-preview-error").hidden = false;
      return;
    }
    render();
    frameDoc.fonts?.ready.then(render);
  });
  frame.src = frame.dataset.src;
  new ResizeObserver(() => { if (stageWidth !== stage.clientWidth) render(); }).observe(stage);
  fetch(root.dataset.source).then((response) => {
    if (!response.ok) throw new Error("No heatmap data");
    return response.json();
  }).then((result) => {
    data = result;
    fillSummary();
    render();
  }).catch(() => { status.textContent = "Heatmap data is unavailable."; });
}
