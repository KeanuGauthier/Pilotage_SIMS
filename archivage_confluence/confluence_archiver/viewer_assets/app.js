/*
 * automatic-confluence-archiving - offline viewer of a Confluence space archive.
 *
 * How it works
 * ------------
 * OPEN_ARCHIVE.html loads this file together with viewer/data/space.js and
 * viewer/data/index.js using <script defer>. Each data file calls caLoad() with
 * its payload. Full page records (viewer/data/contents/<ID>.js) and full-text
 * search chunks (viewer/data/search/<n>.js) are loaded on demand via <script>
 * tags so the viewer works directly from disk (file://) without a web server
 * (MDN: CORS request not HTTP).
 *
 * Security
 * --------
 * Everything coming from Confluence is treated as untrusted. Metadata is rendered
 * with textContent via h(). Rendered Confluence HTML goes through sanitizeHtml(),
 * which rebuilds the DOM from an allow-list of safe HTML and SVG elements (including
 * sanitized <svg><foreignObject> for Draw.io/Mermaid labels, local-only CSS url(),
 * and read-only checkboxes) following the OWASP XSS Prevention Cheat Sheet.
 * OPEN_ARCHIVE.html also enforces a strict Content-Security-Policy blocking all
 * network connections.
 *
 * Plain JavaScript, no external library, no build step.
 */
(function () {
  "use strict";

  var DATA_DIR = "viewer/data/";
  var PAGE_SIZE = 50;
  var SVG_NS = "http://www.w3.org/2000/svg";

  // ===================================================================== store
  // Text search helpers (viewer/search.js, loaded just before this file).
  var CASearch = window.CASearch;

  var store = {
    space: null,                        // viewer/data/space.js
    index: null,                        // viewer/data/index.js
    contents: Object.create(null),      // loaded full records by content ID
    searchText: Object.create(null),    // plain text by content ID (used for excerpts)
    searchFolded: Object.create(null),  // same text folded (lower case, no accents) for matching
    searchFilesLoaded: 0
  };

  window.caLoad = function (kind, first, second) {
    if (kind === "space") { store.space = first; }
    else if (kind === "index") { store.index = first; }
    else if (kind === "content" && first && first.id !== undefined) {
      store.contents[String(first.id)] = first;
    } else if (kind === "search" && second && typeof second === "object") {
      // searchFormat 2 stores readable text; older archives store it already folded (folding twice is harmless).
      Object.keys(second).forEach(function (id) {
        var text = String(second[id] || "");
        store.searchText[id] = text;
        store.searchFolded[id] = fold(text);
      });
      store.searchFilesLoaded += 1;
    }
  };

  function loadScript(src) {
    return new Promise(function (resolve, reject) {
      var script = document.createElement("script");
      script.src = src;
      script.async = true;
      script.onload = function () { script.remove(); resolve(); };
      script.onerror = function () { script.remove(); reject(new Error("Missing file: " + src)); };
      document.head.appendChild(script);
    });
  }

  var CONTENT_ID_RE = /^[A-Za-z0-9_-]+$/;

  function loadContent(id) {
    id = String(id);
    if (store.contents[id]) { return Promise.resolve(store.contents[id]); }
    if (!CONTENT_ID_RE.test(id)) { return Promise.reject(new Error("Invalid content ID")); }
    return loadScript(DATA_DIR + "contents/" + encodeURIComponent(id) + ".js").then(function () {
      if (!store.contents[id]) { throw new Error("The data file of content " + id + " is empty or damaged."); }
      return store.contents[id];
    });
  }

  var searchLoading = null;
  function loadSearchText(onProgress) {
    if (!searchLoading) {
      var total = store.index.searchFiles || 0;
      var chain = Promise.resolve();
      for (var n = 0; n < total; n++) {
        chain = chain.then(loadScript.bind(null, DATA_DIR + "search/" + n + ".js")).then(function () {
          if (onProgress) { onProgress(store.searchFilesLoaded, total); }
        });
      }
      searchLoading = chain;
    }
    return searchLoading;
  }
  function searchReady() { return store.searchFilesLoaded >= (store.index.searchFiles || 0); }

  // ============================================================== index & tree
  var items = [];
  var pages = [];
  var blogs = [];
  var byId = Object.create(null);
  var byTitleLower = Object.create(null);
  var byWebUi = Object.create(null);
  var byTinyUi = Object.create(null);
  var childrenById = Object.create(null);
  var rootPages = [];
  var treeOrderIds = [];
  var expandedTreeIds = new Set();

  var collator = new Intl.Collator(undefined, { sensitivity: "base", numeric: true });

  // Position in the page tree; blog posts (not in the tree) come after the pages.
  function treeRank(item) {
    return typeof item.treeOrder === "number" ? item.treeOrder : Number.MAX_SAFE_INTEGER;
  }

  function compareSiblingPages(a, b) {
    var ap = typeof a.position === "number" ? a.position : Number.MAX_SAFE_INTEGER;
    var bp = typeof b.position === "number" ? b.position : Number.MAX_SAFE_INTEGER;
    if (ap !== bp) { return ap - bp; }
    return collator.compare(a.title || "", b.title || "");
  }

  function normalizePathKey(p) {
    if (!p) { return ""; }
    return String(p).split("#")[0].split("?")[0].replace(/\/+$/, "").toLowerCase();
  }

  function prepareIndex() {
    var cols = store.index.columns;
    var homepageId = String(store.space.homepage_id || "");

    items = store.index.rows.map(function (row) {
      var item = {};
      cols.forEach(function (col, i) { item[col] = row[i]; });
      item.id = String(item.id);
      item.foldedTitle = fold(item.title || "");
      item.foldedLabels = (item.labels || []).map(fold);
      // "\u0001" separates the fields so that a quoted phrase never matches across title and labels.
      item.folded = [item.foldedTitle].concat(item.foldedLabels).join("\u0001");
      return item;
    });

    items.forEach(function (item) {
      byId[item.id] = item;
      if (item.type === "blogpost") {
        blogs.push(item);
      } else {
        pages.push(item);
        if (item.title) { byTitleLower[item.title.trim().toLowerCase()] = item.id; }
      }
      if (item.webui) { byWebUi[normalizePathKey(item.webui)] = item.id; }
      if (item.tinyui) { byTinyUi[normalizePathKey(item.tinyui)] = item.id; }
    });

    blogs.sort(function (a, b) { return String(b.created || "").localeCompare(String(a.created || "")); });

    pages.forEach(function (page) {
      var pid = page.parentId && byId[page.parentId] && byId[page.parentId].type === "page" ? page.parentId : "";
      if (pid) {
        if (!childrenById[pid]) { childrenById[pid] = []; }
        childrenById[pid].push(page);
      } else {
        rootPages.push(page);
      }
    });

    rootPages.sort(function (a, b) {
      if (a.id === homepageId && b.id !== homepageId) { return -1; }
      if (b.id === homepageId && a.id !== homepageId) { return 1; }
      return compareSiblingPages(a, b);
    });
    Object.keys(childrenById).forEach(function (pid) {
      childrenById[pid].sort(compareSiblingPages);
    });

    var visited = new Set();
    function walk(page, depth) {
      if (visited.has(page.id)) { return; }
      visited.add(page.id);
      page.depth = depth;
      page.treeOrder = treeOrderIds.length;
      treeOrderIds.push(page.id);
      if (depth === 0 && (page.id === homepageId || rootPages.length <= 5)) {
        expandedTreeIds.add(page.id);
      }
      (childrenById[page.id] || []).forEach(function (child) { walk(child, depth + 1); });
    }
    rootPages.forEach(function (p) { walk(p, 0); });
    pages.forEach(function (p) { if (!visited.has(p.id)) { walk(p, 0); } });
  }

  // =================================================================== helpers
  function h(tag, attrs) {
    var el = document.createElement(tag);
    if (attrs) {
      Object.keys(attrs).forEach(function (name) {
        var value = attrs[name];
        if (value === null || value === undefined || value === false) { return; }
        if (name === "class") { el.className = value; }
        else if (name === "text") { el.textContent = value; }
        else if (name.slice(0, 2) === "on") { el.addEventListener(name.slice(2), value); }
        else { el.setAttribute(name, value === true ? "" : String(value)); }
      });
    }
    appendAll(el, Array.prototype.slice.call(arguments, 2));
    return el;
  }

  function svgEl(tag, attrs, children) {
    var el = document.createElementNS(SVG_NS, tag);
    if (attrs) {
      Object.keys(attrs).forEach(function (k) { el.setAttribute(k, String(attrs[k])); });
    }
    (children || []).forEach(function (ch) { el.appendChild(ch); });
    return el;
  }

  function appendAll(el, children) {
    children.forEach(function (child) {
      if (Array.isArray(child)) { appendAll(el, child); return; }
      if (child === null || child === undefined || child === false || child === "") { return; }
      el.appendChild(child instanceof Node ? child : document.createTextNode(String(child)));
    });
    return el;
  }

  function clear(el) { while (el.firstChild) { el.removeChild(el.firstChild); } return el; }

  // Lower case without accents (one definition for the whole viewer: see viewer/search.js).
  function fold(text) { return CASearch.fold(text); }

  /** Fragment with *text*, the [start, end) *ranges* wrapped in <mark class="markClass">. */
  function highlightedText(text, ranges, markClass, collect) {
    var frag = document.createDocumentFragment();
    var last = 0;
    ranges.forEach(function (range) {
      if (range[0] > last) { frag.appendChild(document.createTextNode(text.slice(last, range[0]))); }
      var mark = h("mark", { class: markClass }, text.slice(range[0], range[1]));
      if (collect) { collect.push(mark); }
      frag.appendChild(mark);
      last = range[1];
    });
    if (last < text.length) { frag.appendChild(document.createTextNode(text.slice(last))); }
    return frag;
  }

  function plural(count, word) { return count + " " + word + (count === 1 ? "" : "s"); }

  function encodePath(path) { return String(path).split("/").map(encodeURIComponent).join("/"); }

  // Files of the archive (file:// links). Edge on Windows may open them in an empty window, or not at all, when
  // the click comes from this page (an address typed or pasted by the reader always works). On each click: the new
  // window stays tied to the viewer (rel="opener"), and the full address is copied, with a note saying how to
  // paste it if the file does not show.
  document.addEventListener("click", function (event) {
    var link = event.target && event.target.closest ? event.target.closest("a[href]") : null;
    if (!link || link.protocol !== "file:" || link.getAttribute("href").charAt(0) === "#") { return; }
    if (link.target === "_blank") { link.rel = "opener"; }
    var url = link.href;
    try {
      var area = document.createElement("textarea");
      area.value = url;
      area.setAttribute("readonly", "");
      area.style.cssText = "position:fixed;top:0;left:0;opacity:0";
      document.body.appendChild(area);
      area.select();
      document.execCommand("copy");
      document.body.removeChild(area);
    } catch (e) { /* not copied: the address is shown in the note */ }
    if (navigator.clipboard && navigator.clipboard.writeText) { navigator.clipboard.writeText(url).catch(function () { /* copied above */ }); }
    var old = document.getElementById("file-open-note");
    if (old) { old.parentNode.removeChild(old); }
    var note = document.createElement("div");
    note.id = "file-open-note";
    note.setAttribute("role", "status");
    note.style.cssText = "position:fixed;right:16px;bottom:16px;z-index:10000;max-width:560px;padding:12px 16px;" +
      "background:#172b4d;color:#fff;border-radius:6px;box-shadow:0 4px 16px rgba(0,0,0,.3);font-size:14px;line-height:1.5";
    var text = document.createElement("div");
    text.textContent = "File not showing? Its address is copied: open a new tab (Ctrl+T), paste it (Ctrl+V) and press Enter.";
    var field = document.createElement("input");
    field.type = "text";
    field.readOnly = true;
    field.value = url;
    field.style.cssText = "width:100%;margin-top:8px;box-sizing:border-box;font-size:12px";
    field.addEventListener("focus", function () { field.select(); });
    var close = document.createElement("button");
    close.type = "button";
    close.textContent = "Close";
    close.style.cssText = "margin-top:8px";
    close.addEventListener("click", function () { if (note.parentNode) { note.parentNode.removeChild(note); } });
    note.appendChild(text);
    note.appendChild(field);
    note.appendChild(close);
    document.body.appendChild(note);
    setTimeout(function () { if (note.parentNode) { note.parentNode.removeChild(note); } }, 20000);
  }, true);

  function hash(path, params) {
    var query = "";
    if (params) {
      var clean = new URLSearchParams();
      params.forEach(function (value, name) { if (value !== "" && value !== null) { clean.append(name, value); } });
      query = clean.toString();
    }
    return "#/" + path + (query ? "?" + query : "");
  }

  function paramsOf(obj) {
    var params = new URLSearchParams();
    Object.keys(obj).forEach(function (name) {
      if (obj[name] !== undefined && obj[name] !== null && obj[name] !== "") {
        params.set(name, obj[name]);
      }
    });
    return params;
  }

  var DATE_RE = /^(\d{4})-(\d{2})-(\d{2})(?:T(\d{2}):(\d{2})(?::\d{2}(?:\.\d+)?)?(Z|[+-]\d{2}:?\d{2})?)?/;
  function fmtDate(value) {
    var m = DATE_RE.exec(value || "");
    return m ? m[1] + "-" + m[2] + "-" + m[3] : (value || "");
  }
  function fmtDateTime(value) {
    var m = DATE_RE.exec(value || "");
    if (!m) { return value || ""; }
    var out = m[1] + "-" + m[2] + "-" + m[3];
    if (m[4]) { out += " " + m[4] + ":" + m[5]; }
    return out;
  }

  function fmtSize(bytes) {
    var size = Number(bytes);
    if (!isFinite(size) || size < 0) { return ""; }
    var units = ["bytes", "KB", "MB", "GB", "TB"];
    var unit = 0;
    while (size >= 1024 && unit < units.length - 1) { size /= 1024; unit += 1; }
    return (unit === 0 ? size : size.toFixed(1)) + " " + units[unit];
  }

  var AVATAR_COLORS = ["#0052cc", "#00875a", "#6554c0", "#ff5630", "#ff991f", "#00a3bf", "#5243aa", "#de350b", "#36b37e", "#172b4d"];
  function avatar(name, small, square) {
    var text = String(name || "?");
    var words = text.replace(/\(.*?\)/g, "").trim().split(/\s+/).filter(Boolean);
    var initials = words.length > 1 ? words[0][0] + words[words.length - 1][0] : text.slice(0, 2);
    var sum = 0;
    for (var i = 0; i < text.length; i++) { sum = (sum * 31 + text.charCodeAt(i)) % 9973; }
    var cls = "avatar" + (small ? " avatar-small" : "") + (square ? " space-avatar" : "");
    var el = h("span", { class: cls, title: text, "aria-hidden": "true" }, initials.toUpperCase());
    el.style.backgroundColor = AVATAR_COLORS[sum % AVATAR_COLORS.length];
    return el;
  }

  function userName(user) {
    if (!user) { return ""; }
    if (typeof user === "string") { return user; }
    return user.displayName || user.publicName || user.username || user.name || "";
  }

  function userNode(user, emptyText) {
    var name = userName(user);
    if (!name) { return h("span", { class: "muted" }, emptyText || "Unknown"); }
    return h("span", { class: "user" }, avatar(name, true, false), h("span", null, name));
  }

  // ====================================================== zoomable lightbox
  function openLightbox(contentNode, titleText, rawHref) {
    var scale = 1;
    var canvas = h("div", { class: "cf-lightbox-canvas" }, contentNode);
    var stage = h("div", { class: "cf-lightbox-stage" }, canvas);
    var zoomLabel = h("span", { class: "small", style: "min-width:44px;text-align:center" }, "100%");

    function applyZoom(next) {
      scale = Math.max(0.25, Math.min(5, next));
      canvas.style.transform = "scale(" + scale.toFixed(2) + ")";
      zoomLabel.textContent = Math.round(scale * 100) + "%";
    }

    function close() {
      document.removeEventListener("keydown", onKey);
      window.removeEventListener("mouseup", onMouseUp);
      overlay.remove();
    }

    function onKey(ev) {
      if (ev.key === "Escape") { close(); }
      else if (ev.key === "+" || ev.key === "=") { applyZoom(scale + 0.25); }
      else if (ev.key === "-") { applyZoom(scale - 0.25); }
      else if (ev.key === "0") { applyZoom(1); }
    }

    stage.addEventListener("wheel", function (ev) {
      ev.preventDefault();
      applyZoom(scale + (ev.deltaY < 0 ? 0.15 : -0.15));
    }, { passive: false });

    // Click-drag scrolling on stage
    var drag = null;
    stage.addEventListener("mousedown", function (ev) {
      if (ev.button !== 0) { return; }
      drag = { x: ev.clientX, y: ev.clientY, sl: stage.scrollLeft, st: stage.scrollTop };
      stage.classList.add("dragging");
    });
    stage.addEventListener("mousemove", function (ev) {
      if (!drag) { return; }
      stage.scrollLeft = drag.sl - (ev.clientX - drag.x);
      stage.scrollTop = drag.st - (ev.clientY - drag.y);
    });
    function onMouseUp() {
      if (drag) { drag = null; stage.classList.remove("dragging"); }
    }
    window.addEventListener("mouseup", onMouseUp);
    stage.addEventListener("click", function (ev) {
      if (ev.target === stage) { close(); }
    });

    var bar = h("div", { class: "cf-lightbox-bar" },
      h("span", { class: "cf-lightbox-title" }, titleText || "Diagram / Image"),
      h("button", { type: "button", class: "cf-lightbox-btn", onclick: function () { applyZoom(scale - 0.25); } }, "\u2212"),
      zoomLabel,
      h("button", { type: "button", class: "cf-lightbox-btn", onclick: function () { applyZoom(scale + 0.25); } }, "+"),
      h("button", { type: "button", class: "cf-lightbox-btn", onclick: function () { applyZoom(1); } }, "100%"),
      rawHref ? h("a", { href: rawHref, target: "_blank", class: "cf-lightbox-btn" }, "Open raw file") : null,
      h("button", { type: "button", class: "cf-lightbox-btn", onclick: close }, "Close \u00D7")
    );

    var overlay = h("div", { class: "cf-lightbox", role: "dialog", "aria-modal": "true" }, bar, stage);
    document.addEventListener("keydown", onKey);
    document.body.appendChild(overlay);
  }

  // =============================================== HTML + SVG sanitizer & links
  var ALLOWED_HTML_TAGS = new Set((
    "a abbr article aside b bdi bdo big blockquote br caption center cite code col colgroup " +
    "dd del details dfn div dl dt em figcaption figure footer font h1 h2 h3 h4 h5 h6 header hr " +
    "i ins kbd li main mark nav ol p pre q rp rt ruby s samp section small span strike strong " +
    "sub summary sup table tbody td tfoot th thead time tr tt u ul var wbr"
  ).split(" "));

  var ALLOWED_SVG_TAGS = new Set((
    "svg g path rect circle ellipse line polyline polygon text tspan defs lineargradient " +
    "radialgradient stop clippath mask pattern marker symbol title desc foreignobject use image switch"
  ).split(" "));

  var SVG_TAG_CASE = {
    lineargradient: "linearGradient",
    radialgradient: "radialGradient",
    clippath: "clipPath",
    foreignobject: "foreignObject"
  };

  var DROPPED_TAGS = new Set((
    "script style iframe frame frameset object embed applet noscript template " +
    "textarea select option link meta base canvas head animate set"
  ).split(" "));

  var ALLOWED_HTML_ATTRS = new Set((
    "class title align valign width height colspan rowspan color start type dir lang border " +
    "open role aria-label aria-expanded aria-selected aria-controls aria-hidden datetime"
  ).split(" "));

  var ALLOWED_DATA_ATTRS = new Set((
    "data-macro-name data-macro-id data-panel-type data-highlight-colour data-inline-task-id " +
    "data-layout data-username data-inline-comment-ref data-ref data-headerelements " +
    "data-numberedoutline data-minlevel data-maxlevel data-syntaxhighlighter-params " +
    "data-theme data-jira-key data-linked-resource-type data-linked-resource-default-alias data-title " +
    "data-pagetree-root data-pagetree-sort data-pagetree-reverse data-pagetree-depth data-pagetree-search data-pagetree-buttons " +
    // Refined Toolkit (tab names, text box type / size / colours)
    "data-name data-hash data-type data-size data-show-icon data-background-color data-text-color data-color data-icon"
  ).split(" "));

  var ALLOWED_SVG_ATTRS = new Set((
    "viewbox xmlns width height x y x1 y1 x2 y2 cx cy r rx ry d points fill stroke " +
    "stroke-width stroke-linecap stroke-linejoin stroke-miterlimit stroke-dasharray " +
    "stroke-dashoffset opacity fill-opacity stroke-opacity fill-rule clip-rule transform " +
    "text-anchor dominant-baseline font-size font-family font-weight dx dy offset " +
    "stop-color stop-opacity gradientunits gradienttransform marker-start marker-mid " +
    "marker-end markerwidth markerheight refx refy orient clip-path mask preserveaspectratio id"
  ).split(" "));

  var UNSAFE_CSS = /expression\s*\(|javascript:|behavior\s*:|-moz-binding|@import|position\s*:\s*fixed/i;
  var HIDDEN_STYLE_RE = /(^|;)\s*display\s*:\s*none/i;
  var HIDDEN_DECL_RE = /(^|;)\s*display\s*:\s*none\s*(!\s*important)?\s*(?=;|$)/gi;
  var LANG_BY_NAME = { english: "en", french: "fr", german: "de" };
  var PAGETREE_INPUTS = new Set(["rootPageId", "startDepth", "treeRequestId", "noRoot"]);
  var CSS_URL_RE = /url\(\s*("[^"]*"|'[^']*'|[^)]+?)\s*\)/gi;
  var SAFE_COLOR_RE = /^(#[0-9a-fA-F]{3,8}|rgb\(\s*\d+\s*,\s*\d+\s*,\s*\d+\s*\)|[a-zA-Z]{3,25})$/;
  var SAFE_DATA_IMAGE_RE = /^data:image\/(?:png|jpeg|jpg|gif|webp|bmp|svg\+xml)[;,]/i;

  var EMOTICONS = {
    smile: "\u{1F642}", sad: "\u{1F641}", tongue: "\u{1F61B}", biggrin: "\u{1F603}", wink: "\u{1F609}",
    thumbs_up: "\u{1F44D}", thumbs_down: "\u{1F44E}", information: "\u2139\uFE0F", check: "\u2705",
    tick: "\u2705", cross: "\u274C", error: "\u274C", warning: "\u26A0\uFE0F", plus: "\u2795",
    add: "\u2795", minus: "\u2796", forbidden: "\u26D4", help_16: "\u2753", question: "\u2753",
    lightbulb_on: "\u{1F4A1}", lightbulb: "\u{1F4A1}", star_yellow: "\u2B50", star_red: "\u2B50",
    star_green: "\u2B50", star_blue: "\u2B50", heart: "\u2764\uFE0F", broken_heart: "\u{1F494}"
  };

  function makeSanitizeContext(content) {
    var attByName = Object.create(null);
    (content.attachments || []).forEach(function (att) {
      var name = String(att.filename || att.title || "").trim().toLowerCase();
      var path = (att.archive || {}).path;
      if (name && path && (att.archive || {}).status === "ok") {
        attByName[name] = path;
      }
    });
    var assets = content.embedded_assets || {};
    var assetsByPath = Object.create(null);
    Object.keys(assets).forEach(function (rawUrl) {
      assetsByPath[rawUrl] = assets[rawUrl];
      try {
        var u = new URL(rawUrl, "https://placeholder.local");
        assetsByPath[u.pathname + u.search] = assets[rawUrl];
        assetsByPath[u.pathname] = assets[rawUrl];
      } catch (e) { /* ignore malformed URL */ }
    });
    return {
      contentId: String(content.id),
      attByName: attByName,
      assetsByPath: assetsByPath
    };
  }

  function resolveLocalAsset(rawUrl, context) {
    if (!rawUrl) { return null; }
    var u = String(rawUrl).trim();
    if (u.indexOf("attachments/") === 0 || u.indexOf("assets/") === 0) {
      // A file of the archive only: no "..", backslash or scheme that would reach other local files.
      return /(^|\/)(\.|%2e){2}(\/|$)|\\|:|%5c|%2f/i.test(u) ? null : u;
    }
    if (context.assetsByPath[u]) { return context.assetsByPath[u]; }
    try {
      var base = String(((store.space.archive || {}).confluence || {}).base_url || "https://placeholder.local");
      var parsed = new URL(u, base);
      var pq = parsed.pathname + parsed.search;
      if (context.assetsByPath[pq]) { return context.assetsByPath[pq]; }
      if (context.assetsByPath[parsed.pathname]) { return context.assetsByPath[parsed.pathname]; }

      var m = /\/download\/(?:attachments|thumbnails)\/(\d+)\/([^?#]+)/.exec(parsed.pathname);
      if (m && m[1] === context.contentId) {
        var decoded = decodeURIComponent(m[2]).trim().toLowerCase();
        if (context.attByName[decoded]) { return context.attByName[decoded]; }
      }
    } catch (e) { /* ignore */ }
    return null;
  }

  // Confluence writes its HTML as XHTML: an empty element can come out self-closed (the number of a
  // Refined "UI Step": <div class="rwui_item_number"/>, the icon of a tip panel: <span class="aui-icon"/>).
  // HTML reads "<div/>" as an opening tag only, so everything after it would end up inside the empty
  // element (squeezed steps, an empty tip, a language block swallowed by the previous one...).
  // Archives made before the archiver fixed this themselves are corrected here.
  var SELF_CLOSED_RE = /<([a-zA-Z][a-zA-Z0-9:._-]*)((?:\s+[^\s"'<>\/=]+(?:\s*=\s*(?:"[^"]*"|'[^']*'|[^\s"'<>]+))?)*)\s*\/>/g;
  var VOID_TAGS = { area: 1, base: 1, br: 1, col: 1, embed: 1, hr: 1, img: 1, input: 1, link: 1, meta: 1,
    param: 1, source: 1, track: 1, wbr: 1 };

  function expandSelfClosedTags(htmlText) {
    if (htmlText.indexOf("/>") < 0) { return htmlText; }
    return htmlText.replace(SELF_CLOSED_RE, function (all, tag, attrs) {
      return VOID_TAGS[tag.toLowerCase()] ? all : "<" + tag + attrs + "></" + tag + ">";
    });
  }

  function sanitizeHtml(htmlText, context) {
    var doc = new DOMParser().parseFromString("<!DOCTYPE html><html><body>" + expandSelfClosedTags(String(htmlText || "")), "text/html");
    var out = document.createDocumentFragment();
    copyChildren(doc.body, out, context || { contentId: "", attByName: {}, assetsByPath: {} }, false);
    return out;
  }

  function copyChildren(source, target, context, inSvg) {
    Array.prototype.forEach.call(source.childNodes, function (node) {
      var clean = cleanNode(node, context, inSvg);
      if (clean) { target.appendChild(clean); }
    });
  }

  // A <button> whose text is a title (Expand / UI Expand, a collapsible header, a link styled as a
  // button) is kept as text; the other buttons ("Filter", "Today", "Export to CSV", "Attend"...) only
  // act through a script and mean nothing offline.
  var TITLE_BUTTON_RE = /(title|expand|toggle|header|heading|summary|aui-button-link|-link\b)/i;

  function isTitleButton(node) {
    var parent = node.parentElement;
    return TITLE_BUTTON_RE.test(node.getAttribute("class") || "") ||
      !!(parent && /\b(expand-control|rwui_expandable_item)/.test(parent.getAttribute("class") || ""));
  }

  // A few add-ons write no HTML for their content: a script draws it from data attributes. The
  // viewer turns those attributes into the plain HTML the script would have drawn, then sanitizes it
  // like any other markup. undefined: not such a node.
  //  - Refined Toolkit UI Image: div.rw_ui_image[data-image-url] (+ alt text, tooltip, link, title);
  //  - Linking for Confluence (Link To / Link Window): span.linking-data[data-linking='{"linkText","linkURL"}'].
  function rebuildScriptOnlyNode(node, context) {
    var cls = " " + (node.getAttribute("class") || "") + " ";
    var doc = node.ownerDocument;
    if (cls.indexOf(" rw_ui_image ") >= 0 && node.getAttribute("data-image-url")) {
      var img = doc.createElement("img");
      img.setAttribute("src", node.getAttribute("data-image-url"));
      img.setAttribute("alt", node.getAttribute("data-image-alt-text") || node.getAttribute("data-title") || "");
      if (node.getAttribute("data-image-info")) { img.setAttribute("title", node.getAttribute("data-image-info")); }
      var height = /^(\d+)px$/.exec(node.getAttribute("data-height") || "");
      if (height) { img.setAttribute("height", height[1]); }
      var figure = doc.createElement("figure");
      figure.setAttribute("class", "cf-rui-image");
      var holder = figure;
      if (node.getAttribute("data-link-url")) {
        holder = doc.createElement("a");
        holder.setAttribute("href", node.getAttribute("data-link-url"));
        figure.appendChild(holder);
      }
      holder.appendChild(img);
      if (node.getAttribute("data-title")) {
        var caption = doc.createElement("figcaption");
        caption.textContent = node.getAttribute("data-title");
        figure.appendChild(caption);
      }
      return cleanNode(figure, context, false);
    }
    if (cls.indexOf(" linking-data ") >= 0 && node.getAttribute("data-linking")) {
      var data;
      try { data = JSON.parse(node.getAttribute("data-linking")); } catch (e) { return null; }
      if (!data || !data.linkText) { return null; }
      var a = doc.createElement(data.linkURL ? "a" : "span");
      if (data.linkURL) { a.setAttribute("href", String(data.linkURL)); }
      if (data.title) { a.setAttribute("title", String(data.title)); }
      a.textContent = String(data.linkText);
      return cleanNode(a, context, false);
    }
    return undefined;
  }

  function cleanNode(node, context, inSvg) {
    if (node.nodeType === Node.TEXT_NODE) { return document.createTextNode(node.nodeValue); }
    if (node.nodeType !== Node.ELEMENT_NODE) { return null; }
    var tag = node.tagName.toLowerCase();
    // Forms and buttons are never kept as such (nothing can be sent offline), but what they hold is:
    // an Expand or UI Expand title is a <button>, a link may sit in a <form>. A form becomes a div,
    // a button a span with its classes (the viewer makes titles clickable again); only the buttons
    // of a widget's toolbar ("Today", "Next", "Add event"...) are dropped, they mean nothing offline.
    if (tag === "form") { tag = "div"; }
    if (tag === "button") {
      if (!isTitleButton(node)) { return null; }
      tag = /\brwui_/.test(node.getAttribute("class") || "") ? "div" : "span";
    }
    if (DROPPED_TAGS.has(tag)) { return null; }
    if (!inSvg) {
      var rebuilt = rebuildScriptOnlyNode(node, context);
      if (rebuilt !== undefined) { return rebuilt; }
    }

    if (tag === "math") { return cleanMathNode(node); }
    if (tag === "svg" || (inSvg && ALLOWED_SVG_TAGS.has(tag))) {
      return cleanSvgNode(node, tag, context);
    }
    if (inSvg) { return null; }

    // Preserve checkboxes and radio buttons (checklists, ConfiForms, task macros) as safe read-only visuals
    if (tag === "input") {
      var inputType = (node.getAttribute("type") || "").toLowerCase();
      var langOption = /^option-(english|french|german)-content$/.exec(node.getAttribute("id") || "");
      if (inputType === "radio" && langOption) {
        // "Language Filter" user macro: replaced by the viewer's language switcher (enhanceLanguageAreas)
        return h("span", { class: "cf-lang-option", "data-cf-lang-option": LANG_BY_NAME[langOption[1]] });
      }
      if (inputType === "hidden") {
        // Page Tree placeholder: its parameters (root page, depth, sort) are kept for enhancePageTrees()
        var inputName = node.getAttribute("name") || "";
        return PAGETREE_INPUTS.has(inputName)
          ? h("span", { class: "cf-pagetree-param", hidden: true, "data-name": inputName, "data-value": node.getAttribute("value") || "" })
          : null;
      }
      if (inputType === "checkbox" || inputType === "radio") {
        var isChecked = node.hasAttribute("checked");
        var marks = inputType === "radio" ? ["\u25c9", "\u25cb"] : ["\u2611", "\u2610"];
        return h("span", {
          class: "cf-checkbox" + (isChecked ? " checked" : ""),
          role: "img",
          "aria-label": isChecked ? "Checked" : "Unchecked"
        }, isChecked ? marks[0] : marks[1]);
      }
      return null;
    }

    if (tag === "img") { return cleanImage(node, context); }
    if (tag === "video" || tag === "audio" || tag === "source") { return cleanMediaNode(node, tag, context); }

    if (!ALLOWED_HTML_TAGS.has(tag)) {
      var frag = document.createDocumentFragment();
      copyChildren(node, frag, context, false);
      return frag;
    }

    var el = document.createElement(tag);
    Array.prototype.forEach.call(node.attributes, function (attr) {
      var name = attr.name.toLowerCase();
      if (name === "style") {
        var css = cleanStyle(attr.value, context);
        // Content hidden with an inline "display: none" is usually shown by a macro's JavaScript,
        // which does not run offline: keep it reachable ("Show hidden parts" button, search).
        if (HIDDEN_STYLE_RE.test(css)) {
          css = css.replace(HIDDEN_DECL_RE, "").replace(/^[\s;]+|[\s;]+$/g, "");
          el.setAttribute("data-cf-hidden", "1");
        }
        if (css) { el.setAttribute("style", css); }
      } else if (name === "id" || name === "name") {
        var anchorVal = String(attr.value || "").trim();
        if (anchorVal) { el.setAttribute("data-cf-anchor", anchorVal); }
      } else if (ALLOWED_HTML_ATTRS.has(name) || ALLOWED_DATA_ATTRS.has(name)) {
        el.setAttribute(name, attr.value);
      }
    });

    // Preserve Confluence colored table cells (data-highlight-colour) even without Confluence JS
    if (tag === "td" || tag === "th") {
      var hl = node.getAttribute("data-highlight-colour");
      if (hl && SAFE_COLOR_RE.test(hl.trim()) && !el.style.backgroundColor) {
        el.style.backgroundColor = hl.trim();
      }
    }

    if (tag === "a") { cleanLink(node.getAttribute("href"), el, context); }
    copyChildren(node, el, context, false);

    if (tag === "table" && !el.classList.contains("sectionMacro") &&
        (!node.parentElement || !node.parentElement.classList.contains("table-wrap"))) {
      var wrap = h("div", { class: "table-wrap" });
      wrap.appendChild(el);
      return wrap;
    }
    return el;
  }

  // MathML (formulas converted at export by latex2mathml, displayed natively by the browser):
  // presentation elements only; no links, no actions, no embedded HTML/SVG.
  var MATHML_NS = "http://www.w3.org/1998/Math/MathML";
  var ALLOWED_MATHML_TAGS = new Set((
    "math mrow mi mn mo ms mtext mspace msub msup msubsup mfrac msqrt mroot mover munder munderover " +
    "mtable mtr mtd mlabeledtr mstyle mpadded mphantom menclose merror mfenced mmultiscripts mprescripts none semantics"
  ).split(" "));
  var ALLOWED_MATHML_ATTRS = new Set((
    "display mathvariant displaystyle scriptlevel stretchy fence separator lspace rspace accent accentunder " +
    "columnalign rowalign columnspacing rowspacing columnlines rowlines frame linethickness open close separators " +
    "width height depth voffset notation dir minsize maxsize movablelimits symmetric largeop form align mathsize"
  ).split(" "));

  function cleanMathNode(node) {
    var tag = node.tagName.toLowerCase();
    if (!ALLOWED_MATHML_TAGS.has(tag)) { return null; } // annotation(-xml), maction, mglyph...: dropped
    var el = document.createElementNS(MATHML_NS, tag);
    Array.prototype.forEach.call(node.attributes, function (attr) {
      var name = attr.name.toLowerCase();
      if (ALLOWED_MATHML_ATTRS.has(name)) { el.setAttribute(name, attr.value); }
      else if ((name === "mathcolor" || name === "mathbackground") && SAFE_COLOR_RE.test(attr.value.trim())) {
        el.setAttribute(name, attr.value.trim());
      }
    });
    Array.prototype.forEach.call(node.childNodes, function (child) {
      if (child.nodeType === Node.TEXT_NODE) { el.appendChild(document.createTextNode(child.nodeValue)); }
      else if (child.nodeType === Node.ELEMENT_NODE) {
        var clean = cleanMathNode(child);
        if (clean) { el.appendChild(clean); }
      }
    });
    return el;
  }

  function cleanSvgNode(node, lowerTag, context) {
    var svgTag = SVG_TAG_CASE[lowerTag] || lowerTag;
    var el = document.createElementNS(SVG_NS, svgTag);
    Array.prototype.forEach.call(node.attributes, function (attr) {
      var rawName = attr.name;
      var lower = rawName.toLowerCase();
      if (lower === "style") {
        var css = cleanStyle(attr.value, context);
        if (css) { el.setAttribute("style", css); }
      } else if ((lower === "href" || lower === "xlink:href") && lowerTag === "use") {
        var ref = String(attr.value || "").trim();
        if (ref.charAt(0) === "#") { el.setAttribute("href", "#cfsvg-" + ref.slice(1)); }
      } else if ((lower === "href" || lower === "xlink:href") && lowerTag === "image") {
        var imgVal = String(attr.value || "").trim();
        var local = resolveLocalAsset(imgVal, context);
        if (local) { el.setAttribute("href", encodePath(local)); }
        else if (SAFE_DATA_IMAGE_RE.test(imgVal)) { el.setAttribute("href", imgVal); }
      } else if (ALLOWED_SVG_ATTRS.has(lower)) {
        var val = String(attr.value || "");
        if (lower === "id") { val = "cfsvg-" + val; }
        else if (/url\(#/.test(val)) { val = val.replace(/url\(#([^)]+)\)/g, "url(#cfsvg-$1)"); }
        el.setAttribute(rawName === "viewbox" ? "viewBox" : rawName, val);
      }
    });
    // Draw.io & Mermaid SVG labels live inside <foreignObject><div>...</div></foreignObject>:
    // sanitize HTML children with our strict HTML allow-list (inSvg = false).
    copyChildren(node, el, context, lowerTag !== "foreignobject");
    return el;
  }

  function cleanStyle(css, context) {
    var kept = [];
    String(css || "").split(";").forEach(function (rule) {
      var trimmed = rule.trim();
      if (!trimmed || UNSAFE_CSS.test(trimmed)) { return; }
      if (/url\s*\(/i.test(trimmed)) {
        var safeRule = true;
        var rewritten = trimmed.replace(CSS_URL_RE, function (_m, raw) {
          var u = String(raw || "").trim().replace(/^["']|["']$/g, "").trim();
          if (SAFE_DATA_IMAGE_RE.test(u)) { return 'url("' + u + '")'; }
          var local = context ? resolveLocalAsset(u, context) : null;
          if (local) { return 'url("' + encodePath(local) + '")'; }
          safeRule = false;
          return "";
        });
        if (safeRule) { kept.push(rewritten); }
      } else {
        kept.push(trimmed);
      }
    });
    return kept.join(";");
  }

  function jiraFallbackIcon(altText) {
    var n = fold(altText);
    var color = "#4bade8";
    if (/bug|defect|anomalie|fehler/.test(n)) { color = "#e5493a"; }
    else if (/stor|recit/.test(n)) { color = "#63ba3c"; }
    else if (/epic|epopee/.test(n)) { color = "#904ee2"; }
    else if (/high|blocker|critical|critique/.test(n)) { color = "#de350b"; }
    else if (/low|minor|trivial/.test(n)) { color = "#36b37e"; }
    var icon = svgEl("svg", { viewBox: "0 0 14 14", width: 14, height: 14, "aria-hidden": "true" }, [
      svgEl("rect", { width: 14, height: 14, rx: 3, fill: color }),
      svgEl("circle", { cx: 7, cy: 7, r: 3, fill: "#ffffff" })
    ]);
    return h("span", { class: "cf-jira-icon", title: altText || "Jira icon" }, icon);
  }

  function cleanImage(node, context) {
    var rawSrc = node.getAttribute("data-image-src") || node.getAttribute("src") || "";
    var alt = node.getAttribute("alt") || node.getAttribute("title") || "";
    var cls = node.getAttribute("class") || "";

    var local = resolveLocalAsset(rawSrc, context);
    if (!local && SAFE_DATA_IMAGE_RE.test(rawSrc.trim())) {
      var dataImg = h("img", { src: rawSrc.trim(), alt: alt, loading: "lazy", class: "cf-zoomable" });
      copyDimensions(node, dataImg);
      dataImg.addEventListener("click", function () {
        openLightbox(h("img", { src: rawSrc.trim(), alt: alt }), alt, null);
      });
      return dataImg;
    }
    if (!local && (/emoticon/.test(cls) || /\/images\/icons\/emoticons\//.test(rawSrc))) {
      var emoName = (rawSrc.split("?")[0].split("/").pop() || "").replace(/\.\w+$/, "");
      return document.createTextNode(EMOTICONS[emoName] || alt || "(" + emoName + ")");
    }
    if (!local && (/\bicon\b|jira-icon/.test(cls) || /\/images\/icons\//.test(rawSrc) ||
        (node.parentElement && node.parentElement.classList.contains("jira-issue")))) {
      return jiraFallbackIcon(alt);
    }
    if (!local) {
      return missingImagePlaceholder(node, alt);
    }

    var encoded = encodePath(local);
    var isSmallIcon = /emoticon|\bicon\b/.test(cls);
    var img = h("img", { src: encoded, alt: alt, loading: "lazy" });
    img.setAttribute("class", (cls ? cls + " " : "") + (isSmallIcon ? "" : "cf-zoomable"));
    copyDimensions(node, img);
    if (isSmallIcon) { return img; }

    img.addEventListener("click", function (ev) {
      ev.preventDefault();
      openLightbox(h("img", { src: encoded, alt: alt }), alt || local.split("/").pop(), encoded);
    });
    return img;
  }

  // An image that is not in the archive: a one-line box (icon + text, cut with "..." when the room is
  // short, full text in the tooltip). For a small image (an icon, a logo...) only the icon is shown;
  // fitContent() also switches to the icon when the box ends up in a narrow place.
  var MISSING_IMAGE_COMPACT_PX = 64;

  var SMALL_IMAGE_CLASS_RE = /(avatar|userlogo|user-logo|profile|logo|emoticon|icon)/i;

  function missingImagePlaceholder(node, alt) {
    // A file shown as a thumbnail (View File, attachments): name the file, not its preview picture.
    var link = node.parentElement && node.parentElement.closest("a");
    var fileName = link ? (link.getAttribute("data-linked-resource-default-alias") || link.getAttribute("aria-label") || "") : "";
    if (fileName) { alt = fileName; }
    var label = "Image not available offline" + (alt ? ": " + alt : "");
    var declared = ["width", "height"].map(function (dim) {
      return parseFloat(node.getAttribute(dim) || node.getAttribute("data-" + dim) || "") || 0;
    });
    var small = declared.some(function (n) { return n > 0 && n <= MISSING_IMAGE_COMPACT_PX; }) ||
      (!fileName && SMALL_IMAGE_CLASS_RE.test(node.getAttribute("class") || ""));
    var icon = svgEl("svg", { viewBox: "0 0 16 16", width: 14, height: 14, class: "missing-image-icon", "aria-hidden": "true" }, [
      svgEl("rect", { x: 1.5, y: 2.5, width: 13, height: 11, rx: 1.5, fill: "none", stroke: "currentColor", "stroke-width": 1.3 }),
      svgEl("circle", { cx: 5.5, cy: 6, r: 1.3, fill: "currentColor" }),
      svgEl("path", { d: "M2.5 12l3.5-3.5 2.5 2.5 2-2 3 3", fill: "none", stroke: "currentColor", "stroke-width": 1.3 }),
      svgEl("path", { d: "M2 14L14 2", stroke: "currentColor", "stroke-width": 1.3 })
    ]);
    return h("span", { class: "missing-image" + (small ? " is-compact" : ""), title: label, role: "img", "aria-label": label },
      icon, h("span", { class: "missing-image-text" }, label));
  }

  function copyDimensions(source, target) {
    ["width", "height"].forEach(function (dim) {
      var val = source.getAttribute(dim);
      if (val && /^\d+(\.\d+)?(px|%)?$/.test(val.trim())) {
        target.setAttribute(dim, val.trim().replace("px", ""));
      }
    });
    // Confluence often sizes an image by its height only (e.g. height="250" when inserted in the editor).
    // The stylesheet's "height: auto" (needed to keep the ratio of width-sized images) would then show the
    // image at its full natural size: cap the height instead, the width follows the image's ratio.
    var heightAttr = target.getAttribute("height");
    if (target.tagName === "IMG" && heightAttr && !target.getAttribute("width") && /^\d+(\.\d+)?$/.test(heightAttr)) {
      target.style.maxHeight = heightAttr + "px";
    }
  }

  function cleanMediaNode(node, tag, context) {
    var src = resolveLocalAsset(node.getAttribute("src") || "", context);
    if (!src && tag === "source") { return null; }
    var el = document.createElement(tag);
    if (src) { el.setAttribute("src", encodePath(src)); }
    if (tag === "video" || tag === "audio") { el.setAttribute("controls", ""); }
    if (tag !== "source") { copyChildren(node, el, context, false); }
    return el;
  }

  function isConfluenceServerUrl(href) {
    var base = String(((store.space.archive || {}).confluence || {}).base_url || "").replace(/\/+$/, "").toLowerCase();
    if (!base) { return false; }
    try {
      var u = new URL(href, base);
      var b = new URL(base);
      return u.origin.toLowerCase() === b.origin.toLowerCase();
    } catch (e) { return false; }
  }

  function resolveConfluencePageTarget(href) {
    try {
      var base = String(((store.space.archive || {}).confluence || {}).base_url || "https://placeholder.local");
      var u = new URL(href, base);
      if (href.indexOf("http") === 0 && !isConfluenceServerUrl(href)) { return null; }

      var anchor = u.hash ? decodeURIComponent(u.hash.slice(1)) : "";
      var pageIdParam = u.searchParams.get("pageId") || u.searchParams.get("contentId");
      if (pageIdParam && byId[pageIdParam]) { return { id: pageIdParam, anchor: anchor }; }

      var spacesMatch = /\/spaces\/[^/]+\/(?:pages|blog\/\d+\/\d+\/\d+)\/(\d+)(?:\/|$)/.exec(u.pathname);
      if (spacesMatch && byId[spacesMatch[1]]) { return { id: spacesMatch[1], anchor: anchor }; }

      var ctxPath = "";
      try { ctxPath = new URL(base).pathname.replace(/\/+$/, ""); } catch (e2) { /* ignore */ }
      var relPath = u.pathname;
      if (ctxPath && relPath.toLowerCase().indexOf(ctxPath.toLowerCase() + "/") === 0) {
        relPath = relPath.slice(ctxPath.length);
      }

      var norm = normalizePathKey(relPath);
      if (byWebUi[norm]) { return { id: byWebUi[norm], anchor: anchor }; }
      if (byTinyUi[norm]) { return { id: byTinyUi[norm], anchor: anchor }; }

      var dispMatch = /^\/display\/([^/]+)\/([^/?#]+)\/?$/.exec(relPath);
      if (dispMatch) {
        var spaceKey = decodeURIComponent(dispMatch[1]).toLowerCase();
        var myKey = String((store.space.space || {}).key || "").toLowerCase();
        if (spaceKey === myKey) {
          var decodedTitle = decodeURIComponent(dispMatch[2].replace(/\+/g, " ")).trim().toLowerCase();
          if (byTitleLower[decodedTitle]) { return { id: byTitleLower[decodedTitle], anchor: anchor }; }
        }
      }
    } catch (e) { /* ignore */ }
    return null;
  }

  function cleanLink(href, el, context) {
    href = String(href || "").trim();
    if (!href) { return; }

    if (href.charAt(0) === "#") {
      var localAnchor = decodeURIComponent(href.slice(1));
      if (context.contentId) {
        el.setAttribute("href", hash("page/" + context.contentId, paramsOf({ anchor: localAnchor })));
      }
      el.addEventListener("click", function (ev) {
        if (scrollToContentAnchor(localAnchor)) { ev.preventDefault(); }
      });
      return;
    }

    var localAsset = resolveLocalAsset(href, context);
    if (localAsset) {
      el.setAttribute("href", encodePath(localAsset));
      el.setAttribute("target", "_blank");
      return;
    }

    var pageTarget = resolveConfluencePageTarget(href);
    if (pageTarget) {
      el.setAttribute("href", hash("page/" + pageTarget.id, paramsOf({ anchor: pageTarget.anchor })));
      return;
    }

    if (href.charAt(0) === "/" || isConfluenceServerUrl(href)) {
      el.classList.add("unarchived-confluence-link");
      el.setAttribute("title", "Link to the former Confluence server (not in this space archive): " + href);
      return;
    }

    if (/^(https?:|mailto:)/i.test(href)) {
      el.setAttribute("href", href);
      el.setAttribute("target", "_blank");
      el.setAttribute("rel", "noopener noreferrer");
      el.classList.add("external");
    }
  }

  function scrollToContentAnchor(anchorName) {
    if (!anchorName) { return false; }
    var candidates = document.querySelectorAll("[data-cf-anchor]");
    var lower = anchorName.toLowerCase();
    for (var i = 0; i < candidates.length; i++) {
      var val = candidates[i].getAttribute("data-cf-anchor") || "";
      if (val === anchorName || val.toLowerCase() === lower) {
        candidates[i].scrollIntoView({ behavior: "smooth", block: "start" });
        return true;
      }
    }
    return false;
  }

  // ============================================ offline macro reactivation
  function admonitionIcon(kind) {
    var color = kind === "tip" ? "#00875a" : (kind === "note" ? "#ff991f" : (kind === "warning" ? "#de350b" : "#0052cc"));
    if (kind === "tip") {
      return svgEl("svg", { viewBox: "0 0 18 18", class: "cf-admonition-icon", "aria-hidden": "true" }, [
        svgEl("circle", { cx: 9, cy: 9, r: 8, fill: color }),
        svgEl("path", { d: "M5.5 9.3l2.3 2.3 4.7-4.8", fill: "none", stroke: "#fff", "stroke-width": 2, "stroke-linecap": "round", "stroke-linejoin": "round" })
      ]);
    }
    if (kind === "note" || kind === "warning") {
      return svgEl("svg", { viewBox: "0 0 18 18", class: "cf-admonition-icon", "aria-hidden": "true" }, [
        svgEl("path", { d: "M9 1.5L17 16H1L9 1.5z", fill: color }),
        svgEl("path", { d: "M9 6.5v4.2M9 13v.8", fill: "none", stroke: "#fff", "stroke-width": 2, "stroke-linecap": "round" })
      ]);
    }
    return svgEl("svg", { viewBox: "0 0 18 18", class: "cf-admonition-icon", "aria-hidden": "true" }, [
      svgEl("circle", { cx: 9, cy: 9, r: 8, fill: color }),
      svgEl("path", { d: "M9 8v5M9 5v.8", fill: "none", stroke: "#fff", "stroke-width": 2, "stroke-linecap": "round" })
    ]);
  }

  // Text a reader sees in an element: without the parts hidden inline or by a "hidden" class, the
  // "Expand source" controls of a code panel and the viewer's missing-image placeholders.
  var INVISIBLE_TEXT_SEL = "[data-cf-hidden], [hidden], .hidden, .aui-hide, .expand-control, .collapse-source, " +
    ".collapse-spinner-wrapper, .missing-image, .aui-icon, [style*='display:none'], [style*='display: none']";

  function visibleText(el) {
    var copy = el.cloneNode(true);
    Array.prototype.forEach.call(copy.querySelectorAll(INVISIBLE_TEXT_SEL), function (n) { n.parentNode.removeChild(n); });
    return (copy.textContent || "").replace(/\s+/g, " ").trim();
  }

  function ensureHeadingAnchors(container) {
    var headings = container.querySelectorAll("h1, h2, h3, h4, h5, h6");
    var used = new Set();
    var list = [];
    Array.prototype.forEach.call(headings, function (hd, idx) {
      var text = visibleText(hd);
      if (!text) { return; }
      var anchor = hd.getAttribute("data-cf-anchor");
      if (!anchor) {
        var slug = fold(text).replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "") || ("section-" + idx);
        anchor = used.has(slug) ? slug + "-" + idx : slug;
        hd.setAttribute("data-cf-anchor", anchor);
      }
      used.add(anchor);
      list.push({ level: parseInt(hd.tagName.slice(1), 10), text: text, anchor: anchor, el: hd });
    });
    return list;
  }

  function enhanceClientSideToc(container, headings) {
    Array.prototype.forEach.call(container.querySelectorAll(".toc-macro"), function (toc) {
      if (toc.querySelector("li")) { return; } // already populated server-side
      var allowed = (toc.getAttribute("data-headerelements") || "H1,H2,H3,H4").toUpperCase().split(/[,\s]+/);
      var allowedLevels = new Set(allowed.map(function (t) { return parseInt(t.replace("H", ""), 10); }).filter(Boolean));
      var numbered = toc.getAttribute("data-numberedoutline") === "true";
      var matching = headings.filter(function (hd) { return allowedLevels.has(hd.level); });
      if (!matching.length) { return; }
      var minLevel = matching.reduce(function (m, hd) { return Math.min(m, hd.level); }, 6);
      var listTag = numbered ? "ol" : "ul";
      var root = h(listTag, null);
      matching.forEach(function (hd) {
        var li = h("li", { style: "margin-left:" + ((hd.level - minLevel) * 16) + "px" },
          h("a", {
            href: "#" + encodeURIComponent(hd.anchor),
            onclick: function (ev) { ev.preventDefault(); scrollToContentAnchor(hd.anchor); }
          }, hd.text)
        );
        root.appendChild(li);
      });
      clear(toc);
      toc.appendChild(root);
    });
  }

  // Lightweight zero-dependency code tokenizer (produces DOM spans, never innerHTML)
  var CODE_TOKEN_RE = /(\/\/[^\n]*|#[^\n]*|--[^\n]*|\/\*[\s\S]*?\*\/|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|`(?:\\.|[^`\\])*`|\b(?:function|return|const|let|var|if|else|for|while|switch|case|break|continue|class|def|import|from|export|async|await|try|catch|except|finally|raise|throw|new|null|None|true|True|false|False|public|private|protected|static|void|int|string|boolean|SELECT|FROM|WHERE|JOIN|LEFT|RIGHT|INNER|ORDER|GROUP|BY|INSERT|INTO|UPDATE|DELETE|CREATE|TABLE|AND|OR|NOT|AS|IN|LIMIT)\b|\b\d+(?:\.\d+)?\b|<\/?[A-Za-z][A-Za-z0-9:_-]*>)/g;

  function highlightCodeToFragment(codeText) {
    var frag = document.createDocumentFragment();
    var last = 0;
    var m;
    CODE_TOKEN_RE.lastIndex = 0;
    while ((m = CODE_TOKEN_RE.exec(codeText)) !== null) {
      if (m.index > last) { frag.appendChild(document.createTextNode(codeText.slice(last, m.index))); }
      var tok = m[0];
      var cls = "tok-keyword";
      if (/^(\/\/|#|\/\*|--)/.test(tok)) { cls = "tok-comment"; }
      else if (/^["'`]/.test(tok)) { cls = "tok-string"; }
      else if (/^\d/.test(tok)) { cls = "tok-number"; }
      else if (/^</.test(tok)) { cls = "tok-tag"; }
      frag.appendChild(h("span", { class: cls }, tok));
      last = m.index + tok.length;
    }
    if (last < codeText.length) { frag.appendChild(document.createTextNode(codeText.slice(last))); }
    return frag;
  }

  function copyToClipboard(text, btn) {
    function done() {
      var old = btn.textContent;
      btn.textContent = "Copied!";
      setTimeout(function () { btn.textContent = old; }, 1400);
    }
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(text).then(done).catch(fallback);
    } else {
      fallback();
    }
    function fallback() {
      var ta = h("textarea", { style: "position:fixed;opacity:0" }, text);
      document.body.appendChild(ta);
      ta.select();
      try { document.execCommand("copy"); done(); } catch (e) { /* ignore */ }
      ta.remove();
    }
  }

  function enhanceCodeBlocks(container) {
    var pres = container.querySelectorAll("pre.syntaxhighlighter-pre, .codeContent pre");
    Array.prototype.forEach.call(pres, function (pre) {
      if (pre.dataset.cfEnhanced) { return; }
      var rawText = pre.textContent || "";
      var paramsStr = pre.getAttribute("data-syntaxhighlighter-params") || "";
      var brushM = /brush\s*:\s*([a-zA-Z0-9+#_-]+)/i.exec(paramsStr);
      var lang = brushM ? brushM[1] : "code";
      var hideGutter = /gutter\s*:\s*false/i.test(paramsStr);
      var firstLineM = /first-line\s*:\s*(\d+)/i.exec(paramsStr);
      var firstLine = firstLineM ? parseInt(firstLineM[1], 10) : 1;
      var collapsed = /collapse\s*:\s*true/i.test(paramsStr);

      var lines = rawText.replace(/\r\n/g, "\n").split("\n");
      if (lines.length > 1 && lines[lines.length - 1] === "") { lines.pop(); }
      var showGutter = !hideGutter && lines.length >= 2;

      var newPre = h("pre", { class: "cf-code-pre" });
      newPre.dataset.cfEnhanced = "1";
      newPre.appendChild(highlightCodeToFragment(lines.join("\n")));

      var body = h("div", { class: "cf-code-body" + (collapsed ? " collapsed" : "") },
        showGutter
          ? h("div", { class: "cf-code-gutter", "aria-hidden": "true" },
              lines.map(function (_l, i) { return String(firstLine + i); }).join("\n"))
          : null,
        newPre
      );

      var toggleBtn = collapsed
        ? h("button", {
            type: "button",
            class: "cf-code-btn cf-code-toggle",
            onclick: function () {
              var isHidden = body.classList.toggle("collapsed");
              toggleBtn.textContent = isHidden ? "Expand code" : "Collapse";
            }
          }, "Expand code")
        : null;

      var copyBtn = h("button", {
        type: "button",
        class: "cf-code-btn",
        onclick: function () { copyToClipboard(rawText, copyBtn); }
      }, "Copy");

      // Confluence wraps the code in its own panel (div.code > .codeHeader + .codeContent > pre).
      // Replace that whole panel so the block has one frame and one toolbar carrying the panel title.
      var contentEl = pre.parentElement;
      var panel = contentEl && contentEl.classList.contains("codeContent") ? contentEl.parentElement : null;
      if (panel && (!panel.classList.contains("code") || !container.contains(panel) ||
          panel.querySelectorAll("pre").length !== 1)) { panel = null; }
      var headerEl = panel ? panel.querySelector(":scope > .codeHeader") : null;
      var title = headerEl ? visibleText(headerEl) : "";

      var wrapper = h("div", { class: "cf-code-block" },
        h("div", { class: "cf-code-toolbar" },
          title ? h("span", { class: "cf-code-title" }, title) : null,
          h("span", { class: "cf-code-lang" }, lang),
          h("span", { class: "cf-code-spacer" }),
          toggleBtn,
          copyBtn
        ),
        body
      );
      var target = panel || pre;
      if (panel && panel.getAttribute("data-macro-name")) {
        wrapper.setAttribute("data-macro-name", panel.getAttribute("data-macro-name"));
      }
      if (target.parentNode) { target.parentNode.replaceChild(wrapper, target); }
    });
  }

  function enhanceTables(container) {
    Array.prototype.forEach.call(container.querySelectorAll("table.confluenceTable, .table-wrap > table"), function (table) {
      if (table.classList.contains("sectionMacro") || table.dataset.cfEnhanced) { return; }
      table.dataset.cfEnhanced = "1";

      var tbody = table.tBodies && table.tBodies[0];
      if (!tbody) { return; }
      var headerRow = (table.tHead && table.tHead.rows[0]) || null;
      var bodyRows = Array.prototype.slice.call(tbody.rows);
      if (!headerRow && bodyRows.length && bodyRows[0].querySelectorAll("th").length === bodyRows[0].cells.length) {
        headerRow = bodyRows.shift();
      }
      if (!headerRow || bodyRows.length < 3) { return; }

      // Skip tables with merged cells so sorting never corrupts layout
      var hasSpans = bodyRows.some(function (row) {
        return Array.prototype.some.call(row.cells, function (c) { return c.rowSpan > 1 || c.colSpan > 1; });
      });
      if (hasSpans) { return; }

      var ths = Array.prototype.slice.call(headerRow.cells);
      ths.forEach(function (th, colIdx) {
        if (th.colSpan > 1) { return; }
        th.classList.add("cf-sortable");
        th.addEventListener("click", function () {
          var asc = !th.classList.contains("sort-asc");
          ths.forEach(function (other) { other.classList.remove("sort-asc", "sort-desc"); });
          th.classList.add(asc ? "sort-asc" : "sort-desc");
          bodyRows.sort(function (ra, rb) {
            var va = (ra.cells[colIdx] ? ra.cells[colIdx].textContent : "").trim();
            var vb = (rb.cells[colIdx] ? rb.cells[colIdx].textContent : "").trim();
            var na = parseFloat(va.replace(/[\s,]/g, ""));
            var nb = parseFloat(vb.replace(/[\s,]/g, ""));
            var cmp = (!isNaN(na) && !isNaN(nb) && /^\s*-?\d/.test(va) && /^\s*-?\d/.test(vb))
              ? (na - nb)
              : collator.compare(va, vb);
            return asc ? cmp : -cmp;
          });
          bodyRows.forEach(function (row) { tbody.appendChild(row); });
        });
      });

      // Add unobtrusive quick filter on larger tables or Table Filter macro tables
      var inTableFilter = Boolean(table.closest && table.closest('[data-macro-name*="table-filter"]'));
      if (bodyRows.length >= 8 || inTableFilter) {
        var countLabel = h("span", { class: "muted small" }, bodyRows.length + " rows");
        var filterInput = h("input", {
          type: "search",
          class: "cf-table-filter-input",
          placeholder: "Filter table (" + bodyRows.length + " rows)\u2026",
          oninput: function () {
            var q = fold(filterInput.value.trim());
            var shown = 0;
            bodyRows.forEach(function (row) {
              var match = !q || fold(row.textContent || "").indexOf(q) >= 0;
              row.hidden = !match;
              if (match) { shown += 1; }
            });
            countLabel.textContent = q ? (shown + " / " + bodyRows.length + " rows") : (bodyRows.length + " rows");
          }
        });
        var bar = h("div", { class: "cf-table-filter-bar" }, filterInput, countLabel);
        var anchorEl = table.parentElement && table.parentElement.classList.contains("table-wrap") ? table.parentElement : table;
        if (anchorEl.parentNode) { anchorEl.parentNode.insertBefore(bar, anchorEl); }
      }
    });
  }

  function enhanceTabsAndExpands(container) {
    // 1. Expand macros (.expand-container & .aui-expander)
    Array.prototype.forEach.call(container.querySelectorAll(".expand-container"), function (box) {
      var control = box.querySelector(".expand-control");
      var body = box.querySelector(".expand-content");
      if (!control || !body) { return; }
      control.setAttribute("role", "button");
      control.setAttribute("tabindex", "0");
      // Set from the start (not only after the first click) so the CSS chevron points the right way.
      control.setAttribute("aria-expanded", body.classList.contains("expand-hidden") ? "false" : "true");
      function toggle() {
        var hidden = body.classList.toggle("expand-hidden");
        control.setAttribute("aria-expanded", hidden ? "false" : "true");
      }
      control.addEventListener("click", toggle);
      control.addEventListener("keydown", function (ev) {
        if (ev.key === "Enter" || ev.key === " ") { ev.preventDefault(); toggle(); }
      });
    });

    // 2. AUI tabs (.aui-tabs)
    Array.prototype.forEach.call(container.querySelectorAll(".aui-tabs"), function (tabs) {
      var menuItems = tabs.querySelectorAll(":scope > .tabs-menu > .menu-item");
      var panes = tabs.querySelectorAll(":scope > .tabs-pane");
      if (!menuItems.length || !panes.length) { return; }
      Array.prototype.forEach.call(menuItems, function (item, idx) {
        var link = item.querySelector("a") || item;
        link.addEventListener("click", function (ev) {
          ev.preventDefault();
          Array.prototype.forEach.call(menuItems, function (m, i) { m.classList.toggle("active-tab", i === idx); });
          Array.prototype.forEach.call(panes, function (p, i) { p.classList.toggle("active-pane", i === idx); });
        });
      });
    });

    // 3. Navitabs / UI Tabs / jQuery UI Tabs (.ui-tabs)
    Array.prototype.forEach.call(container.querySelectorAll(".ui-tabs"), function (tabs) {
      var navItems = tabs.querySelectorAll(":scope > .ui-tabs-nav > li");
      var panels = tabs.querySelectorAll(":scope > .ui-tabs-panel");
      if (!navItems.length || !panels.length) { return; }
      function activate(idx) {
        Array.prototype.forEach.call(navItems, function (m, i) { m.classList.toggle("active-tab", i === idx); });
        Array.prototype.forEach.call(panels, function (p, i) { p.classList.toggle("active-pane", i === idx); });
      }
      activate(0);
      Array.prototype.forEach.call(navItems, function (item, idx) {
        var link = item.querySelector("a") || item;
        link.addEventListener("click", function (ev) { ev.preventDefault(); activate(idx); });
      });
    });

    // 4. ServiceRocket Composition Tabs (.deck > .cards > .card)
    Array.prototype.forEach.call(container.querySelectorAll(".deck"), function (deck) {
      var cards = deck.querySelectorAll(".card");
      if (cards.length < 2) { return; }
      var nav = h("div", { class: "cf-deck-nav" });
      var btns = [];
      function activate(idx) {
        btns.forEach(function (b, i) { b.classList.toggle("active-tab", i === idx); });
        Array.prototype.forEach.call(cards, function (c, i) { c.classList.toggle("cf-card-hidden", i !== idx); });
      }
      Array.prototype.forEach.call(cards, function (card, idx) {
        var label = card.getAttribute("data-title") || card.getAttribute("title") || ("Tab " + (idx + 1));
        var btn = h("button", { type: "button", class: "cf-deck-tab", onclick: function () { activate(idx); } }, label);
        btns.push(btn);
        nav.appendChild(btn);
      });
      deck.insertBefore(nav, deck.firstChild);
      activate(0);
    });

    // 5. Generic ARIA tabs ([role="tablist"] + [role="tabpanel"] - Aura Tabs, Refined Tabs)
    Array.prototype.forEach.call(container.querySelectorAll('[role="tablist"]'), function (tablist) {
      var tabs = tablist.querySelectorAll('[role="tab"]');
      var parent = tablist.parentElement;
      if (!tabs.length || !parent) { return; }
      var panels = parent.querySelectorAll(':scope > [role="tabpanel"]');
      if (!panels.length) { return; }
      Array.prototype.forEach.call(tabs, function (tab, idx) {
        tab.addEventListener("click", function (ev) {
          ev.preventDefault();
          Array.prototype.forEach.call(tabs, function (t, i) { t.setAttribute("aria-selected", i === idx ? "true" : "false"); });
          Array.prototype.forEach.call(panels, function (p, i) { p.hidden = i !== idx; });
        });
      });
    });
  }

  /**
   * Refined Toolkit for Confluence Data Center (UI Steps / UI Step, UI Tabs / UI Tab, UI Expand, UI Text Box).
   * Their HTML comes from the add-on's Velocity templates (steps.vm, step.vm, tabs.vm, tab.vm,
   * expandable-item.vm, text-box.vm, Refined Toolkit 3.0.15), but the add-on's browser scripts finish them:
   * they number the steps, build the tab menu from each tab's data-name, open the expands and draw the
   * text boxes (Vue app). None of those scripts run offline: the viewer does the same work here.
   */
  function refinedChildren(parent, cls) {
    // Direct children, or one level down when Confluence wrapped the inner macro in a container.
    var found = [];
    Array.prototype.forEach.call(parent.children, function (child) {
      if (child.classList.contains(cls)) { found.push(child); return; }
      if (/\brwui_/.test(child.className || "")) { return; }
      Array.prototype.forEach.call(child.children, function (inner) {
        if (inner.classList.contains(cls)) { found.push(inner); }
      });
    });
    return found;
  }

  var REFINED_BOX_KINDS = { info: "info", tip: "tip", success: "tip", note: "note", warning: "note", error: "warning" };

  function enhanceRefinedToolkit(container) {
    // UI Steps: number every step (the add-on writes the numbers server-side for PDF exports only).
    Array.prototype.forEach.call(container.querySelectorAll(".rwui_steps"), function (steps) {
      refinedChildren(steps, "rwui_step").forEach(function (step, idx) {
        var number = step.querySelector(":scope > .rwui_item_number");
        if (number && !number.textContent.trim()) { number.textContent = String(idx + 1); }
      });
    });

    // UI Tabs: build the menu from the tabs' titles (data-name) and show one tab at a time.
    Array.prototype.forEach.call(container.querySelectorAll(".rwui_tabs"), function (tabs) {
      var panels = refinedChildren(tabs, "rwui_tab_content");
      if (!panels.length) { return; }
      var menu = tabs.querySelector(":scope > .rwui_tabs_menu");
      if (!menu) {
        menu = h("ul", { class: "rwui_tabs_menu" });
        tabs.insertBefore(menu, tabs.firstChild);
      }
      clear(menu);
      var links = [];
      function activate(idx) {
        links.forEach(function (a, i) {
          a.classList.toggle("rw_active", i === idx);
          a.setAttribute("aria-selected", i === idx ? "true" : "false");
        });
        panels.forEach(function (p, i) { p.classList.toggle("rw_active", i === idx); });
      }
      panels.forEach(function (panel, idx) {
        var link = h("a", { href: "#", role: "tab" }, panel.getAttribute("data-name") || ("Tab " + (idx + 1)));
        link.addEventListener("click", function (ev) { ev.preventDefault(); activate(idx); });
        links.push(link);
        menu.appendChild(h("li", null, link));
      });
      activate(0);
    });

    // UI Expand: the title opens / closes the body (class rw_open, as the add-on does).
    Array.prototype.forEach.call(container.querySelectorAll(".rwui_expandable_item"), function (item) {
      var title = item.querySelector(":scope > .rwui_expandable_item_title");
      var body = item.querySelector(":scope > .rwui_expandable_item_body");
      if (!title || !body) { return; }
      title.setAttribute("role", "button");
      title.setAttribute("tabindex", "0");
      function sync() { title.setAttribute("aria-expanded", item.classList.contains("rw_open") ? "true" : "false"); }
      function toggle() { item.classList.toggle("rw_open"); sync(); }
      sync();
      title.addEventListener("click", toggle);
      title.addEventListener("keydown", function (ev) {
        if (ev.key === "Enter" || ev.key === " ") { ev.preventDefault(); toggle(); }
      });
    });

    // UI Text Box (and its aliases UI Info / Tip / Note / Warning / Success / Error): a coloured box.
    Array.prototype.forEach.call(container.querySelectorAll(".rui_text_box"), function (box) {
      var type = String(box.getAttribute("data-type") || "default").toLowerCase();
      var kind = REFINED_BOX_KINDS[type];
      box.classList.add("cf-rui-box-" + (kind || "default"));
      if (!kind) {
        var bg = String(box.getAttribute("data-background-color") || "").trim();
        var fg = String(box.getAttribute("data-text-color") || "").trim();
        if (bg && SAFE_COLOR_RE.test(bg)) { box.style.backgroundColor = bg; }
        if (fg && SAFE_COLOR_RE.test(fg)) { box.style.color = fg; }
        return;
      }
      if (box.getAttribute("data-show-icon") !== "false" && !box.querySelector(":scope > .cf-admonition-icon")) {
        box.classList.add("cf-rui-has-icon");
        box.insertBefore(admonitionIcon(kind), box.firstChild);
      }
    });
  }

  // ================================================= generic sizing of macro content
  // Macros are archived with sizes made for Confluence's own page and scripts: fixed px widths and
  // min-widths, heights that a script would have adjusted... Rather than one rule per macro, one generic
  // pass looks at what is actually drawn and corrects it. It runs again whenever the page's size
  // changes (window resized, image loaded, tab or expand opened, "On this page" folded...):
  //  - an element sticking out of the page on the right: a table or a diagram scrolls sideways in a
  //    box; any other element is narrowed to the page's width (its content wraps), or scrolls if
  //    its content cannot wrap;
  //  - a box whose fixed height is too short for its content grows (no text drawn over what follows);
  //  - a missing-image box with no room for its text shows only its icon.
  // Elements are only ever corrected, never measured against a per-macro list.
  var FIT_MEDIA_TAGS = { IMG: 1, VIDEO: 1, IFRAME: 1, CANVAS: 1, OBJECT: 1, EMBED: 1 };
  var FIT_SKIP_TAGS = { SCRIPT: 1, STYLE: 1, BR: 1, WBR: 1, COL: 1, COLGROUP: 1 };
  var stopContentFit = function () {};

  function startContentFit(root) {
    stopContentFit();
    if (typeof window.ResizeObserver !== "function") { fitContent(root); return; }
    var timer = null;
    var observer = new window.ResizeObserver(function () {
      if (timer) { return; }
      timer = setTimeout(function () { timer = null; fitContent(root); }, 60);
    });
    observer.observe(root);
    stopContentFit = function () {
      observer.disconnect();
      if (timer) { clearTimeout(timer); timer = null; }
      stopContentFit = function () {};
    };
    fitContent(root);
  }

  function fitContent(root) {
    if (!root.isConnected || !root.getClientRects().length) { return; }
    fitStyleHidden(root);
    for (var pass = 0; pass < 4; pass++) {
      var overflowing = findOverflowing(root);
      if (!overflowing.length) { break; }
      var limit = root.getBoundingClientRect().right + 1;
      overflowing.forEach(function (el) { fitWidth(el, root, limit); });
    }
    // Narrowed elements whose content still cannot fit (long unbreakable lines...): scroll inside.
    Array.prototype.forEach.call(root.querySelectorAll("[data-cf-fit='narrowed']"), function (el) {
      if (el.scrollWidth > el.clientWidth + 1) { scrollSideways(el); }
    });
    fitHeights(root);
    collapseEmptyBoxes(root);
    fitMissingImages(root);
  }

  // Once per page, with the archived stylesheets applied: what an add-on's stylesheet hides until its
  // script has run. A hidden part holding a table (source tables of a joined / filtered table...)
  // is offered by "Show hidden parts"; a box made invisible but still taking room ("visibility:
  // hidden" controls) is shown when it holds a table, removed from the layout otherwise.
  var STYLE_HIDDEN_SKIP = "[data-cf-hidden], [hidden], .hidden, .aui-hide, fieldset.parameters, " +
    "[class*='-macro-parameters'], .expand-content, .tabs-pane, .rwui_tab_content, .rwui_expandable_item_body, " +
    "[data-cf-lang], [data-cf-slide], [role='tabpanel'], [class*='cf-'], details:not([open]) > *";
  var READABLE_MEDIA_SEL = "img, svg, canvas, video, iframe, object, embed, table, pre, hr, input, .missing-image";

  function fitStyleHidden(root) {
    if (root.hasAttribute("data-cf-styled")) { return; }
    root.setAttribute("data-cf-styled", "1");
    var found = 0;
    var walker = document.createTreeWalker(root, NodeFilter.SHOW_ELEMENT, {
      acceptNode: function (el) {
        if (el.namespaceURI !== root.namespaceURI || FIT_SKIP_TAGS[el.tagName.toUpperCase()]) { return NodeFilter.FILTER_REJECT; }
        var style = window.getComputedStyle(el);
        if (style.display === "none") {
          if (!el.matches(STYLE_HIDDEN_SKIP) && el.querySelector("table")) {
            el.setAttribute("data-cf-hidden", "1");
            found++;
          }
          return NodeFilter.FILTER_REJECT;
        }
        if (style.visibility === "hidden" && !el.matches(STYLE_HIDDEN_SKIP) &&
            (!el.parentElement || window.getComputedStyle(el.parentElement).visibility !== "hidden")) {
          if (el.querySelector("table")) { el.style.setProperty("visibility", "visible", "important"); }
          else { el.style.setProperty("display", "none", "important"); return NodeFilter.FILTER_REJECT; }
        }
        return NodeFilter.FILTER_ACCEPT;
      }
    });
    while (walker.nextNode()) { /* acceptNode does the work */ }
    if (found) { root.dispatchEvent(new window.CustomEvent("cf-hidden-parts")); }
  }

  // Room kept for what a script would have drawn (a chart, a calendar...): a tall box with nothing in
  // it (no text, picture, table...) shrinks to nothing instead of leaving a blank gap in the page.
  function collapseEmptyBoxes(root) {
    Array.prototype.forEach.call(root.querySelectorAll("div, span, section"), function (el) {
      if (el.hasAttribute("data-cf-fit-h") || el.offsetHeight <= 40 || (el.textContent || "").trim() ||
          el.querySelector(READABLE_MEDIA_SEL) || /\bcf-/.test(el.getAttribute("class") || "")) { return; }
      var style = window.getComputedStyle(el);
      if (style.backgroundImage !== "none" || !/^(block|flow-root|flex|grid|inline-block)$/.test(style.display)) { return; }
      el.style.setProperty("min-height", "0", "important");
      el.style.setProperty("height", "auto", "important");
      el.setAttribute("data-cf-fit-h", "collapsed");
    });
  }

  // Loading messages and spinners of scripts that never run offline.
  var LOADING_CLASS_RE = /(^|[\s_-])(spinner|loading|loader|preloader|waiting(-for)?|throbber|aui-icon-wait)([\s_-]|$)/i;

  var LOADING_TEXT_RE = /^(loading|chargement|laden|cargando|caricamento)\W*$/i;

  function removeLoadingIndicators(container) {
    function removable(el) {
      return !el.querySelector("img, svg:not(.cf-admonition-icon), table, pre, video, canvas") &&
        (el.textContent || "").trim().length <= 120;
    }
    Array.prototype.forEach.call(container.querySelectorAll("[class], [id]"), function (el) {
      if (!el.parentNode || !(LOADING_CLASS_RE.test(el.getAttribute("class") || "") || LOADING_CLASS_RE.test(el.id || ""))) { return; }
      if (removable(el)) { el.parentNode.removeChild(el); return; }
      // A table waiting for its script: keep the table, drop the "please wait" messages around it.
      Array.prototype.forEach.call(el.querySelectorAll(".aui-message, [class*='message']"), function (msg) {
        if (msg.parentNode && removable(msg)) { msg.parentNode.removeChild(msg); }
      });
    });
    // A bare "Loading..." left in a box by a script that never ran.
    Array.prototype.forEach.call(container.querySelectorAll("div, span, p"), function (el) {
      if (el.parentNode && !el.children.length && LOADING_TEXT_RE.test((el.textContent || "").trim())) {
        el.parentNode.removeChild(el);
      }
    });
  }

  // The outermost elements whose box ends past the page's right edge (and is not already inside
  // something that clips or scrolls it).
  function findOverflowing(root) {
    var limit = root.getBoundingClientRect().right + 1;
    var found = [];
    var walker = document.createTreeWalker(root, NodeFilter.SHOW_ELEMENT, {
      acceptNode: function (el) {
        if (FIT_SKIP_TAGS[el.tagName.toUpperCase()]) { return NodeFilter.FILTER_REJECT; }
        var rects = el.getClientRects();
        if (!rects.length) { return NodeFilter.FILTER_REJECT; } // hidden (closed expand, other tab...)
        var isSvg = el.namespaceURI === SVG_NS;
        if (el.getBoundingClientRect().right <= limit) {
          return isSvg ? NodeFilter.FILTER_REJECT : NodeFilter.FILTER_ACCEPT;
        }
        var style = window.getComputedStyle(el);
        if (style.position === "absolute" || style.position === "fixed") { return NodeFilter.FILTER_REJECT; }
        if (style.display === "inline" && !isSvg) { return NodeFilter.FILTER_ACCEPT; } // fixed through its children
        found.push(el);
        return NodeFilter.FILTER_REJECT;
      }
    });
    while (walker.nextNode()) { /* acceptNode collects */ }
    return found.filter(function (el) { return !clippedBetween(el, root); });
  }

  function clippedBetween(el, root) {
    for (var p = el.parentElement; p && p !== root; p = p.parentElement) {
      if (window.getComputedStyle(p).overflowX !== "visible") { return true; }
    }
    return false;
  }

  function fitWidth(el, root, limit) {
    var tag = el.tagName.toUpperCase();
    var stage = el.getAttribute("data-cf-fit");
    var parent = el.parentElement;
    if (parent && parent !== root && parent.namespaceURI !== SVG_NS && !FIT_MEDIA_TAGS[tag] &&
        el.getBoundingClientRect().width <= limit - parent.getBoundingClientRect().left) {
      // Small enough to fit: it is its parent's row (cards side by side...) that pushes it out.
      var parentStyle = window.getComputedStyle(parent);
      var row = /flex/.test(parentStyle.display) && !/column/.test(parentStyle.flexDirection);
      if (row && parentStyle.flexWrap === "nowrap") {
        parent.style.setProperty("flex-wrap", "wrap", "important");
        parent.setAttribute("data-cf-fit", "wrapped");
      } else if (parent.getAttribute("data-cf-fit") !== "scroll" && !(row && parent.getAttribute("data-cf-fit") === "wrapped")) {
        scrollSideways(parent);
      }
      return;
    }
    if (FIT_MEDIA_TAGS[tag]) {
      el.style.setProperty("max-width", "100%", "important");
      el.style.setProperty("min-width", "0", "important");
      if (tag === "IMG" || tag === "CANVAS" || tag === "VIDEO") { el.style.setProperty("height", "auto", "important"); }
    } else if (tag === "TABLE" || el.namespaceURI === SVG_NS || stage === "narrowed") {
      // Columns or a drawing keep their size and scroll sideways (as Confluence's own wide tables do);
      // so does an element that still sticks out once narrowed.
      scrollSideways(el);
    } else if (!stage) {
      el.style.setProperty("max-width", "100%", "important");
      el.style.setProperty("min-width", "0", "important");
      el.style.setProperty("box-sizing", "border-box", "important");
      el.setAttribute("data-cf-fit", "narrowed");
    }
  }

  // Scroll sideways: on the element itself when it can scroll, else (table layouts...) in a box around it.
  function scrollSideways(el) {
    var display = el.namespaceURI === SVG_NS ? "svg" : window.getComputedStyle(el).display;
    el.setAttribute("data-cf-fit", "scroll");
    if (/^(block|flow-root|flex|grid|list-item|inline-block)$/.test(display)) {
      el.style.setProperty("overflow-x", "auto", "important");
      return;
    }
    var box = h("div", { class: "cf-fit-scroll" });
    el.parentNode.insertBefore(box, el);
    box.appendChild(el);
  }

  // A box drawn with a fixed height (set for a script-driven widget...) that is too short for its
  // content: it grows to its content (keeping at least its original height).
  function fitHeights(root) {
    var candidates = [];
    Array.prototype.forEach.call(root.querySelectorAll("*"), function (el) {
      if (el.namespaceURI !== root.namespaceURI || el.hasAttribute("data-cf-fit-h")) { return; }
      var tag = el.tagName.toUpperCase();
      if (FIT_MEDIA_TAGS[tag] || FIT_SKIP_TAGS[tag] || /^(TABLE|THEAD|TBODY|TFOOT|TR|TD|TH|PRE|TEXTAREA|SELECT)$/.test(tag)) { return; }
      if (el.clientHeight && el.scrollHeight > el.clientHeight + 4) { candidates.push(el); }
    });
    candidates.forEach(function (el) {
      var style = window.getComputedStyle(el);
      if (style.overflowY !== "visible" || style.display === "inline") { el.setAttribute("data-cf-fit-h", "ok"); return; }
      var before = el.offsetHeight;
      var saved = el.getAttribute("style");
      el.style.setProperty("height", "auto", "important");
      el.style.setProperty("max-height", "none", "important");
      if (el.offsetHeight > before + 2) {
        el.style.setProperty("min-height", before + "px");
        el.setAttribute("data-cf-fit-h", "grown");
      } else {
        if (saved === null) { el.removeAttribute("style"); } else { el.setAttribute("style", saved); }
        el.setAttribute("data-cf-fit-h", "ok");
      }
    });
  }

  function fitMissingImages(root) {
    var boxes = Array.prototype.slice.call(root.querySelectorAll(".missing-image"));
    boxes.forEach(function (box) { // compacted by an earlier pass: check again with today's room
      if (box.hasAttribute("data-cf-fit-compact")) { box.classList.remove("is-compact"); }
    });
    boxes.filter(function (box) {
      var text = box.querySelector(".missing-image-text");
      return text && !box.classList.contains("is-compact") && box.getClientRects().length &&
        text.scrollWidth > text.clientWidth + 1 && box.clientWidth < 140;
    }).forEach(function (box) {
      box.classList.add("is-compact");
      box.setAttribute("data-cf-fit-compact", "1");
    });
  }

  function enhanceInlineCommentMarkers(container, comments, onJumpToInline) {
    var byRef = Object.create(null);
    (comments || []).forEach(function (c) {
      var ref = ((c.inline_properties || {}).markerRef) || "";
      if (ref && !byRef[ref]) { byRef[ref] = c; }
    });
    Array.prototype.forEach.call(container.querySelectorAll(".inline-comment-marker[data-ref]"), function (marker) {
      var ref = marker.getAttribute("data-ref") || "";
      var comment = byRef[ref];
      if (!comment) { return; }
      var resolved = ((comment.resolution || {}).status) === "resolved";
      marker.classList.add("cf-inline-highlight");
      if (resolved) { marker.classList.add("resolved"); }
      var author = userName((comment.version || {}).by || (comment.history || {}).createdBy);
      marker.setAttribute("title", "Inline comment" + (author ? " by " + author : "") + (resolved ? " (resolved)" : "") + " — click to view");
      marker.addEventListener("click", function () {
        if (onJumpToInline) { onJumpToInline(ref); }
      });
    });
  }

  function enhanceSvgDiagrams(container) {
    Array.prototype.forEach.call(container.querySelectorAll("svg"), function (svg) {
      if (svg.classList.contains("cf-admonition-icon") || svg.closest(".cf-jira-icon")) { return; }
      var vb = (svg.getAttribute("viewBox") || "").split(/\s+/);
      var w = parseFloat(svg.getAttribute("width")) || parseFloat(vb[2]) || 0;
      if (w < 160) { return; }
      var wrap = h("div", { class: "cf-svg-wrap" });
      var zoomBtn = h("button", {
        type: "button",
        class: "cf-svg-zoom-btn",
        onclick: function () {
          var clone = svg.cloneNode(true);
          openLightbox(clone, "Vector Diagram", null);
        }
      }, "Zoom");
      if (svg.parentNode) {
        svg.parentNode.insertBefore(wrap, svg);
        wrap.appendChild(svg);
        wrap.appendChild(zoomBtn);
      }
    });
  }

  // ------------------------------------------------ user macros shown by JavaScript
  // Some macros (Confluence user macros, add-ons) hide parts of the page with an inline
  // "display:none" and show them with their own JavaScript, which does not run offline. The
  // sanitizer marks such parts with data-cf-hidden; the functions below give them back a way to be
  // seen. Callbacks of the page being shown, used by revealHidden() (search matches):
  var pageReveal = { language: null, slide: null, hidden: null };

  var LANG_CLASSES = { "ag-english-content": "en", "ag-french-content": "fr", "ag-german-content": "de" };
  var LANG_LABELS = { en: "English", fr: "Français", de: "Deutsch", all: "All languages" };
  var LANG_PREF_KEY = "confluence-archive-viewer-language";

  /**
   * "Language Filter" / "Language Area" user macros (github.com/charlesvissol/macroconfluence):
   * one block per language (class ag-<language>-content, all but English hidden) and radio buttons
   * that switch them. Offline: a language switcher replaces the radio buttons (or is added at the
   * top of the page); the choice is remembered; "All languages" shows every block.
   */
  function enhanceLanguageAreas(container) {
    var blocks = [];
    Object.keys(LANG_CLASSES).forEach(function (cls) {
      Array.prototype.forEach.call(container.querySelectorAll("." + cls), function (el) {
        el.setAttribute("data-cf-lang", LANG_CLASSES[cls]);
        el.removeAttribute("data-cf-hidden"); // managed by the switcher
        blocks.push(el);
      });
    });
    if (!blocks.length) { return; }
    var languages = ["en", "fr", "de"].filter(function (code) {
      return blocks.some(function (b) { return b.getAttribute("data-cf-lang") === code; });
    });
    var switches = [];
    function apply(code, remember) {
      blocks.forEach(function (b) { b.hidden = code !== "all" && b.getAttribute("data-cf-lang") !== code; });
      switches.forEach(function (btn) { btn.setAttribute("aria-pressed", btn.getAttribute("data-lang") === code ? "true" : "false"); });
      if (remember) { try { window.localStorage.setItem(LANG_PREF_KEY, code); } catch (e) { /* ignore */ } }
    }
    function switcher() {
      return h("div", { class: "cf-lang-switch no-print", role: "group", "aria-label": "Language of the content" },
        h("span", { class: "cf-lang-switch-label" }, "Language:"),
        languages.concat(languages.length > 1 ? ["all"] : []).map(function (code) {
          var btn = h("button", { type: "button", class: "button", "data-lang": code, "aria-pressed": "false",
            onclick: function () { apply(code, true); } }, LANG_LABELS[code]);
          switches.push(btn);
          return btn;
        }));
    }
    // The Language Filter macro(s): their radio buttons became .cf-lang-option markers
    var hosts = [];
    Array.prototype.forEach.call(container.querySelectorAll(".cf-lang-option"), function (marker) {
      var host = marker.closest("[data-macro-name]") || marker.parentElement;
      if (host && hosts.indexOf(host) < 0) { hosts.push(host); }
    });
    if (hosts.length) {
      hosts.forEach(function (host) { clear(host); host.appendChild(switcher()); });
    } else {
      container.insertBefore(switcher(), container.firstChild);
    }
    var stored = "";
    try { stored = window.localStorage.getItem(LANG_PREF_KEY) || ""; } catch (e) { /* ignore */ }
    var browser = String(navigator.language || "").slice(0, 2).toLowerCase();
    var initial = (stored === "all" || languages.indexOf(stored) >= 0) ? stored
      : (languages.indexOf(browser) >= 0 ? browser : (languages.indexOf("en") >= 0 ? "en" : languages[0]));
    apply(initial, false);
    pageReveal.language = function (code) { apply(code, false); };
  }

  /**
   * Slideshow user macro: slides are elements with a "slide::<id>" class, only the first one shown.
   * Offline: a navigation bar (previous / slide list / next / all slides) above each slideshow.
   * Printing shows every slide.
   */
  function enhanceSlideshows(container) {
    var groups = Object.create(null);
    var order = [];
    Array.prototype.forEach.call(container.querySelectorAll("[class*='slide::']"), function (el) {
      var token = Array.prototype.find.call(el.classList, function (c) { return /^slide::/.test(c); });
      if (!token) { return; }
      if (!groups[token]) { groups[token] = []; order.push(token); }
      groups[token].push(el);
    });
    var reveals = [];
    order.forEach(function (token) {
      var slides = groups[token];
      slides.forEach(function (s) { s.removeAttribute("data-cf-hidden"); s.setAttribute("data-cf-slide", ""); });
      if (slides.length < 2) { return; }
      var current = 0;
      var all = false;
      var counter = h("span", { class: "cf-slides-counter", "aria-live": "polite" });
      var select = h("select", { class: "filter-select", "aria-label": "Go to slide", onchange: function () { show(Number(select.value)); } },
        slides.map(function (s, i) {
          var title = s.querySelector(".slide-title");
          return h("option", { value: String(i) }, (i + 1) + ". " + ((title && title.textContent.trim()) || "Slide " + (i + 1)));
        }));
      var allBtn = h("button", { type: "button", class: "button", "aria-pressed": "false", onclick: function () {
        all = !all;
        allBtn.setAttribute("aria-pressed", all ? "true" : "false");
        show(current);
      } }, "All slides");
      function show(i) {
        current = Math.max(0, Math.min(slides.length - 1, i));
        slides.forEach(function (s, k) { s.hidden = !all && k !== current; });
        select.value = String(current);
        counter.textContent = all ? slides.length + " slides" : (current + 1) + " / " + slides.length;
      }
      var nav = h("div", { class: "cf-slides-nav no-print", role: "group", "aria-label": "Slideshow" },
        h("button", { type: "button", class: "button", "aria-label": "Previous slide", onclick: function () { show(current - 1); } }, "←"),
        select,
        h("button", { type: "button", class: "button", "aria-label": "Next slide", onclick: function () { show(current + 1); } }, "→"),
        counter, allBtn);
      slides[0].parentNode.insertBefore(nav, slides[0]);
      show(0);
      reveals.push(function (el) {
        var index = slides.findIndex(function (s) { return s.contains(el); });
        if (index >= 0 && slides[index].hidden) { show(index); }
      });
    });
    pageReveal.slide = reveals.length ? function (el) { reveals.forEach(function (fn) { fn(el); }); } : null;
  }

  /**
   * "Filter: Section" / "Filter: Header" user macros: sections of the page tagged with a category
   * (class agdtufilterarea, title = category) and a menu of check boxes built by JavaScript.
   * Offline: the same choice as toggle buttons where the Filter: Header macro was (or above the
   * first section). Every section is shown at first, as in Confluence.
   */
  function enhanceSectionFilters(container) {
    var areas = Array.prototype.slice.call(container.querySelectorAll(".agdtufilterarea[title]"));
    if (!areas.length) { return; }
    var names = [];
    areas.forEach(function (a) {
      a.removeAttribute("data-cf-hidden");
      var name = a.getAttribute("title");
      if (names.indexOf(name) < 0) { names.push(name); }
    });
    var shown = Object.create(null);
    names.forEach(function (n) { shown[n] = true; });
    var buttons = [];
    function apply() {
      areas.forEach(function (a) { a.hidden = !shown[a.getAttribute("title")]; });
      buttons.forEach(function (b) { b.setAttribute("aria-pressed", shown[b.getAttribute("data-name")] ? "true" : "false"); });
    }
    var bar = h("div", { class: "cf-section-filter no-print", role: "group", "aria-label": "Sections shown" },
      h("span", { class: "cf-lang-switch-label" }, "Sections:"),
      names.map(function (name) {
        var btn = h("button", { type: "button", class: "button cf-toggle", "data-name": name, "aria-pressed": "true",
          onclick: function () { shown[name] = !shown[name]; apply(); } }, name);
        buttons.push(btn);
        return btn;
      }),
      h("button", { type: "button", class: "button", onclick: function () { names.forEach(function (n) { shown[n] = true; }); apply(); } }, "All"));
    var header = container.querySelector(".w3-container-filter");
    var host = header ? (header.closest("[data-macro-name]") || header.parentElement) : null;
    if (host && host !== container) { clear(host); host.appendChild(bar); }
    else { areas[0].parentNode.insertBefore(bar, areas[0]); }
    apply();
  }

  /** Number of meaningful parts still hidden by an inline "display:none" (not managed above). */
  function countHiddenParts(container) {
    return Array.prototype.filter.call(container.querySelectorAll("[data-cf-hidden]"), function (el) {
      return !el.parentElement.closest("[data-cf-hidden]") && el.getAttribute("data-cf-hidden") !== "junk";
    }).length;
  }

  // Hidden widget parts with nothing to read (a menu of actions, an empty panel, a lone label) are not
  // offered by "Show hidden parts": only tables, pictures, code or real text (outside links) are.
  function hasReadableContent(el) {
    if (el.querySelector("img, svg, table, video, pre, canvas")) { return true; }
    var text = (el.textContent || "").replace(/\s+/g, " ").trim();
    Array.prototype.forEach.call(el.querySelectorAll("a, button, [role='menuitem'], option"), function (a) {
      text = text.replace((a.textContent || "").replace(/\s+/g, " ").trim(), "");
    });
    return text.replace(/\s+/g, " ").trim().length >= 40;
  }

  // Hidden states of a widget's interface (error / warning messages, menus, dialogs, tooltips) are not
  // page content either, even with long text.
  var WIDGET_STATE_CLASS_RE = /(message|error|warning|notice|alert|tooltip|popup|dialog|dropdown|menu)/i;

  function demoteUnreadableHiddenParts(container) {
    Array.prototype.forEach.call(container.querySelectorAll("[data-cf-hidden]"), function (el) {
      if (el.getAttribute("data-cf-hidden") !== "junk" &&
          (!hasReadableContent(el) || (WIDGET_STATE_CLASS_RE.test(el.getAttribute("class") || "") && !el.querySelector("table, img")))) {
        el.setAttribute("data-cf-hidden", "junk");
      }
    });
  }


  // ------------------------------------------------------------------ Page Tree
  // The Page Tree macro is an empty placeholder that Confluence fills with JavaScript. The archive
  // holds every page of the space, so the viewer draws the tree itself: from .cf-pagetree (written by
  // the archiver with the parameters resolved by Confluence) or from a raw .plugin_pagetree placeholder.
  function pageTreeOrder(sort, reverse) {
    var natural = function (a, b) { return collator.compare(a.title || "", b.title || ""); };
    var orders = {
      natural: natural, title: natural, bitwise: natural,
      creation: function (a, b) { return String(a.created || "").localeCompare(String(b.created || "")); },
      modified: function (a, b) { return String(b.updated || "").localeCompare(String(a.updated || "")); }
    };
    var compare = orders[String(sort || "").toLowerCase()] || compareSiblingPages;
    return reverse ? function (a, b) { return -compare(a, b); } : compare;
  }

  function resolvePageTreeRoot(root, currentId) {
    var value = String(root || "").trim();
    var homepageId = String(store.space.homepage_id || "");
    if (!value || /^@home$/i.test(value)) { return byId[homepageId] ? homepageId : null; }
    if (/^@self$/i.test(value)) { return currentId; }
    if (/^@parent$/i.test(value)) {
      var current = byId[currentId];
      return current && current.parentId && byId[current.parentId] ? current.parentId : null;
    }
    if (/^\d+$/.test(value)) { return byId[value] ? value : null; }
    var colon = value.indexOf(":");
    if (colon > 0) { // "SPACEKEY:Page title"
      var key = value.slice(0, colon).toLowerCase();
      if (key !== String((store.space.space || {}).key || "").toLowerCase()) { return null; }
      value = value.slice(colon + 1);
    }
    return byTitleLower[value.trim().toLowerCase()] || null;
  }

  function buildPageTree(el, opts, currentId) {
    var rootId = resolvePageTreeRoot(opts.root, currentId);
    clear(el);
    el.classList.add("cf-pagetree");
    if (!rootId) {
      el.appendChild(h("p", { class: "muted small" }, "Page tree of “" + opts.root +
        "”: this page is not in the archive (other space, or not visible to the export account)."));
      return;
    }
    var order = pageTreeOrder(opts.sort, opts.reverse === "true");
    var openDepth = Math.max(1, parseInt(opts.depth, 10) || 1);
    var ancestors = new Set();
    var walker = byId[currentId];
    var guard = 0;
    while (walker && walker.parentId && guard++ < 100) { ancestors.add(walker.parentId); walker = byId[walker.parentId]; }
    var shown = 0;
    function branch(parentId, depth) {
      var kids = (childrenById[parentId] || []).slice().sort(order);
      if (!kids.length || shown > 5000) { return null; }
      var ul = h("ul", { class: "cf-pagetree-list" });
      kids.forEach(function (page) {
        shown += 1;
        var link = h("a", { href: hash("page/" + page.id), class: page.id === currentId ? "current" : null },
          page.title || "(Untitled)");
        var sub = branch(page.id, depth + 1);
        var li;
        if (sub) {
          var details = h("details", null, h("summary", null, link), sub);
          details.open = depth + 1 < openDepth || ancestors.has(page.id) || page.id === currentId;
          li = h("li", null, details);
        } else {
          li = h("li", { class: "leaf" }, link);
        }
        li.setAttribute("data-folded", fold(page.title || ""));
        ul.appendChild(li);
      });
      return ul;
    }
    var tree = branch(rootId, 0);
    if (!tree) {
      el.appendChild(h("p", { class: "muted small" }, "No child page under “" + (byId[rootId].title || "") + "”."));
      return;
    }
    var tools = [];
    if (opts.search === "true") {
      var search = h("input", {
        type: "search", class: "cf-table-filter-input", placeholder: "Search the page tree…",
        "aria-label": "Search the page tree",
        oninput: function () {
          var q = fold(search.value.trim());
          (function filter(list) {
            var any = false;
            Array.prototype.forEach.call(list.children, function (li) {
              var childList = li.querySelector(":scope > details > ul");
              var childMatch = childList ? filter(childList) : false;
              var match = !q || li.getAttribute("data-folded").indexOf(q) >= 0;
              li.hidden = !(match || childMatch);
              var details = li.querySelector(":scope > details");
              if (details && q && childMatch) { details.open = true; }
              any = any || match || childMatch;
            });
            return any;
          })(tree);
        }
      });
      tools.push(search);
    }
    if (opts.buttons === "true") {
      tools.push(h("button", { type: "button", class: "button", onclick: function () {
        Array.prototype.forEach.call(tree.querySelectorAll("details"), function (d) { d.open = true; });
      } }, "Expand all"));
      tools.push(h("button", { type: "button", class: "button", onclick: function () {
        Array.prototype.forEach.call(tree.querySelectorAll("details"), function (d) { d.open = false; });
      } }, "Collapse all"));
    }
    if (tools.length) { el.appendChild(h("div", { class: "cf-pagetree-tools no-print" }, tools)); }
    el.appendChild(tree);
  }

  function enhancePageTrees(container, content) {
    var currentId = String((content || {}).id || "");
    Array.prototype.forEach.call(container.querySelectorAll(".cf-pagetree"), function (el) {
      buildPageTree(el, {
        root: el.getAttribute("data-pagetree-root"), sort: el.getAttribute("data-pagetree-sort"),
        reverse: el.getAttribute("data-pagetree-reverse"), depth: el.getAttribute("data-pagetree-depth"),
        search: el.getAttribute("data-pagetree-search"), buttons: el.getAttribute("data-pagetree-buttons")
      }, currentId);
    });
    // Placeholders the archiver could not tie to their macro (export without macro markers)
    Array.prototype.forEach.call(container.querySelectorAll(".plugin_pagetree"), function (el) {
      if (el.classList.contains("cf-pagetree") || el.closest(".cf-pagetree")) { return; }
      var params = {};
      Array.prototype.forEach.call(el.querySelectorAll(".cf-pagetree-param"), function (span) {
        params[span.getAttribute("data-name")] = span.getAttribute("data-value");
      });
      var request = new URLSearchParams(String(params.treeRequestId || "").split("?")[1] || "");
      buildPageTree(el, {
        root: params.rootPageId || "@home", sort: request.get("sort") || "position",
        reverse: request.get("reverse") || "false", depth: params.startDepth || "1", search: "false", buttons: "false"
      }, currentId);
    });
  }

  function enhanceMacros(container, content, onJumpToInline) {
    pageReveal = { language: null, slide: null, hidden: null };
    enhanceLanguageAreas(container);
    enhanceSlideshows(container);
    enhanceSectionFilters(container);
    enhancePageTrees(container, content);

    // Inject vector icons into Confluence admonition panels (Info, Tip / Astuce, Note, Warning...).
    // Only one icon per panel: Confluence's own icon (an icon-font span, which draws itself when the
    // archived CSS brought its font along) is removed, and a panel nested in another one's frame
    // (not in its body) is part of the same panel.
    Array.prototype.forEach.call(container.querySelectorAll(".confluence-information-macro, .aui-message"), function (box) {
      var outer = box.parentElement && box.parentElement.closest(".confluence-information-macro, .aui-message");
      var outerBody = outer && box.parentElement.closest(".confluence-information-macro-body");
      if (outer && !(outerBody && outer.contains(outerBody))) {
        box.classList.add("cf-admonition-inner");
        return;
      }
      Array.prototype.forEach.call(box.querySelectorAll(".aui-icon, .confluence-information-macro-icon, [class*='aui-iconfont']"), function (icon) {
        if (icon.closest(".confluence-information-macro-body") || icon.closest(".cf-admonition-icon")) { return; }
        if (box.classList.contains("aui-message") && icon.parentElement !== box) { return; }
        icon.parentNode.removeChild(icon);
      });
      if (box.querySelector(".cf-admonition-icon") || box.classList.contains("has-no-icon")) { return; }
      var cls = box.className || "";
      var kind = "info";
      if (/tip|success/.test(cls)) { kind = "tip"; }
      else if (/note|warning/.test(cls) && !/information-macro-warning/.test(cls)) { kind = "note"; }
      else if (/information-macro-warning|error/.test(cls)) { kind = "warning"; }
      box.insertBefore(admonitionIcon(kind), box.firstChild);
    });

    var headings = ensureHeadingAnchors(container);
    enhanceClientSideToc(container, headings);
    enhanceTabsAndExpands(container);
    enhanceRefinedToolkit(container);
    enhanceCodeBlocks(container);
    enhanceTables(container);
    enhanceInlineCommentMarkers(container, (content || {}).comments, onJumpToInline);
    enhanceSvgDiagrams(container);
    removeLoadingIndicators(container);
    demoteUnreadableHiddenParts(container);
    return headings;
  }

  // ========================================================== layout & sidebar
  var dom = {
    topnav: null, sidenav: null, treeContainer: null, treeFilter: "", main: null, quickSearch: null,
    sidebar: null, menuBtn: null, toTop: null
  };

  function chevronIcon(cls) {
    return svgEl("svg", { viewBox: "0 0 16 16", width: 12, height: 12, class: cls, "aria-hidden": "true" }, [
      svgEl("path", { d: "M6 3.5L10.5 8 6 12.5", fill: "none", stroke: "currentColor", "stroke-width": 2,
        "stroke-linecap": "round", "stroke-linejoin": "round" })
    ]);
  }

  /**
   * Suggestions under the top-bar search box (WAI-ARIA combobox + listbox pattern):
   * up to 8 pages / blog posts whose title or labels match, instantly from index.js, plus a
   * last option "Search the full text". Up / Down to choose, Enter to open, Escape to close.
   * The focus stays in the input; the chosen option is announced with aria-activedescendant.
   */
  function createSuggest(input, list) {
    var MAX_SUGGESTIONS = 8;
    var options = [];
    var active = -1;

    function close() {
      list.hidden = true;
      input.setAttribute("aria-expanded", "false");
      input.removeAttribute("aria-activedescendant");
      active = -1;
    }

    function setActive(index) {
      if (!options.length) { return; }
      active = (index + options.length) % options.length;
      options.forEach(function (opt, i) {
        opt.el.setAttribute("aria-selected", i === active ? "true" : "false");
      });
      input.setAttribute("aria-activedescendant", options[active].el.id);
      options[active].el.scrollIntoView({ block: "nearest" });
    }

    function go(opt) {
      close();
      if (opt.page) { input.value = ""; }
      input.blur();
      location.hash = opt.href;
    }

    function addOption(content, href, isPage) {
      var opt = { href: href, page: isPage };
      opt.el = h("div", {
        id: "ca-suggest-" + options.length,
        class: "suggest-option" + (isPage ? "" : " suggest-fulltext"),
        role: "option",
        "aria-selected": "false",
        onmousedown: function (ev) { ev.preventDefault(); }, // keep the focus in the input
        onclick: function () { go(opt); }
      }, content);
      options.push(opt);
      list.appendChild(opt.el);
    }

    function update() {
      var query = input.value.trim();
      clear(list);
      options = [];
      active = -1;
      input.removeAttribute("aria-activedescendant");
      if (!query) { close(); return; }

      var terms = CASearch.parseQuery(query);
      var matches = [];
      if (terms.length) {
        items.forEach(function (it) {
          if (CASearch.matchesAll(it.folded, terms)) {
            matches.push({ it: it, score: CASearch.scoreItem({ title: it.foldedTitle, labels: it.foldedLabels, body: "" }, terms) });
          }
        });
        matches.sort(function (a, b) {
          return b.score - a.score || treeRank(a.it) - treeRank(b.it) || collator.compare(a.it.title || "", b.it.title || "");
        });
      }
      var spaceName = (store.space.space || {}).name || "";
      matches.slice(0, MAX_SUGGESTIONS).forEach(function (match) {
        var it = match.it;
        var title = it.title || "(Untitled)";
        var parent = it.parentId ? byId[it.parentId] : null;
        var context = it.type === "blogpost"
          ? "Blog post · " + fmtDate(it.created)
          : (parent ? parent.title : spaceName);
        addOption([
          h("span", { class: "suggest-title" }, highlightedText(title, CASearch.findRanges(title, terms), "search-mark")),
          context ? h("span", { class: "suggest-context" }, context) : null
        ], hash("page/" + it.id), true);
      });
      addOption(h("span", { class: "suggest-title" }, "Search the full text for “" + query + "” →"),
        hash("pages", paramsOf({ q: query })), false);
      list.hidden = false;
      input.setAttribute("aria-expanded", "true");
    }

    function onKey(ev) {
      if (ev.isComposing || ev.keyCode === 229) { return; } // typing with an input method (Japanese, Chinese...)
      if (ev.key === "ArrowDown") {
        ev.preventDefault();
        if (list.hidden) { update(); }
        setActive(active + 1);
      } else if (ev.key === "ArrowUp") {
        ev.preventDefault();
        if (!list.hidden) { setActive(active < 0 ? options.length - 1 : active - 1); }
      } else if (ev.key === "Enter") {
        ev.preventDefault();
        var query = input.value.trim();
        if (!list.hidden && active >= 0 && options[active]) { go(options[active]); }
        else if (query) { go({ href: hash("pages", paramsOf({ q: query })), page: false }); }
      } else if (ev.key === "Escape") {
        ev.stopPropagation();
        if (!list.hidden) { ev.preventDefault(); close(); }
        else { input.blur(); }
      }
    }

    return { update: update, close: close, onKey: onKey };
  }

  function focusQuickSearch() {
    if (!dom.quickSearch) { return; }
    dom.quickSearch.focus();
    dom.quickSearch.select();
  }

  // Small screens: the sidebar is a drawer opened by the menu button of the top bar.
  // While it is open, the page behind is inert (not reachable with Tab) and the focus moves into the
  // drawer; when it closes, the focus goes back to the menu button.
  function setNavOpen(open) {
    var wasOpen = document.body.classList.contains("nav-open");
    document.body.classList.toggle("nav-open", open);
    if (dom.menuBtn) { dom.menuBtn.setAttribute("aria-expanded", open ? "true" : "false"); }
    if (dom.main) { dom.main.inert = open; }
    if (open && !wasOpen && dom.sidebar) {
      // In this order of preference: the current page in the tree, the tree filter, the first link.
      var target = [".tree-row.active .tree-link", ".tree-filter", "a[href]"].reduce(function (found, sel) {
        return found || dom.sidebar.querySelector(sel);
      }, null);
      if (target) { target.focus({ preventScroll: true }); }
    } else if (!open && wasOpen && dom.sidebar && dom.sidebar.contains(document.activeElement) && dom.menuBtn) {
      dom.menuBtn.focus();
    }
  }

  function buildShell() {
    var space = store.space.space || {};
    var spaceName = space.name || space.key || "Confluence Space";

    var brandIcon = svgEl("svg", { viewBox: "0 0 20 20", class: "brand-icon" }, [
      svgEl("path", {
        fill: "#ffffff",
        d: "M3.5 13.8c-.3.5-.1 1.1.4 1.4l2.7 1.6c.5.3 1.1.1 1.4-.4.9-1.5 2.1-2.2 4.1-1.2l2.9 1.4c.5.2 1.1 0 1.4-.5l1.3-2.7c.2-.5 0-1.1-.5-1.4l-2.9-1.4c-4.4-2.1-8.2-1.1-10.8 3.2zm13-7.6c.3-.5.1-1.1-.4-1.4L13.4 3.2c-.5-.3-1.1-.1-1.4.4-.9 1.5-2.1 2.2-4.1 1.2L5 3.4c-.5-.2-1.1 0-1.4.5L2.3 6.6c-.2.5 0 1.1.5 1.4l2.9 1.4c4.4 2.1 8.2 1.1 10.8-3.2z"
      })
    ]);

    dom.topnav = h("nav", { class: "topnav", "aria-label": "Main navigation" });
    var suggestList = h("div", {
      id: "ca-suggest", class: "suggest", role: "listbox", "aria-label": "Matching pages", hidden: true,
      onmousedown: function (ev) { ev.preventDefault(); } // clicks and scrollbar drags keep the focus in the input
    });
    dom.quickSearch = h("input", {
      type: "search",
      class: "quick-search",
      placeholder: "Search pages, macros, comments\u2026",
      title: "Search this space (keyboard shortcut: / or Ctrl+K)",
      "aria-label": "Search this space",
      "aria-keyshortcuts": "/ Control+K Meta+K",
      role: "combobox",
      "aria-autocomplete": "list",
      "aria-controls": "ca-suggest",
      "aria-expanded": "false",
      autocomplete: "off",
      spellcheck: "false"
    });
    var suggest = createSuggest(dom.quickSearch, suggestList);
    dom.quickSearch.addEventListener("input", suggest.update);
    dom.quickSearch.addEventListener("keydown", suggest.onKey);
    dom.quickSearch.addEventListener("blur", suggest.close);
    dom.quickSearch.addEventListener("focus", function () { if (dom.quickSearch.value.trim()) { suggest.update(); } });

    var menuIcon = svgEl("svg", { viewBox: "0 0 20 20", width: 20, height: 20, "aria-hidden": "true" }, [
      svgEl("path", { d: "M3 5h14M3 10h14M3 15h14", fill: "none", stroke: "currentColor", "stroke-width": 2, "stroke-linecap": "round" })
    ]);
    dom.menuBtn = h("button", {
      type: "button",
      class: "menu-btn",
      "aria-label": "Show the page tree",
      "aria-controls": "ca-sidebar",
      "aria-expanded": "false",
      onclick: function () { setNavOpen(!document.body.classList.contains("nav-open")); }
    }, menuIcon);

    var topbar = h("header", { class: "topbar" },
      dom.menuBtn,
      h("a", { href: "#/overview", class: "brand" }, brandIcon, h("span", { class: "brand-text" }, "Confluence Archive")),
      dom.topnav,
      h("div", { class: "topbar-spacer" }),
      h("div", { class: "quick-search-wrap", role: "search" }, dom.quickSearch, suggestList),
      h("span", { class: "readonly-badge", title: "Offline read-only archive" }, "Archive")
    );

    dom.sidenav = h("nav", { class: "sidenav", "aria-label": "Space sections" });
    dom.treeContainer = h("div", null);

    var filterInput = h("input", {
      type: "search",
      class: "tree-filter",
      placeholder: "Filter page tree\u2026",
      "aria-label": "Filter page tree",
      oninput: function () {
        dom.treeFilter = fold(filterInput.value.trim());
        renderTree(currentRouteId());
      }
    });

    var sidebar = h("aside", { class: "sidebar", id: "ca-sidebar" },
      h("div", { class: "sidebar-space" },
        avatar(space.key || spaceName, false, true),
        h("div", null,
          h("div", { class: "sidebar-space-name" }, spaceName),
          h("div", { class: "muted small" }, space.key || "")
        )
      ),
      dom.sidenav,
      h("div", { class: "tree-section" },
        h("div", { class: "tree-header" },
          h("span", null, "Pages (" + pages.length + ")"),
          h("span", { class: "tree-actions" },
            h("button", { type: "button", class: "tree-btn", title: "Expand all", onclick: function () {
              pages.forEach(function (p) { if (childrenById[p.id]) { expandedTreeIds.add(p.id); } });
              renderTree(currentRouteId());
            } }, "Expand"),
            h("button", { type: "button", class: "tree-btn", title: "Collapse all", onclick: function () {
              expandedTreeIds.clear();
              renderTree(currentRouteId());
            } }, "Collapse")
          )
        ),
        pages.length > 5 ? filterInput : null,
        dom.treeContainer
      ),
      h("div", { class: "sidebar-footer muted small" },
        "Archived " + fmtDate((store.space.archive || {}).generated_at)
      )
    );

    dom.sidebar = sidebar;
    dom.main = h("main", { class: "content", tabindex: "-1" });
    dom.toTop = h("button", {
      type: "button",
      class: "to-top",
      hidden: true,
      title: "Back to top",
      "aria-label": "Back to top",
      onclick: function () {
        var reduce = window.matchMedia && window.matchMedia("(prefers-reduced-motion: reduce)").matches;
        window.scrollTo({ top: 0, behavior: reduce ? "auto" : "smooth" });
      }
    }, svgEl("svg", { viewBox: "0 0 16 16", width: 16, height: 16, "aria-hidden": "true" }, [
      svgEl("path", { d: "M3.5 10L8 5.5 12.5 10", fill: "none", stroke: "currentColor", "stroke-width": 2,
        "stroke-linecap": "round", "stroke-linejoin": "round" })
    ]));

    var app = document.getElementById("app");
    clear(app);
    app.appendChild(topbar);
    app.appendChild(h("div", { class: "layout" },
      sidebar,
      h("div", { class: "sidebar-backdrop", onclick: function () { setNavOpen(false); } }),
      dom.main));
    app.appendChild(dom.toTop);
    app.hidden = false;
    var startup = document.getElementById("startup");
    if (startup) { startup.hidden = true; }
  }

  function updateNav(activeView, activeId) {
    var macroCount = Object.keys(store.space.macro_summary || {}).length;
    var links = [
      ["overview", "Overview", null],
      ["pages", "All Pages", pages.length],
      blogs.length ? ["blog", "Blog", blogs.length] : null,
      macroCount ? ["macros", "Macros", macroCount] : null
    ].filter(Boolean);

    clear(dom.topnav);
    clear(dom.sidenav);
    links.forEach(function (entry) {
      var view = entry[0], label = entry[1], count = entry[2];
      var isActive = activeView === view;
      dom.topnav.appendChild(h("a", {
        href: "#/" + view,
        class: "topnav-link" + (isActive ? " active" : "")
      }, label));
      dom.sidenav.appendChild(h("a", {
        href: "#/" + view,
        class: "sidenav-link" + (isActive ? " active" : "")
      }, h("span", null, label), count !== null ? h("span", { class: "count" }, String(count)) : null));
    });

    if (activeId && byId[activeId]) {
      var cur = byId[activeId];
      var guard = 0;
      while (cur && cur.parentId && byId[cur.parentId] && guard++ < 50) {
        expandedTreeIds.add(cur.parentId);
        cur = byId[cur.parentId];
      }
    }
    renderTree(activeId);
    revealActiveTreeRow();
  }

  // Scroll the sidebar (not the window) so the current page is visible in the tree,
  // e.g. after following a link or Prev/Next to a deep page.
  function revealActiveTreeRow() {
    var row = dom.treeContainer && dom.treeContainer.querySelector(".tree-row.active");
    if (!row || !dom.sidebar) { return; }
    var rowBox = row.getBoundingClientRect();
    var barBox = dom.sidebar.getBoundingClientRect();
    if (rowBox.top < barBox.top + 8 || rowBox.bottom > barBox.bottom - 8) {
      dom.sidebar.scrollTop += rowBox.top - barBox.top - dom.sidebar.clientHeight / 3;
    }
  }

  function renderTree(activeId) {
    clear(dom.treeContainer);
    if (!pages.length) {
      dom.treeContainer.appendChild(h("p", { class: "muted small" }, "No pages in this space."));
      return;
    }

    var filter = dom.treeFilter;
    var matchingIds = null;
    if (filter) {
      matchingIds = new Set();
      pages.forEach(function (p) {
        if (p.folded.indexOf(filter) >= 0) {
          matchingIds.add(p.id);
          var anc = p.parentId;
          var g = 0;
          while (anc && byId[anc] && g++ < 50) { matchingIds.add(anc); anc = byId[anc].parentId; }
        }
      });
    }

    var homepageId = String(store.space.homepage_id || "");

    function buildBranch(list, cls) {
      var ul = h("ul", { class: cls });
      list.forEach(function (page) {
        if (matchingIds && !matchingIds.has(page.id)) { return; }
        var kids = childrenById[page.id] || [];
        var visibleKids = matchingIds ? kids.filter(function (k) { return matchingIds.has(k.id); }) : kids;
        var isExpanded = filter ? true : expandedTreeIds.has(page.id);

        // While the tree is filtered every branch is open and cannot be closed: show a plain chevron.
        var toggle = visibleKids.length && filter
          ? h("span", { class: "tree-toggle is-open", "aria-hidden": "true" }, chevronIcon("tree-chevron"))
          : null;
        toggle = toggle || (visibleKids.length
          ? h("button", {
              type: "button",
              class: "tree-toggle",
              // Constant name: the open/closed state is announced by aria-expanded.
              "aria-label": "Child pages of " + (page.title || "this page"),
              "aria-expanded": isExpanded ? "true" : "false",
              "data-tree-id": page.id,
              onclick: function (ev) {
                ev.preventDefault();
                if (expandedTreeIds.has(page.id)) { expandedTreeIds.delete(page.id); }
                else { expandedTreeIds.add(page.id); }
                renderTree(activeId);
                // The tree is rebuilt: give the focus back to the same toggle (keyboard users).
                var again = Array.prototype.find.call(dom.treeContainer.querySelectorAll(".tree-toggle"), function (b) {
                  return b.getAttribute("data-tree-id") === page.id;
                });
                if (again) { again.focus(); }
              }
            }, chevronIcon("tree-chevron"))
          : h("span", { class: "tree-spacer" }));

        var prefix = page.id === homepageId ? "\u2302 " : "";
        var row = h("div", { class: "tree-row" + (activeId === page.id ? " active" : "") },
          toggle,
          h("a", { href: hash("page/" + page.id), class: "tree-link" }, prefix + (page.title || "(Untitled)"))
        );
        var li = h("li", null, row);
        if (visibleKids.length && isExpanded) {
          li.appendChild(buildBranch(visibleKids, "tree-children"));
        }
        ul.appendChild(li);
      });
      return ul;
    }

    dom.treeContainer.appendChild(buildBranch(rootPages, "tree-root"));
  }

  // =============================================================== overview
  function renderOverview() {
    var space = store.space.space || {};
    var arch = store.space.archive || {};
    var conf = arch.confluence || {};
    var homepageId = String(store.space.homepage_id || "");
    var homepage = homepageId ? byId[homepageId] : null;
    var macros = store.space.macro_summary || {};
    var macroEntries = Object.keys(macros).map(function (k) { return [k, macros[k]]; });
    macroEntries.sort(function (a, b) { return b[1] - a[1]; });

    var totalAttachments = items.reduce(function (acc, it) { return acc + (it.attachments || 0); }, 0);
    var totalComments = items.reduce(function (acc, it) { return acc + (it.comments || 0); }, 0);

    var labelCounts = Object.create(null);
    items.forEach(function (it) {
      (it.labels || []).forEach(function (lbl) { labelCounts[lbl] = (labelCounts[lbl] || 0) + 1; });
    });
    var topLabels = Object.keys(labelCounts).sort(function (a, b) { return labelCounts[b] - labelCounts[a]; });

    var descPlain = (((space.description || {}).plain) || {}).value || "";
    var descHtml = (((space.description || {}).view) || {}).value || "";

    var warningsBox = (arch.warnings && arch.warnings.length)
      ? h("div", { class: "message message-warning" },
          h("strong", null, "Archive warnings:"),
          h("ul", null, arch.warnings.map(function (w) { return h("li", null, w); })))
      : null;

    var mainCol = h("div", { class: "column-main" },
      descHtml
        ? h("section", { class: "module" },
            h("h2", { class: "module-title" }, "Description"),
            h("div", { class: "wiki-content" }, sanitizeHtml(descHtml, { contentId: "", attByName: {}, assetsByPath: {} })))
        : (descPlain
            ? h("section", { class: "module" }, h("h2", { class: "module-title" }, "Description"), h("p", { class: "pre-wrap" }, descPlain))
            : null),

      homepage
        ? h("section", { class: "module" },
            h("h2", { class: "module-title" }, "Space Homepage"),
            h("p", null,
              h("a", { href: hash("page/" + homepage.id), class: "button" }, "\u2302 Open " + homepage.title)))
        : null,

      macroEntries.length
        ? h("section", { class: "module" },
            h("h2", { class: "module-title" },
              "Top Macros & Plugins Used",
              h("span", { class: "count" }, String(macroEntries.length))),
            barTable(macroEntries.slice(0, 12), function (name) { return hash("pages", paramsOf({ macro: name })); }),
            macroEntries.length > 12
              ? h("p", { class: "small", style: "margin-top:8px" },
                  h("a", { href: "#/macros" }, "See all " + macroEntries.length + " macros used in this space\u2026"))
              : null)
        : null,

      topLabels.length
        ? h("section", { class: "module" },
            h("h2", { class: "module-title" }, "Content Labels", h("span", { class: "count" }, String(topLabels.length))),
            h("div", { class: "labels" }, topLabels.slice(0, 40).map(function (lbl) {
              return h("a", { href: hash("pages", paramsOf({ label: lbl })), class: "label" },
                lbl + " (" + labelCounts[lbl] + ")");
            })))
        : null
    );

    var categories = (store.space.categories || []).map(function (c) { return c && c.name; }).filter(Boolean);
    var perms = store.space.permissions;
    var permText = Array.isArray(perms)
      ? plural(perms.length, "permission rule") + " archived in space.json"
      : "Not readable with the export account";

    var sideCol = h("div", { class: "column-side" },
      h("section", { class: "module" },
        h("h2", { class: "module-title" }, "Space Information"),
        h("table", { class: "info-table" },
          h("tbody", null,
            infoRow("Key", space.key || ""),
            infoRow("Type", space.type || "global"),
            infoRow("Status", space.status || "current"),
            categories.length ? infoRow("Categories", categories.join(", ")) : null,
            infoRow("Permissions", permText)
          )
        )
      ),
      h("section", { class: "module" },
        h("h2", { class: "module-title" }, "Archive Metadata"),
        h("table", { class: "info-table" },
          h("tbody", null,
            infoRow("Source", conf.base_url || ""),
            infoRow("Confluence", (conf.version || "?") + (conf.build_number ? " (build " + conf.build_number + ")" : "")),
            infoRow("Archived (UTC)", fmtDateTime(arch.generated_at)),
            infoRow("Tool", arch.tool || ""),
            infoRow("Format", "v" + (arch.format_version || "1.0"))
          )
        )
      )
    );

    clear(dom.main);
    dom.main.appendChild(h("div", null,
      h("div", { class: "space-hero" },
        avatar(space.key || space.name, false, true),
        h("h1", null, space.name || space.key || "Space"),
        homepage ? h("a", { href: hash("page/" + homepage.id), class: "button" }, "Open Homepage") : null
      ),
      warningsBox,
      h("div", { class: "stats" },
        h("a", { href: "#/pages", class: "stat" },
          h("div", { class: "stat-value" }, String(pages.length)),
          h("div", { class: "stat-label" }, "Pages")),
        h("a", { href: blogs.length ? "#/blog" : "#/pages", class: "stat" },
          h("div", { class: "stat-value" }, String(blogs.length)),
          h("div", { class: "stat-label" }, "Blog posts")),
        h("a", { href: hash("pages", paramsOf({ hasAttachments: "1" })), class: "stat" },
          h("div", { class: "stat-value" }, String(totalAttachments)),
          h("div", { class: "stat-label" }, "Attachments")),
        h("div", { class: "stat" },
          h("div", { class: "stat-value" }, String(totalComments)),
          h("div", { class: "stat-label" }, "Comments")),
        h("a", { href: macroEntries.length ? "#/macros" : "#/overview", class: "stat" },
          h("div", { class: "stat-value" }, String(macroEntries.length)),
          h("div", { class: "stat-label" }, "Distinct macros"))
      ),
      h("div", { class: "columns" }, mainCol, sideCol)
    ));
  }

  function infoRow(label, value) {
    return h("tr", null, h("th", null, label), h("td", null, value || h("span", { class: "muted" }, "None")));
  }

  function barTable(entries, hrefFn) {
    var max = entries.reduce(function (m, e) { return Math.max(m, e[1]); }, 1);
    return h("table", { class: "bar-list" },
      h("tbody", null, entries.map(function (entry) {
        var name = entry[0], count = entry[1];
        var pct = Math.max(2, Math.round((count / max) * 100));
        return h("tr", null,
          h("td", { class: "bar-label" }, hrefFn ? h("a", { href: hrefFn(name) }, name) : name),
          h("td", { class: "bar-cell" }, h("span", { class: "bar", style: "width:" + pct + "%" })),
          h("td", { class: "bar-count num" }, String(count))
        );
      }))
    );
  }

  // ===================================================== pages & blog lists
  function renderContentList(params, contentType) {
    var isBlog = contentType === "blogpost";
    var sourceList = isBlog ? blogs : items.filter(function (it) {
      return params.get("q") ? true : it.type === "page";
    });

    var query = (params.get("q") || "").trim();
    var terms = CASearch.parseQuery(query); // folded words and "exact phrases"
    var filterLabel = params.get("label") || "";
    var filterMacro = params.get("macro") || "";
    var filterAuthor = params.get("author") || "";
    var onlyAttachments = params.get("hasAttachments") === "1";
    var onlyRestricted = params.get("restricted") === "1";
    var defaultSort = isBlog ? "created" : "tree";
    var sort = params.get("sort") || (terms.length ? "relevance" : defaultSort);
    if (sort === "relevance" && !terms.length) { sort = defaultSort; }
    var pageNum = Math.max(1, parseInt(params.get("p") || "1", 10) || 1);
    var anyFilter = terms.length || filterLabel || filterMacro || filterAuthor || onlyAttachments || onlyRestricted;

    if (terms.length && !searchReady()) {
      clear(dom.main);
      var statusMsg = h("p", { class: "muted" }, "Loading full-text search index\u2026");
      dom.main.appendChild(h("div", null, h("h1", null, isBlog ? "Blog Posts" : "Pages"), statusMsg));
      loadSearchText(function (done, total) {
        statusMsg.textContent = "Loading full-text search index (" + done + " / " + total + ")\u2026";
      }).then(function () { route(); });
      return;
    }

    var scores = Object.create(null);
    var filtered = sourceList.filter(function (it) {
      if (filterLabel && (it.labels || []).indexOf(filterLabel) < 0) { return false; }
      if (filterMacro && (it.macros || []).indexOf(filterMacro) < 0) { return false; }
      if (filterAuthor && it.lastAuthor !== filterAuthor && it.creator !== filterAuthor) { return false; }
      if (onlyAttachments && !it.attachments) { return false; }
      if (onlyRestricted && !it.restricted) { return false; }
      if (terms.length) {
        var body = store.searchFolded[it.id] || "";
        if (!CASearch.matchesAll(it.folded + "\u0001" + body, terms)) { return false; }
        scores[it.id] = CASearch.scoreItem({ title: it.foldedTitle, labels: it.foldedLabels, body: body }, terms);
      }
      return true;
    });

    filtered.sort(function (a, b) {
      if (sort === "relevance") {
        return (scores[b.id] || 0) - (scores[a.id] || 0) ||
          treeRank(a) - treeRank(b) || collator.compare(a.title || "", b.title || "");
      }
      if (sort === "title") { return collator.compare(a.title || "", b.title || ""); }
      if (sort === "updated") { return String(b.updated || "").localeCompare(String(a.updated || "")); }
      if (sort === "created") { return String(b.created || "").localeCompare(String(a.created || "")); }
      if (sort === "attachments") { return (b.attachments || 0) - (a.attachments || 0); }
      if (sort === "comments") { return (b.comments || 0) - (a.comments || 0); }
      return treeRank(a) - treeRank(b);
    });

    var totalPages = Math.max(1, Math.ceil(filtered.length / PAGE_SIZE));
    if (pageNum > totalPages) { pageNum = totalPages; }
    var slice = filtered.slice((pageNum - 1) * PAGE_SIZE, pageNum * PAGE_SIZE);

    var allLabels = uniqueSorted(sourceList, function (it) { return it.labels || []; });
    var allMacros = uniqueSorted(sourceList, function (it) { return it.macros || []; });
    var allAuthors = uniqueSorted(sourceList, function (it) { return [it.lastAuthor, it.creator].filter(Boolean); });

    function updateParam(key, val) {
      var next = new URLSearchParams(params);
      if (val) { next.set(key, val); } else { next.delete(key); }
      next.delete("p");
      location.hash = hash(isBlog ? "blog" : "pages", next);
    }

    var searchBox = h("input", {
      type: "search",
      class: "filter-search",
      value: query,
      "aria-label": "Full-text search",
      title: "All words must be found. Put an exact phrase between \"double quotes\".",
      placeholder: "Full-text search (titles, content, comments, file names) \u2014 \"quotes\" for an exact phrase\u2026",
      onkeydown: function (ev) { if (ev.key === "Enter") { updateParam("q", searchBox.value.trim()); } }
    });

    var filterBar = h("div", { class: "filters" },
      searchBox,
      h("button", { type: "button", class: "button", onclick: function () { updateParam("q", searchBox.value.trim()); } }, "Search"),
      allLabels.length ? selectFilter("Label", allLabels, filterLabel, function (v) { updateParam("label", v); }) : null,
      allMacros.length ? selectFilter("Macro", allMacros, filterMacro, function (v) { updateParam("macro", v); }) : null,
      allAuthors.length ? selectFilter("Author", allAuthors, filterAuthor, function (v) { updateParam("author", v); }) : null,
      selectFilter("Sort", [
        terms.length ? ["relevance", "Relevance"] : null,
        ["tree", "Tree order"],
        ["title", "Title (A\u2013Z)"],
        ["updated", "Last updated"],
        ["created", "Created date"],
        ["attachments", "Attachments"],
        ["comments", "Comments"]
      ].filter(Boolean), sort, function (v) { updateParam("sort", v); })
    );

    var chips = [];
    if (query) { chips.push(chip("Search: " + query, function () { updateParam("q", ""); })); }
    if (filterLabel) { chips.push(chip("Label: " + filterLabel, function () { updateParam("label", ""); })); }
    if (filterMacro) { chips.push(chip("Macro: " + filterMacro, function () { updateParam("macro", ""); })); }
    if (filterAuthor) { chips.push(chip("Author: " + filterAuthor, function () { updateParam("author", ""); })); }
    if (onlyAttachments) { chips.push(chip("With attachments", function () { updateParam("hasAttachments", ""); })); }
    if (onlyRestricted) { chips.push(chip("Restricted", function () { updateParam("restricted", ""); })); }

    var table = h("div", { class: "table-scroll" },
      h("table", { class: "data-table" },
        h("thead", null,
          h("tr", null,
            h("th", null, "Title"),
            h("th", null, "Updated"),
            h("th", null, "Last Author"),
            h("th", { class: "num" }, "Ver."),
            h("th", { class: "num" }, "Files"),
            h("th", { class: "num" }, "Comments"),
            h("th", null, "Labels / Macros")
          )
        ),
        h("tbody", null, slice.map(function (it) {
          // Tree indentation only makes sense when the whole tree is listed (parents visible).
          var indent = (!isBlog && sort === "tree" && !anyFilter && it.depth)
            ? "\u00A0\u00A0".repeat(Math.min(it.depth, 6)) + "\u2514 " : "";
          var title = it.title || "(Untitled)";
          return h("tr", null,
            h("td", { class: terms.length ? "result-cell" : null },
              indent ? h("span", { class: "muted" }, indent) : null,
              it.type === "blogpost" ? h("span", { class: "lozenge lozenge-info", style: "margin-right:6px" }, "Blog") : null,
              h("a", { href: hash("page/" + it.id, paramsOf({ hl: terms.length ? query : "" })), style: "font-weight:500" },
                terms.length ? highlightedText(title, CASearch.findRanges(title, terms), "search-mark") : title),
              it.restricted ? h("span", { class: "lozenge lozenge-warn", style: "margin-left:6px", title: "Has page restrictions" }, "Restricted") : null,
              terms.length ? searchSnippet(it.id, terms) : null
            ),
            h("td", { class: "nowrap muted" }, fmtDate(it.updated)),
            h("td", { class: "nowrap" }, it.lastAuthor || it.creator || ""),
            h("td", { class: "num muted" }, "v" + (it.version || 1)),
            h("td", { class: "num muted" }, it.attachments ? String(it.attachments) : ""),
            h("td", { class: "num muted" }, it.comments ? String(it.comments) : ""),
            h("td", null,
              h("div", { class: "labels" },
                (it.labels || []).slice(0, 4).map(function (l) {
                  return h("a", { href: hash("pages", paramsOf({ label: l })), class: "label" }, l);
                }),
                (it.macros || []).length
                  ? h("span", { class: "muted small" }, plural(it.macros.length, "macro"))
                  : null
              )
            )
          );
        }))
      )
    );

    clear(dom.main);
    dom.main.appendChild(h("div", null,
      h("h1", { style: "margin-top:0" }, isBlog ? "Blog Posts" : (query ? "Search Results" : "All Pages")),
      filterBar,
      chips.length ? h("div", { class: "filters" }, chips) : null,
      h("p", { class: "muted small", role: "status" },
        plural(filtered.length, terms.length ? "result" : "item") + (terms.length ? "" : " matching") + "."),
      filtered.length ? table : h("p", { class: "muted" }, "No matching pages found."),
      totalPages > 1 ? renderPager(pageNum, totalPages, params, isBlog ? "blog" : "pages") : null
    ));
  }

  /** Excerpt of a page's text around the search terms, with the terms highlighted. */
  function searchSnippet(id, terms) {
    var raw = store.searchText[id] || "";
    if (!raw) { return null; }
    var snip = CASearch.makeSnippet(raw, terms, 220);
    if (!snip.ranges.length) { return null; } // found in the title or labels only
    return h("div", { class: "search-snippet" },
      snip.before ? "… " : null,
      highlightedText(snip.text, snip.ranges, "search-mark"),
      snip.after ? " …" : null);
  }

  function uniqueSorted(list, getter) {
    var set = new Set();
    list.forEach(function (it) { getter(it).forEach(function (v) { if (v) { set.add(v); } }); });
    return Array.from(set).sort(collator.compare);
  }

  function selectFilter(label, options, current, onChange) {
    var sel = h("select", {
      class: "filter-select" + (current ? " active" : ""),
      "aria-label": label,
      onchange: function () { onChange(sel.value); }
    }, h("option", { value: "" }, label + ": All"));
    options.forEach(function (opt) {
      var val = Array.isArray(opt) ? opt[0] : opt;
      var text = Array.isArray(opt) ? opt[1] : opt;
      var o = h("option", { value: val }, label + ": " + text);
      if (val === current) { o.selected = true; }
      sel.appendChild(o);
    });
    return sel;
  }

  function chip(text, onRemove) {
    return h("span", { class: "chip" },
      text,
      h("button", { type: "button", class: "chip-remove", "aria-label": "Remove filter", onclick: onRemove }, "\u00D7")
    );
  }

  function renderPager(pageNum, totalPages, params, viewName) {
    function pageHref(n) {
      var next = new URLSearchParams(params);
      next.set("p", String(n));
      return hash(viewName, next);
    }
    return h("div", { class: "pager" },
      h("span", { class: "muted" }, "Page " + pageNum + " of " + totalPages),
      h("div", { style: "display:flex;gap:6px" },
        h("a", { href: pageHref(Math.max(1, pageNum - 1)), class: "button" + (pageNum <= 1 ? " disabled" : "") }, "\u2190 Previous"),
        h("a", { href: pageHref(Math.min(totalPages, pageNum + 1)), class: "button" + (pageNum >= totalPages ? " disabled" : "") }, "Next \u2192")
      )
    );
  }

  // ======================================================== macros catalog
  // How a macro is shown offline (statuses written by the archiver: confluence_archiver/macros.py).
  var RENDER_STATUS = {
    server: ["Confluence HTML", "lozenge-done", "Static HTML rendered by Confluence"],
    view: ["Confluence HTML", "lozenge-done", "Static HTML rendered by Confluence (web view)"],
    rebuilt: ["Rebuilt", "lozenge-info", "Rebuilt by the archive from the macro's data (diagram image, chart, document card...)"],
    fallback: ["Settings card", "lozenge-warn", "Interactive macro: its settings and text are shown in a card"],
    empty: ["Empty", "lozenge-error", "No static output and nothing to show"],
    structural: ["Layout", "", "Layout or navigation macro without output of its own"],
    unlocated: ["To check", "lozenge-error", "Not found as such in the rendered page (often shown inline): check visually"]
  };
  var RENDER_STATUS_ORDER = ["server", "view", "rebuilt", "structural", "fallback", "unlocated", "empty"];
  var ATTENTION = { fallback: true, empty: true, unlocated: true };

  function renderStatusBadge(status, count) {
    var def = RENDER_STATUS[status] || [status, "", ""];
    return h("span", { class: "lozenge " + def[1], title: def[2], style: "margin:0 4px 2px 0" },
      def[0] + (count !== undefined ? " × " + count : ""));
  }

  function renderMacrosCatalog() {
    var macros = store.space.macro_summary || {};
    var rendering = store.space.macro_rendering_summary || {};
    var hasAudit = Object.keys(rendering).length > 0; // archives made before the audit have none
    var entries = Object.keys(macros).map(function (name) {
      var pageUsage = items.filter(function (it) { return (it.macros || []).indexOf(name) >= 0; }).length;
      var statuses = rendering[name] || {};
      var attention = Object.keys(statuses).some(function (s) { return ATTENTION[s]; });
      return { name: name, occurrences: macros[name], pages: pageUsage, statuses: statuses, attention: attention };
    });
    entries.sort(function (a, b) { return b.occurrences - a.occurrences || collator.compare(a.name, b.name); });
    var toCheck = entries.filter(function (e) { return e.attention; }).length;

    clear(dom.main);
    dom.main.appendChild(h("div", null,
      h("h1", { style: "margin-top:0" }, "Macros & Plugins Used (" + entries.length + ")"),
      h("p", { class: "muted" },
        "Every Confluence macro found in the space's storage XML. Click a macro name to list all pages using it."),
      hasAudit
        ? h("div", { class: "message " + (toCheck ? "message-warning" : "message-info") },
            h("p", null, toCheck
              ? toCheck + " macro type(s) could not be fully rendered as static HTML. Their pages show the macro's archived "
                + "settings and text in a card (“Settings card”) or should be checked visually (“To check”)."
              : "Every macro has a static rendering in this archive."),
            h("p", { class: "small", style: "margin-top:6px" },
              RENDER_STATUS_ORDER.filter(function (s) { return s !== "view"; }).map(function (s) {
                return [renderStatusBadge(s), " " + RENDER_STATUS[s][2] + ". "];
              })))
        : null,
      entries.length
        ? h("div", { class: "table-scroll" },
            h("table", { class: "data-table" },
              h("thead", null,
                h("tr", null,
                  h("th", null, "Macro name"),
                  h("th", { class: "num" }, "Total occurrences"),
                  h("th", { class: "num" }, "Pages / Blog posts"),
                  hasAudit ? h("th", null, "Offline rendering") : null
                )
              ),
              h("tbody", null, entries.map(function (e) {
                return h("tr", { class: e.attention ? "row-attention" : null },
                  h("td", null, h("a", { href: hash("pages", paramsOf({ macro: e.name })) }, h("code", null, e.name))),
                  h("td", { class: "num" }, String(e.occurrences)),
                  h("td", { class: "num" }, String(e.pages)),
                  hasAudit
                    ? h("td", null, RENDER_STATUS_ORDER.filter(function (s) { return e.statuses[s]; }).map(function (s) {
                        return renderStatusBadge(s, e.statuses[s]);
                      }))
                    : null
                );
              }))
            ))
        : h("p", { class: "muted" }, "No macros used in this space.")
    ));
  }

  // ===================================================== single page / blog
  var renderToken = 0;

  function renderPage(contentId, params, restoreY) {
    var token = ++renderToken;
    clear(dom.main);
    dom.main.appendChild(h("p", { class: "muted" }, "Loading page\u2026"));

    loadContent(contentId).then(function (content) {
      // Another page was requested while this one was loading: do not draw over it.
      if (token !== renderToken) { return; }
      drawContent(content, params, restoreY);
    }).catch(function (err) {
      if (token !== renderToken) { return; }
      clear(dom.main);
      dom.main.appendChild(h("div", { class: "message message-error" },
        h("strong", null, "Could not load page " + contentId + ": "),
        String(err && err.message ? err.message : err)
      ));
    });
  }

  function buildOnThisPageToc(headings) {
    var topHeadings = headings.filter(function (hd) { return hd.level <= 3; });
    if (topHeadings.length < 3) { return null; }
    var minLvl = topHeadings.reduce(function (m, hd) { return Math.min(m, hd.level); }, 3);
    var entries = [];
    var collapsed = readTocCollapsedPref();
    var list;
    var toggle = h("button", { type: "button", class: "page-toc-toggle" });
    var el = h("aside", { class: "page-toc", "aria-label": "On this page" },
      h("div", { class: "page-toc-head" }, h("div", { class: "page-toc-title" }, "On this page"), toggle),
      list = h("ul", null, topHeadings.map(function (hd) {
        var rel = Math.min(3, Math.max(1, hd.level - minLvl + 1));
        var link = h("a", {
          href: "#" + encodeURIComponent(hd.anchor),
          onclick: function (ev) { ev.preventDefault(); scrollToContentAnchor(hd.anchor); }
        }, hd.text);
        entries.push({ heading: hd.el, link: link });
        return h("li", { class: "toc-l" + rel }, link);
      }))
    );
    // The panel can be folded into a small button (choice remembered), so it never hides the page.
    function apply() {
      el.classList.toggle("is-collapsed", collapsed);
      list.hidden = collapsed;
      clear(toggle);
      toggle.appendChild(document.createTextNode(collapsed ? "\u2630" : "\u00BB"));
      toggle.setAttribute("aria-expanded", collapsed ? "false" : "true");
      toggle.title = collapsed ? "Show \u201COn this page\u201D" : "Hide this panel";
      toggle.setAttribute("aria-label", toggle.title);
    }
    toggle.addEventListener("click", function () {
      collapsed = !collapsed;
      writeTocCollapsedPref(collapsed);
      apply();
    });
    apply();
    return { el: el, entries: entries };
  }

  var TOC_PREF_KEY = "confluence-archive-viewer-page-toc";

  function readTocCollapsedPref() {
    try { return window.localStorage.getItem(TOC_PREF_KEY) === "collapsed"; } catch (e) { return false; }
  }

  function writeTocCollapsedPref(collapsed) {
    try {
      if (collapsed) { window.localStorage.setItem(TOC_PREF_KEY, "collapsed"); }
      else { window.localStorage.removeItem(TOC_PREF_KEY); }
    } catch (e) { /* ignore: private mode */ }
  }

  // Scroll-spy: highlight in "On this page" the section being read.
  var stopScrollSpy = function () {};

  function startScrollSpy(toc) {
    stopScrollSpy();
    var entries = toc.entries;
    var current = null;
    var ticking = false;
    function update() {
      ticking = false;
      var active = null;
      for (var i = 0; i < entries.length; i++) {
        var box = entries[i].heading.getBoundingClientRect();
        if (!box.width && !box.height) { continue; } // heading inside a closed expand / hidden tab
        if (box.top <= 96) { active = entries[i]; } else { break; }
      }
      var doc = document.documentElement;
      if (window.scrollY > 0 && window.innerHeight + window.scrollY >= doc.scrollHeight - 2) {
        active = entries[entries.length - 1]; // bottom reached: the last sections may be too short to reach the top
      }
      if (active === current) { return; }
      if (current) { current.link.classList.remove("active"); }
      if (active) {
        active.link.classList.add("active");
        var tocBox = toc.el.getBoundingClientRect();
        var linkBox = active.link.getBoundingClientRect();
        if (linkBox.top < tocBox.top || linkBox.bottom > tocBox.bottom) {
          toc.el.scrollTop += linkBox.top - tocBox.top - toc.el.clientHeight / 2;
        }
      }
      current = active;
    }
    function onScroll() {
      if (!ticking) { ticking = true; window.requestAnimationFrame(update); }
    }
    window.addEventListener("scroll", onScroll, { passive: true });
    window.addEventListener("resize", onScroll);
    stopScrollSpy = function () {
      window.removeEventListener("scroll", onScroll);
      window.removeEventListener("resize", onScroll);
      stopScrollSpy = function () {};
    };
    update();
  }

  function drawContent(content, params, restoreY) {
    var space = store.space.space || {};
    var arch = store.space.archive || {};
    var conf = arch.confluence || {};
    var cid = String(content.id);
    var idxItem = byId[cid] || {};
    var viewMode = params.get("raw") === "1" ? "raw" : "rendered";
    var anchor = params.get("anchor") || "";

    var crumbs = [h("a", { href: "#/overview" }, space.name || space.key || "Space")];
    if (content.type === "blogpost") {
      crumbs.push(" / ", h("a", { href: "#/blog" }, "Blog"));
    } else {
      (content.ancestors || []).forEach(function (anc) {
        if (anc && anc.id && byId[String(anc.id)]) {
          crumbs.push(" / ", h("a", { href: hash("page/" + anc.id) }, anc.title || String(anc.id)));
        } else if (anc && anc.title) {
          crumbs.push(" / ", h("span", null, anc.title));
        }
      });
    }

    var posInTree = treeOrderIds.indexOf(cid);
    var prevId = posInTree > 0 ? treeOrderIds[posInTree - 1] : null;
    var nextId = posInTree >= 0 && posInTree < treeOrderIds.length - 1 ? treeOrderIds[posInTree + 1] : null;

    var history = content.history || {};
    var version = content.version || {};
    var createdBy = history.createdBy;
    var updatedBy = version.by || ((history.lastUpdated || {}).by);
    var createdDate = history.createdDate || "";
    var updatedDate = version.when || ((history.lastUpdated || {}).when) || createdDate;
    var verNum = version.number || 1;
    var restricted = isContentRestricted(content);

    var labels = (content.labels || []).map(function (l) { return l && l.name; }).filter(Boolean);
    var children = childrenById[cid] || [];
    var attachments = content.attachments || [];
    var allComments = content.comments || [];
    var inlineComments = allComments.filter(function (c) { return c.location === "inline"; });
    var footerComments = allComments.filter(function (c) { return c.location !== "inline"; });
    var versions = content.versions || [];
    var macros = content.macros || [];

    var ctx = makeSanitizeContext(content);
    // Empty tabs are hidden; Version History always stays visible (archive traceability).
    var tabDefs = [
      footerComments.length ? ["comments", "Comments", footerComments.length, function () { return renderCommentThreads(footerComments, ctx, false); }] : null,
      inlineComments.length ? ["inline", "Inline Comments", inlineComments.length, function () { return renderCommentThreads(inlineComments, ctx, true); }] : null,
      attachments.length ? ["attachments", "Attachments", attachments.length, function () { return renderAttachmentsGrid(attachments); }] : null,
      ["versions", "Version History", versions.length || 1, function () { return renderVersionsTable(versions); }],
      macros.length ? ["macros", "Macros Used", macros.length, function () { return renderPageMacros(macros, content.macro_rendering); }] : null,
      restricted ? ["restrictions", "Restrictions", null, function () { return renderRestrictions(content.restrictions); }] : null
    ].filter(Boolean);

    var activeTab = params.get("tab") || "";
    if (!tabDefs.some(function (def) { return def[0] === activeTab; })) { activeTab = tabDefs[0][0]; }

    // Always Confluence's full page width (the standard Confluence layout).
    dom.main.classList.add("full-width");
    var tabPanel = h("div", { class: "no-print" });
    var tabsBar = h("div", { class: "tabs" });

    function selectTab(key) {
      activeTab = key;
      clear(tabsBar);
      clear(tabPanel);
      tabDefs.forEach(function (def) {
        var btn = h("button", {
          type: "button",
          class: "tab" + (def[0] === activeTab ? " selected" : ""),
          onclick: function () { selectTab(def[0]); }
        }, def[1], def[2] !== null ? h("span", { class: "count" }, String(def[2])) : null);
        tabsBar.appendChild(btn);
        if (def[0] === activeTab) { tabPanel.appendChild(def[3]()); }
      });
    }

    function jumpToInlineComment(markerRef) {
      selectTab("inline");
      setTimeout(function () {
        var escapedRef = (typeof CSS !== "undefined" && CSS.escape)
          ? CSS.escape(markerRef)
          : String(markerRef).replace(/["\\]/g, "\\$&");
        var target = document.querySelector('[data-inline-thread="' + escapedRef + '"]');
        if (target) {
          target.scrollIntoView({ behavior: "smooth", block: "center" });
          target.classList.add("comment-flash");
          setTimeout(function () { target.classList.remove("comment-flash"); }, 1800);
        }
      }, 0);
    }

    var renderedContainer = h("div", { class: "wiki-content" });
    var bodyHtml = (content.body || {}).rendered_html || "";
    var headings = [];
    if (viewMode === "rendered") {
      if (bodyHtml.trim()) {
        renderedContainer.appendChild(sanitizeHtml(bodyHtml, ctx));
        headings = enhanceMacros(renderedContainer, content, jumpToInlineComment);
      } else {
        renderedContainer.appendChild(h("p", { class: "muted" }, "(Empty page)"));
      }
    }

    // Parts hidden by a macro's JavaScript ("display:none") that no enhancer manages: a button shows them.
    // fitContent() may find more once the page is drawn (parts hidden by an add-on's stylesheet).
    var hiddenParts = viewMode === "rendered" ? countHiddenParts(renderedContainer) : 0;
    var hiddenBtn = h("button", {
      type: "button",
      class: "button",
      "aria-pressed": "false",
      title: "Parts of this page that Confluence hides until a macro's script shows them " +
        "(the scripts of the add-ons do not run in the archive)",
      onclick: function () { setHiddenShown(!renderedContainer.classList.contains("cf-show-hidden")); }
    });
    function setHiddenShown(on) {
      renderedContainer.classList.toggle("cf-show-hidden", on);
      hiddenBtn.setAttribute("aria-pressed", on ? "true" : "false");
      hiddenBtn.textContent = (on ? "Hide" : "Show") + " hidden parts (" + hiddenParts + ")";
    }
    function updateHiddenBtn() {
      hiddenBtn.hidden = !hiddenParts;
      setHiddenShown(renderedContainer.classList.contains("cf-show-hidden"));
      pageReveal.hidden = hiddenParts ? function () { setHiddenShown(true); } : null;
    }
    updateHiddenBtn();
    renderedContainer.addEventListener("cf-hidden-parts", function () {
      hiddenParts = countHiddenParts(renderedContainer);
      updateHiddenBtn();
    });

    // Opened from search results (?hl=...): highlight the search terms in the page text.
    var hlQuery = viewMode === "rendered" && bodyHtml.trim() ? (params.get("hl") || "").trim() : "";
    var hitNav = hlQuery ? buildSearchHitNav(renderedContainer, hlQuery, cid, params) : null;

    selectTab(activeTab);

    var notesBox = (content.archive_notes && content.archive_notes.length)
      ? h("div", { class: "message message-warning" },
          h("strong", null, "Archive notes for this page:"),
          h("ul", null, content.archive_notes.map(function (n) { return h("li", null, n); })))
      : null;

    var printExtras = h("div", { class: "print-section", hidden: true },
      attachments.length ? [h("h2", null, "Attachments (" + attachments.length + ")"), renderAttachmentsGrid(attachments)] : null,
      inlineComments.length ? [h("h2", null, "Inline Comments (" + inlineComments.length + ")"), renderCommentThreads(inlineComments, ctx, true)] : null,
      footerComments.length ? [h("h2", null, "Comments (" + footerComments.length + ")"), renderCommentThreads(footerComments, ctx, false)] : null
    );

    var article = h("article", { class: "page-article" + (hitNav ? " has-hit-bar" : "") },
      h("div", { class: "print-banner" },
        "Archived from Confluence (" + (conf.base_url || "") + ") on " + fmtDateTime(arch.generated_at) +
        " \u2014 Space " + (space.key || "") + " \u2014 Page ID " + cid + " (v" + verNum + ")"),
      h("div", { class: "breadcrumbs" }, crumbs),
      h("h1", { class: "page-title" }, content.title || "(Untitled)"),
      h("div", { class: "page-byline" },
        h("span", null, "Created by ", userNode(createdBy), createdDate ? " on " + fmtDate(createdDate) : ""),
        h("span", null, "\u00B7 Last updated by ", userNode(updatedBy), updatedDate ? " on " + fmtDateTime(updatedDate) : ""),
        h("span", { class: "lozenge" }, "v" + verNum),
        restricted ? h("span", { class: "lozenge lozenge-warn" }, "Restricted") : null,
        labels.length
          ? h("span", { class: "labels" }, labels.map(function (l) {
              return h("a", { href: hash("pages", paramsOf({ label: l })), class: "label" }, l);
            }))
          : null
      ),
      h("div", { class: "toolbar" },
        prevId ? h("a", { href: hash("page/" + prevId), class: "button", title: (byId[prevId] || {}).title || "" }, "\u2190 Prev") : null,
        nextId ? h("a", { href: hash("page/" + nextId), class: "button", title: (byId[nextId] || {}).title || "" }, "Next \u2192") : null,
        h("button", {
          type: "button",
          class: "button" + (viewMode === "raw" ? " selected" : ""),
          onclick: function () {
            var next = new URLSearchParams(params);
            if (viewMode === "raw") { next.delete("raw"); } else { next.set("raw", "1"); }
            location.hash = hash("page/" + cid, next);
          }
        }, viewMode === "raw" ? "Show Rendered Page" : "View Storage XML"),
        h("button", { type: "button", class: "button", onclick: function () { window.print(); } }, "Print / Save as PDF"),
        hiddenBtn,
        idxItem.webui ? h("span", { class: "muted small", style: "margin-left:auto" }, "ID: " + cid) : null
      ),
      hitNav ? hitNav.el : null,
      notesBox,
      viewMode === "raw"
        ? h("pre", { class: "storage-xml" }, maskSecretParameters((content.body || {}).storage) || "(Empty storage XML)")
        : renderedContainer,
      children.length
        ? h("section", { class: "module", style: "margin-top:32px" },
            h("h2", { class: "module-title" }, "Child Pages", h("span", { class: "count" }, String(children.length))),
            h("ul", { class: "children-list" }, children.map(function (ch) {
              return h("li", null, h("a", { href: hash("page/" + ch.id) }, ch.title || "(Untitled)"));
            })))
        : null,
      tabsBar,
      tabPanel,
      printExtras
    );

    var rightToc = viewMode === "rendered" ? buildOnThisPageToc(headings) : null;
    clear(dom.main);
    dom.main.appendChild(h("div", { class: "page-shell" }, article, rightToc ? rightToc.el : null));

    if (typeof restoreY === "number") {
      restoreScroll(restoreY); // Back / Forward: return where the reader was
    } else if (anchor) {
      setTimeout(function () { scrollToContentAnchor(anchor); }, 0);
    } else if (hitNav && hitNav.hits.length) {
      window.scrollTo(0, 0);
      setTimeout(function () { hitNav.goTo(0, true); }, 0); // show the first match
    } else {
      window.scrollTo(0, 0);
    }
    if (rightToc) { startScrollSpy(rightToc); }
    if (viewMode === "rendered") { startContentFit(renderedContainer); }
  }

  // ------------------------------------------------- search hits inside a page
  // Elements that separate words for the in-page search (a phrase never spans two of them).
  var HIT_BLOCKS = "p, div, li, dt, dd, td, th, caption, figcaption, pre, blockquote, h1, h2, h3, h4, h5, h6, " +
    "section, article, header, footer, details, summary, tr, table, ul, ol, dl";
  // Never highlighted: SVG diagrams (<mark> is HTML), and the viewer's own buttons and labels.
  var HIT_SKIP = "svg, mark, .cf-code-gutter, .cf-code-lang, .cf-code-btn, .cf-table-filter-bar, .cf-svg-zoom-btn, .cf-deck-nav";

  /**
   * Wrap the search terms found in the page text in <mark class="cf-search-hit">. The text is read
   * block by block, so words split by inline tags ("Con<b>fluence</b>") or line breaks match, as in
   * the search index. Returns one entry per match: the list of its <mark> elements (a match over
   * "<b>foo</b> bar" needs two).
   */
  function highlightSearchHits(container, terms) {
    var walker = document.createTreeWalker(container, NodeFilter.SHOW_TEXT, null);
    var segments = [];
    var text = "";
    var lastBlock = null;
    var node;
    while ((node = walker.nextNode())) {
      var parent = node.parentNode;
      if (!parent || !parent.closest || parent.closest(HIT_SKIP)) { continue; }
      var block = parent.closest(HIT_BLOCKS) || container;
      if (lastBlock && block !== lastBlock) { text += "\u0001"; } // never matched: blocks stay apart
      lastBlock = block;
      segments.push({ node: node, start: text.length, end: text.length + node.nodeValue.length });
      text += node.nodeValue;
    }

    var ranges = CASearch.findRanges(text, terms);
    var hits = [];
    var perSegment = new Map();
    var first = 0;
    ranges.forEach(function (range, hitIndex) {
      hits.push([]);
      while (first < segments.length && segments[first].end <= range[0]) { first += 1; }
      for (var s = first; s < segments.length && segments[s].start < range[1]; s++) {
        var seg = segments[s];
        var a = Math.max(range[0], seg.start) - seg.start;
        var b = Math.min(range[1], seg.end) - seg.start;
        // White space alone is never wrapped (it may sit directly inside <tr> or <ul>).
        if (b > a && seg.node.nodeValue.slice(a, b).trim()) {
          if (!perSegment.has(s)) { perSegment.set(s, []); }
          perSegment.get(s).push([a, b, hitIndex]);
        }
      }
    });

    perSegment.forEach(function (list, s) {
      var textNode = segments[s].node;
      var value = textNode.nodeValue;
      var frag = document.createDocumentFragment();
      var last = 0;
      list.forEach(function (r) {
        if (r[0] > last) { frag.appendChild(document.createTextNode(value.slice(last, r[0]))); }
        var mark = h("mark", { class: "cf-search-hit" }, value.slice(r[0], r[1]));
        hits[r[2]].push(mark);
        frag.appendChild(mark);
        last = r[1];
      });
      if (last < value.length) { frag.appendChild(document.createTextNode(value.slice(last))); }
      textNode.parentNode.replaceChild(frag, textNode);
    });
    return hits.filter(function (marks) { return marks.length > 0; });
  }

  // Tab macros whose inactive panels may hide a search hit: [container, panels, tab triggers, is panel hidden].
  var TAB_KINDS = [
    [".aui-tabs", ":scope > .tabs-pane", ":scope > .tabs-menu > .menu-item", function (p) { return !p.classList.contains("active-pane"); }],
    [".ui-tabs", ":scope > .ui-tabs-panel", ":scope > .ui-tabs-nav > li", function (p) { return !p.classList.contains("active-pane"); }],
    [".deck", ".card", ":scope > .cf-deck-nav > .cf-deck-tab", function (p) { return p.classList.contains("cf-card-hidden"); }],
    [".rwui_tabs", ":scope > .rwui_tab_content, :scope > :not([class*='rwui_']) > .rwui_tab_content",
      ":scope > .rwui_tabs_menu > li", function (p) { return !p.classList.contains("rw_active"); }]
  ];

  /** Open the closed Expand macros and switch the tabs, languages, slides... that hide *el*. */
  function revealHidden(el) {
    var langBlock = el.closest("[data-cf-lang][hidden]");
    if (langBlock && pageReveal.language) { pageReveal.language(langBlock.getAttribute("data-cf-lang")); }
    if (pageReveal.slide) { pageReveal.slide(el); }
    var filtered = el.closest(".agdtufilterarea[hidden]");
    if (filtered) { filtered.hidden = false; }
    if (el.closest("[data-cf-hidden]") && pageReveal.hidden) { pageReveal.hidden(); }
    var refinedItem = el.closest(".rwui_expandable_item");
    while (refinedItem) {
      var refinedTitle = refinedItem.querySelector(":scope > .rwui_expandable_item_title");
      if (!refinedItem.classList.contains("rw_open") && refinedTitle) { refinedTitle.click(); }
      refinedItem = refinedItem.parentElement ? refinedItem.parentElement.closest(".rwui_expandable_item") : null;
    }
    var box = el.closest(".expand-container");
    while (box) {
      var body = box.querySelector(":scope > .expand-content");
      var control = box.querySelector(":scope > .expand-control");
      if (body && control && body.classList.contains("expand-hidden") && body.contains(el)) { control.click(); }
      box = box.parentElement ? box.parentElement.closest(".expand-container") : null;
    }
    TAB_KINDS.forEach(function (kind) {
      var container = el.closest(kind[0]);
      while (container) {
        var panels = Array.prototype.slice.call(container.querySelectorAll(kind[1]));
        var index = panels.findIndex(function (p) { return p.contains(el); });
        var triggers = container.querySelectorAll(kind[2]);
        if (index >= 0 && kind[3](panels[index]) && triggers[index]) {
          (triggers[index].querySelector("a") || triggers[index]).click();
        }
        container = container.parentElement ? container.parentElement.closest(kind[0]) : null;
      }
    });
    var panel = el.closest('[role="tabpanel"][hidden]');
    var guard = 0;
    while (panel && panel.parentElement && guard++ < 20) { // nested ARIA tabs: open every level
      var ariaPanels = Array.prototype.slice.call(panel.parentElement.querySelectorAll(':scope > [role="tabpanel"]'));
      var tablist = panel.parentElement.querySelector('[role="tablist"]');
      var tab = tablist ? tablist.querySelectorAll('[role="tab"]')[ariaPanels.indexOf(panel)] : null;
      if (tab) { tab.click(); }
      if (panel.hidden) { panel.hidden = false; }
      panel = panel.parentElement.closest('[role="tabpanel"][hidden]');
    }
    // Collapsed code block ("collapse: true" code macros)
    var codeBody = el.closest(".cf-code-body.collapsed");
    var codeToggle = codeBody && codeBody.parentElement ? codeBody.parentElement.querySelector(".cf-code-toggle") : null;
    if (codeToggle) { codeToggle.click(); }
    // Table row hidden by the quick filter of the table: clear the filter
    var row = el.closest("tr[hidden]");
    if (row) {
      var tableBox = row.closest(".table-wrap") || row.closest("table");
      var bar = tableBox ? tableBox.previousElementSibling : null;
      var filterInput = bar && bar.classList.contains("cf-table-filter-bar") ? bar.querySelector("input") : null;
      if (filterInput) {
        filterInput.value = "";
        filterInput.dispatchEvent(new Event("input"));
      } else {
        row.hidden = false;
      }
    }
  }

  function buildSearchHitNav(container, query, cid, params) {
    var terms = CASearch.parseQuery(query);
    var hits = terms.length ? highlightSearchHits(container, terms) : []; // one list of <mark> per match
    var current = -1;
    var counter = h("span", { class: "search-hit-counter", "aria-live": "polite" });
    var clearParams = new URLSearchParams(params);
    clearParams.delete("hl");

    function goTo(index, instant) {
      if (!hits.length) { return; }
      if (current >= 0) { hits[current].forEach(function (m) { m.classList.remove("current"); }); }
      current = (index + hits.length) % hits.length;
      var marks = hits[current];
      marks.forEach(function (m) { m.classList.add("current"); });
      revealHidden(marks[0]);
      var reduce = window.matchMedia && window.matchMedia("(prefers-reduced-motion: reduce)").matches;
      marks[0].scrollIntoView({ block: "center", behavior: instant || reduce ? "auto" : "smooth" });
      counter.textContent = (current + 1) + " / " + hits.length;
    }
    // Before any navigation (page opened at an anchor or at a restored position), Previous = last match.
    function next() { goTo(current < 0 ? 0 : current + 1); }
    function previous() { goTo(current < 0 ? hits.length - 1 : current - 1); }

    var quoted = "“" + query + "”";
    var el = h("div", { class: "search-hit-bar", role: "region", "aria-label": "Search matches in this page" },
      hits.length
        ? [
            h("span", null, (hits.length === 1 ? "1 match" : hits.length + " matches") + " for ", h("strong", null, quoted)),
            counter,
            h("button", { type: "button", class: "button", "aria-label": "Previous match", onclick: previous }, "↑"),
            h("button", { type: "button", class: "button", "aria-label": "Next match", onclick: next }, "↓")
          ]
        : h("span", null, h("strong", null, quoted),
            " is not in the page text: it was found in the title, labels, comments, attachment names or macro parameters."),
      h("a", {
        href: hash("page/" + cid, clearParams),
        class: "search-hit-clear",
        onclick: function (ev) {
          // Remove the highlights in place (no re-render, the reader stays where they are).
          ev.preventDefault();
          hits.forEach(function (marks) {
            marks.forEach(function (mark) {
              var parent = mark.parentNode;
              if (!parent) { return; }
              parent.replaceChild(document.createTextNode(mark.textContent), mark);
              parent.normalize();
            });
          });
          hits = [];
          var article = el.closest(".page-article");
          if (article) { article.classList.remove("has-hit-bar"); }
          el.remove();
          try { history.replaceState(history.state, "", hash("page/" + cid, clearParams)); } catch (e) { /* ignore */ }
        }
      }, "Clear highlighting")
    );
    return { el: el, hits: hits, goTo: goTo };
  }

  function isContentRestricted(content) {
    var r = content.restrictions || {};
    return Boolean(
      ((r.read || {}).users || []).length || ((r.read || {}).groups || []).length ||
      ((r.update || {}).users || []).length || ((r.update || {}).groups || []).length
    );
  }

  function renderCommentThreads(comments, ctx, isInline) {
    if (!comments.length) {
      return h("p", { class: "muted" }, isInline ? "No inline comments on this page." : "No comments on this page.");
    }
    var byCommentId = Object.create(null);
    var childrenMap = Object.create(null);
    var roots = [];

    comments.forEach(function (c) { byCommentId[String(c.id)] = c; });
    comments.forEach(function (c) {
      var pid = c.parent_comment_id ? String(c.parent_comment_id) : "";
      if (pid && byCommentId[pid]) {
        if (!childrenMap[pid]) { childrenMap[pid] = []; }
        childrenMap[pid].push(c);
      } else {
        roots.push(c);
      }
    });

    function renderOne(c) {
      var ver = c.version || {};
      var hist = c.history || {};
      var author = ver.by || hist.createdBy;
      var when = ver.when || hist.createdDate || "";
      var inlineProps = c.inline_properties || {};
      var inlineSel = inlineProps.originalSelection || "";
      var markerRef = inlineProps.markerRef || "";
      var resStatus = ((c.resolution || {}).status) || "";
      var bodyHtml = ((c.body || {}).rendered_html) || "";
      var replies = childrenMap[String(c.id)] || [];

      var bodyEl = h("div", { class: "wiki-content" });
      if (bodyHtml.trim()) {
        bodyEl.appendChild(sanitizeHtml(bodyHtml, ctx));
      }

      return h("div", { class: "comment", "data-inline-thread": markerRef || null },
        h("div", { class: "comment-header" },
          userNode(author),
          when ? h("span", null, fmtDateTime(when)) : null,
          resStatus
            ? h("span", { class: "lozenge " + (resStatus === "resolved" ? "lozenge-done" : "lozenge-info") }, resStatus)
            : null
        ),
        inlineSel ? h("div", { class: "inline-selection" }, "\u201C" + inlineSel + "\u201D") : null,
        bodyEl,
        replies.length ? h("div", { class: "comment-replies" }, replies.map(renderOne)) : null
      );
    }

    return h("div", null, roots.map(renderOne));
  }

  function renderAttachmentsGrid(attachments) {
    if (!attachments.length) { return h("p", { class: "muted" }, "No files attached to this page."); }
    return h("div", { class: "cf-attachments-grid" }, attachments.map(function (att) {
      var name = att.filename || att.title || "file";
      var arch = att.archive || {};
      var path = arch.path;
      var ok = arch.status === "ok" && path;
      var mime = String(att.mediaType || "").toLowerCase();
      var isImg = ok && (/^image\//.test(mime) || /\.(png|jpe?g|gif|svg|webp|bmp)$/i.test(name));
      var ext = name.indexOf(".") >= 0 ? name.split(".").pop().toUpperCase().slice(0, 6) : "FILE";
      var size = fmtSize(arch.size !== undefined ? arch.size : att.fileSize);

      var cardInner = [
        h("div", { class: "attachment-preview" },
          isImg ? h("img", { src: encodePath(path), alt: name, loading: "lazy" }) : h("span", { class: "file-ext" }, ext)
        ),
        h("div", { class: "attachment-meta" },
          h("div", { class: "attachment-name", title: name }, name),
          h("div", { class: "muted small" }, [size, fmtDate((att.version || {}).when)].filter(Boolean).join(" \u00B7 "))
        ),
        !ok ? h("div", { class: "attachment-status" }, arch.status || "missing") : null
      ];

      return ok
        ? h("a", { href: encodePath(path), target: "_blank", class: "attachment", title: name }, cardInner)
        : h("div", { class: "attachment missing", title: name }, cardInner);
    }));
  }

  function renderVersionsTable(versions) {
    if (!versions.length) { return h("p", { class: "muted" }, "No version history recorded."); }
    return h("div", { class: "table-scroll" },
      h("table", { class: "data-table" },
        h("thead", null,
          h("tr", null,
            h("th", null, "Version"),
            h("th", null, "Date"),
            h("th", null, "Author"),
            h("th", null, "Comment")
          )
        ),
        h("tbody", null, versions.map(function (v) {
          return h("tr", null,
            h("td", { class: "nowrap" },
              h("strong", null, "v" + (v.number || "?")),
              v.minorEdit ? h("span", { class: "muted small", style: "margin-left:6px" }, "(minor)") : null
            ),
            h("td", { class: "nowrap muted" }, fmtDateTime(v.when)),
            h("td", null, userNode(v.by)),
            h("td", { class: "pre-wrap" }, v.message || h("span", { class: "muted" }, "\u2014"))
          );
        }))
      )
    );
  }

  var SECRET_PARAM_RE = /pass(word|wd)?$|pwd|secret|token|api[-_]?key|credential|auth(orization)?$/i;
  var STORAGE_PARAM_RE = /(<ac:parameter\b[^>]*\bac:name="([^"]*)"[^>]*>)([\s\S]*?)(<\/ac:parameter>)/gi;

  /** Storage XML with the values of credential-like macro parameters (password, token...) masked. */
  function maskSecretParameters(storage) {
    return String(storage || "").replace(STORAGE_PARAM_RE, function (all, open, name, value, close) {
      return SECRET_PARAM_RE.test(name) ? open + "••••••" + close : all;
    });
  }

  function renderPageMacros(macros, rendering) {
    var audit = Array.isArray(rendering) && rendering.length === macros.length ? rendering : null;
    return h("div", { class: "table-scroll" },
      h("table", { class: "data-table" },
        h("thead", null,
          h("tr", null, h("th", null, "#"), h("th", null, "Macro"), audit ? h("th", null, "Offline rendering") : null,
            h("th", null, "Parameters"))
        ),
        h("tbody", null, macros.map(function (m, idx) {
          var p = m.params || {};
          var paramStr = Object.keys(p).map(function (k) {
            return k + "=" + (SECRET_PARAM_RE.test(k) ? "••••••" : p[k]);
          }).join(", ");
          var status = audit ? audit[idx] || {} : null;
          return h("tr", { class: status && ATTENTION[status.status] ? "row-attention" : null },
            h("td", { class: "muted num" }, String(idx + 1)),
            h("td", null, h("a", { href: hash("pages", paramsOf({ macro: m.name })) }, h("code", null, m.name))),
            status ? h("td", { class: "nowrap" }, renderStatusBadge(status.status || "unlocated"),
              status.renderer ? h("div", { class: "muted small" }, status.renderer) : null) : null,
            h("td", { class: "pre-wrap small" }, paramStr || h("span", { class: "muted" }, "None"))
          );
        }))
      )
    );
  }

  function renderRestrictions(restrictions) {
    var r = restrictions || {};
    function fmtGroup(op, label) {
      var block = r[op] || {};
      var users = (block.users || []).map(userName).filter(Boolean);
      var groups = (block.groups || []).map(function (g) { return g && g.name; }).filter(Boolean);
      if (!users.length && !groups.length) { return infoRow(label, "Unrestricted (inherits space permissions)"); }
      var parts = [];
      if (users.length) { parts.push("Users: " + users.join(", ")); }
      if (groups.length) { parts.push("Groups: " + groups.join(", ")); }
      return infoRow(label, parts.join(" | "));
    }
    return h("table", { class: "info-table" },
      h("tbody", null, fmtGroup("read", "View restrictions"), fmtGroup("update", "Edit restrictions"))
    );
  }

  // ================================================================== router
  function parseHash() {
    var raw = location.hash.replace(/^#\/?/, "");
    var qIndex = raw.indexOf("?");
    var path = qIndex >= 0 ? raw.slice(0, qIndex) : raw;
    var query = qIndex >= 0 ? raw.slice(qIndex + 1) : "";
    return { parts: path.split("/").filter(Boolean), params: new URLSearchParams(query) };
  }

  function currentRouteId() {
    var parsed = parseHash();
    return parsed.parts[0] === "page" && parsed.parts[1] ? decodeURIComponent(parsed.parts[1]) : null;
  }

  // Scroll position of each history entry (keyed through history.state), restored on Back / Forward.
  var scrollPositions = Object.create(null);
  var currentScrollKey = "";
  var scrollKeySeq = 0;

  function historyEntryKey() {
    var state = history.state;
    if (state && typeof state.caScrollKey === "string") { return state.caScrollKey; }
    var key = "s" + Date.now().toString(36) + "-" + (++scrollKeySeq);
    try { history.replaceState({ caScrollKey: key }, ""); } catch (e) { /* ignore: no restore for this entry */ }
    return key;
  }

  /**
   * Scroll back to *y*. Images above that position may not be loaded yet (the page is then too
   * short): re-apply each time one loads, until the position is reached, the reader scrolls or 4 s.
   */
  var stopScrollRestore = function () {};
  var READER_INPUTS = ["wheel", "touchstart", "keydown", "mousedown"];

  function restoreScroll(y) {
    stopScrollRestore();
    window.scrollTo(0, y);
    if (Math.abs(window.scrollY - y) < 2) { return; }
    var timer = 0;
    function retry() {
      window.scrollTo(0, y);
      if (Math.abs(window.scrollY - y) < 2) { stop(); }
    }
    function stop() {
      dom.main.removeEventListener("load", retry, true);
      READER_INPUTS.forEach(function (type) { window.removeEventListener(type, stop, true); });
      clearTimeout(timer);
      stopScrollRestore = function () {};
    }
    dom.main.addEventListener("load", retry, true); // "load" of <img> does not bubble: capture it
    READER_INPUTS.forEach(function (type) { window.addEventListener(type, stop, { capture: true, passive: true }); });
    timer = setTimeout(stop, 4000);
    stopScrollRestore = stop;
  }

  var scrollTicking = false;
  function onWindowScroll() {
    if (scrollTicking) { return; }
    scrollTicking = true;
    window.requestAnimationFrame(function () {
      scrollTicking = false;
      if (currentScrollKey) { scrollPositions[currentScrollKey] = window.scrollY; }
      if (dom.toTop) { dom.toTop.hidden = window.scrollY < 600; }
    });
  }

  function route() {
    var parsed = parseHash();
    var view = parsed.parts[0] || "overview";
    var spaceName = ((store.space.space || {}).name) || "Confluence Archive";

    currentScrollKey = historyEntryKey();
    var restoreY = scrollPositions[currentScrollKey]; // undefined for a new history entry
    renderToken += 1; // cancels the drawing of a page that is still loading
    stopScrollSpy();
    stopContentFit();
    stopScrollRestore();
    setNavOpen(false);
    dom.main.classList.remove("full-width");

    if (view === "page" && parsed.parts[1]) {
      var cid = decodeURIComponent(parsed.parts[1]);
      var pageItem = byId[cid] || {};
      document.title = (pageItem.title || "Page " + cid) + " - " + spaceName;
      // The tree shows the current page; only a blog post lights up a top-level section.
      updateNav(pageItem.type === "blogpost" ? "blog" : null, cid);
      renderPage(cid, parsed.params, restoreY);
      return;
    }
    if (view === "pages") {
      document.title = "Pages - " + spaceName;
      updateNav("pages", null);
      renderContentList(parsed.params, "page");
    } else if (view === "blog") {
      document.title = "Blog - " + spaceName;
      updateNav("blog", null);
      renderContentList(parsed.params, "blogpost");
    } else if (view === "macros") {
      document.title = "Macros - " + spaceName;
      updateNav("macros", null);
      renderMacrosCatalog();
    } else {
      document.title = spaceName + " - Confluence Archive";
      updateNav("overview", null);
      renderOverview();
    }
    if (typeof restoreY === "number") { restoreScroll(restoreY); } else { window.scrollTo(0, 0); }
  }

  var started = false;

  function showStartupError(text) {
    var startup = document.getElementById("startup");
    if (!startup) { return; }
    var help = startup.querySelector(".startup-help");
    if (help) { help.style.animation = "none"; help.style.opacity = "1"; }
    var message = startup.querySelector("p");
    if (message) {
      message.textContent = text || "The data of the archive could not be loaded (viewer/data folder missing or damaged).";
    }
  }

  function start() {
    if (started) { return; }
    if (!store.space || !store.index) {
      showStartupError();
      return;
    }
    if (!CASearch) {
      showStartupError("The file viewer/search.js of the archive is missing or damaged.");
      return;
    }
    started = true;
    try {
      prepareIndex();
      buildShell();
      // The viewer rebuilds each view itself, so it also restores the scroll position itself.
      if ("scrollRestoration" in history) { history.scrollRestoration = "manual"; }
      window.addEventListener("scroll", onWindowScroll, { passive: true });
      // The drawer only exists on narrow windows: close it when the window becomes wide.
      if (window.matchMedia) {
        var wide = window.matchMedia("(min-width: 821px)");
        var onWidthChange = function () { if (wide.matches) { setNavOpen(false); } };
        if (wide.addEventListener) { wide.addEventListener("change", onWidthChange); } else if (wide.addListener) { wide.addListener(onWidthChange); }
      }
      document.addEventListener("keydown", function (ev) {
        if (ev.key === "Escape" && document.body.classList.contains("nav-open")) { setNavOpen(false); }
        if (document.querySelector(".cf-lightbox")) { return; } // the lightbox has its own keys
        // "/" (same as the Jira archive viewer) or Ctrl+K / Cmd+K: go to the search box.
        var target = ev.target || {};
        var tag = String(target.tagName || "").toLowerCase();
        var typing = tag === "input" || tag === "textarea" || tag === "select" || target.isContentEditable;
        if ((ev.key === "k" || ev.key === "K") && (ev.ctrlKey || ev.metaKey) && !ev.altKey && !ev.shiftKey) {
          ev.preventDefault();
          focusQuickSearch();
        } else if (ev.key === "/" && !typing && !ev.ctrlKey && !ev.metaKey && !ev.altKey) {
          ev.preventDefault();
          focusQuickSearch();
        }
      });
      window.addEventListener("hashchange", route);
      route();
    } catch (err) {
      started = false;
      showStartupError("Failed to start the archive viewer: " + String(err && err.message ? err.message : err));
    }
  }

  // With <script defer>, readyState is already "interactive" while space.js and index.js
  // are still queued to execute, so we must wait for DOMContentLoaded (unless already "complete").
  if (document.readyState === "complete") {
    start();
  } else {
    document.addEventListener("DOMContentLoaded", start);
  }
})();
