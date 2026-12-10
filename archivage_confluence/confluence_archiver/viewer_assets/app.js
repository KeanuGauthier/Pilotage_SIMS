/*
 * automatic-jira-archiving - offline viewer of a Jira project archive.
 *
 * How it works
 * ------------
 * OPEN_ARCHIVE.html loads viewer/search.js (text search helpers, window.JASearch), this file
 * and two data files (viewer/data/project.js and viewer/data/index.js). Each data file calls jaLoad() with its data. The full data of
 * an issue (viewer/data/issues/<KEY>.js) and the text used by the search
 * (viewer/data/search/<n>.js) are loaded only when needed.
 * Data files are scripts and not JSON files because a page opened from the disk
 * (file://) may load scripts, but may not read JSON files.
 *
 * The pages ("views") are selected by the end of the address (location.hash), e.g.
 * #/issues?status=Done or #/issue/ABC-12, so the back/forward buttons and bookmarks work.
 *
 * Security
 * --------
 * Everything that comes from Jira is untrusted. It is inserted in the page as plain text
 * (textContent), never as HTML, with one exception: rich text fields (description,
 * comments, and plugin fields that hold HTML) are HTML produced by Jira. They go through sanitizeHtml(), which rebuilds
 * them using an allow-list of harmless tags and attributes (no scripts, no event handlers,
 * no external images, no forms). On top of that, the Content-Security-Policy of
 * OPEN_ARCHIVE.html blocks any script that is not part of the viewer and any network access.
 *
 * Plain JavaScript, no library, no build step: the file can be read and changed as is.
 */
(function () {
  "use strict";

  var DATA_DIR = "viewer/data/";
  var PAGE_SIZE = 50;
  var BOARD_COLUMN_LIMIT = 100;

  // ======================================================================= data
  // Text search helpers (viewer/search.js, loaded just before this file).
  var JASearch = window.JASearch;

  var store = {
    project: null,          // viewer/data/project.js
    index: null,            // viewer/data/index.js
    issues: Object.create(null),      // full issues already loaded, by key
    searchText: Object.create(null),  // readable text of the issues (used for the excerpts), by key
    searchFolded: Object.create(null), // same text folded (lower case, no accents), for matching
    baselines: Object.create(null),   // content of the R4J baselines already loaded, by number
    searchFilesLoaded: 0
  };

  // Called by every data file.
  window.jaLoad = function (kind, first, second) {
    if (kind === "project") { store.project = first; }
    else if (kind === "index") { store.index = first; }
    else if (kind === "issue" && first && typeof first.key === "string") { store.issues[first.key] = first; }
    else if (kind === "baseline" && second && typeof second === "object") { store.baselines[first] = second; }
    else if (kind === "search" && second && typeof second === "object") {
      // searchFormat 2 stores readable text; format 1 stored it already folded (folding twice is harmless).
      Object.keys(second).forEach(function (key) {
        var text = String(second[key] || "");
        store.searchText[key] = text;
        store.searchFolded[key] = fold(text);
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

  var ISSUE_KEY_RE = /^[A-Za-z][A-Za-z0-9_]*-\d+$/;

  function loadIssue(key) {
    if (store.issues[key]) { return Promise.resolve(store.issues[key]); }
    if (!ISSUE_KEY_RE.test(key)) { return Promise.reject(new Error("Invalid issue key")); }
    return loadScript(DATA_DIR + "issues/" + encodeURIComponent(key) + ".js").then(function () {
      if (!store.issues[key]) { throw new Error("The data file of " + key + " is empty or damaged."); }
      return store.issues[key];
    });
  }

  // The search files are loaded 4 at a time (faster than one after the other on big projects).
  var searchLoading = null;
  function loadSearchText(onProgress) {
    if (!searchLoading) {
      var total = store.index.searchFiles || 0;
      var next = 0;
      var worker = function () {
        if (next >= total) { return Promise.resolve(); }
        var n = next++;
        return loadScript(DATA_DIR + "search/" + n + ".js").then(function () {
          if (onProgress) { onProgress(store.searchFilesLoaded, total); }
          return worker();
        });
      };
      var workers = [];
      for (var w = 0; w < Math.min(4, total); w++) { workers.push(worker()); }
      searchLoading = Promise.all(workers);
    }
    return searchLoading;
  }
  function searchReady() { return store.searchFilesLoaded >= (store.index.searchFiles || 0); }

  // Index: one object per issue, plus lookup by key.
  var issues = [];
  var byKey = Object.create(null);

  function prepareIndex() {
    var cols = store.index.columns;
    issues = store.index.rows.map(function (row) {
      var issue = {};
      cols.forEach(function (col, i) { issue[col] = row[i]; });
      issue.keyNumber = keyNumber(issue.key);
      issue.folded = fold(issue.key + " " + (issue.summary || ""));
      issue.foldedLabels = (issue.labels || []).concat(issue.components || []).map(fold);
      return issue;
    });
    issues.forEach(function (issue) { byKey[issue.key] = issue; });
  }

  // ==================================================================== helpers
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
  function fold(text) { return JASearch.fold(text); }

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

  // Text colour readable on a coloured background: white, or dark when white does not reach the
  // WCAG 2.2 contrast ratio of 4.5:1 (relative luminance as defined by WCAG).
  function luminance(hex) {
    var m = /^#?([0-9a-f]{3}|[0-9a-f]{6})$/i.exec(String(hex || ""));
    if (!m) { return null; }
    var digits = m[1].length === 3 ? m[1].replace(/./g, "$&$&") : m[1];
    var channels = [0, 2, 4].map(function (i) {
      var c = parseInt(digits.slice(i, i + 2), 16) / 255;
      return c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
    });
    return 0.2126 * channels[0] + 0.7152 * channels[1] + 0.0722 * channels[2];
  }

  function readableTextColor(background) {
    var l = luminance(background);
    return l === null || 1.05 / (l + 0.05) >= 4.5 ? "#ffffff" : "#172b4d";
  }

  function keyNumber(key) {
    var match = /-(\d+)$/.exec(key || "");
    return match ? parseInt(match[1], 10) : 0;
  }

  function isEmpty(value) {
    if (value === null || value === undefined || value === "") { return true; }
    if (Array.isArray(value)) { return value.length === 0; }
    if (typeof value === "object") { return Object.keys(value).length === 0; }
    return false;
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
    Object.keys(obj).forEach(function (name) { params.set(name, obj[name]); });
    return params;
  }

  var collator = new Intl.Collator(undefined, { sensitivity: "base", numeric: true });

  // Dates are kept as Jira wrote them: "2024-03-01T10:15:30.000+0100" (local time + offset).
  var DATE_RE = /^(\d{4})-(\d{2})-(\d{2})(?:T(\d{2}):(\d{2})(?::\d{2}(?:\.\d+)?)?(Z|[+-]\d{2}:?\d{2})?)?/;

  function fmtDate(value) {
    var m = DATE_RE.exec(value || "");
    return m ? m[1] + "-" + m[2] + "-" + m[3] : (value || "");
  }

  function fmtDateTime(value) {
    var m = DATE_RE.exec(value || "");
    if (!m) { return value || ""; }
    var out = m[1] + "-" + m[2] + "-" + m[3];
    if (m[4]) {
      out += " " + m[4] + ":" + m[5];
      if (m[6] && m[6] !== "Z") {
        var offset = m[6].replace(":", "");
        out += " (UTC" + offset.slice(0, 3) + ":" + offset.slice(3) + ")";
      } else if (m[6] === "Z") {
        out += " (UTC)";
      }
    }
    return out;
  }

  function dateNode(value, withTime) {
    if (!value) { return h("span", { class: "muted" }, "None"); }
    return h("time", { title: value }, withTime === false ? fmtDate(value) : fmtDateTime(value));
  }

  // 93600 -> "26h". Plain hours: converting to days depends on the Jira "hours per day" setting.
  function fmtSeconds(seconds) {
    var total = parseInt(seconds, 10);
    if (isNaN(total)) { return ""; }
    var hours = Math.floor(total / 3600);
    var minutes = Math.floor((total % 3600) / 60);
    if (hours && minutes) { return hours + "h " + minutes + "m"; }
    return hours ? hours + "h" : minutes + "m";
  }

  function fmtSize(bytes) {
    var size = Number(bytes);
    if (!isFinite(size) || size < 0) { return ""; }
    var units = ["bytes", "KB", "MB", "GB", "TB"];
    var unit = 0;
    while (size >= 1024 && unit < units.length - 1) { size /= 1024; unit += 1; }
    return (unit === 0 ? size : size.toFixed(1)) + " " + units[unit];
  }

  // 224474000 (milliseconds) -> "2d 14h 21m". Calendar time: 24 hours per day.
  function fmtDuration(milliseconds) {
    var total = Math.floor(Number(milliseconds) / 1000);
    if (!isFinite(total) || total < 0) { return ""; }
    var parts = [];
    if (total >= 86400) { parts.push(Math.floor(total / 86400) + "d"); }
    if (total % 86400 >= 3600) { parts.push(Math.floor((total % 86400) / 3600) + "h"); }
    if (total % 3600 >= 60) { parts.push(Math.floor((total % 3600) / 60) + "m"); }
    return parts.length ? parts.join(" ") : (total % 60) + "s";
  }

  // A date written by a plugin: text, or a number of milliseconds since 1970.
  function fmtAnyDate(value) {
    if (typeof value === "number" && value > 1e11 && value < 1e14) { return fmtDateTime(new Date(value).toISOString()); }
    return value === null || value === undefined ? "" : fmtDateTime(String(value));
  }

  // JSON data is read with this, never with "object.name" alone, when the name could also be
  // a built-in such as "toString" (the history items of Jira have a field called "toString").
  function own(object, name) {
    return object && Object.prototype.hasOwnProperty.call(object, name) ? object[name] : undefined;
  }

  // Sprint of Jira Software. Jira Data Center gives it as the text dump of an internal object:
  // "com.atlassian.greenhopper.service.sprint.Sprint@1a2b[id=5,rapidViewId=3,state=CLOSED,name=Sprint 1,...]".
  // Newer versions give an object { id, name, state, startDate, endDate, goal }.
  var SPRINT_PREFIX = "com.atlassian.greenhopper.service.sprint.Sprint@";
  var SPRINT_KEY_RE = /(?:^|,)(id|rapidViewId|state|name|startDate|endDate|completeDate|activatedDate|sequence|goal|autoStartStop|synced|incompleteIssuesDestinationId)=/g;

  function sprintInfo(value) {
    if (value && typeof value === "object" && !Array.isArray(value)) {
      return typeof value.name === "string" && ("state" in value || "boardId" in value || "startDate" in value) ? value : null;
    }
    if (typeof value !== "string" || value.indexOf(SPRINT_PREFIX) !== 0) { return null; }
    var body = value.slice(value.indexOf("[") + 1, value.lastIndexOf("]"));
    var marks = [], match, info = {};
    SPRINT_KEY_RE.lastIndex = 0;
    while ((match = SPRINT_KEY_RE.exec(body)) !== null) { marks.push([match[1], match.index, SPRINT_KEY_RE.lastIndex]); }
    marks.forEach(function (mark, n) {
      var text = body.slice(mark[2], n + 1 < marks.length ? marks[n + 1][1] : body.length);
      if (text && text !== "<null>") { info[mark[0]] = text; }
    });
    return info.name ? info : null;
  }

  function fmtSprint(value) {
    var info = sprintInfo(value);
    if (!info) { return typeof value === "string" ? value : ""; }
    return info.state ? info.name + " (" + String(info.state).toLowerCase() + ")" : info.name;
  }

  // "Development" field (branches, commits, pull requests... from Bitbucket, GitLab...).
  // Jira Data Center returns it as the text dump of an internal Java object:
  // "{summaryBean=com.atlassian...SummaryBean@1a2b[...], devSummaryJson={...}}". The readable
  // counters are taken from the embedded JSON. Same rules as formatting.py (search).
  var DEV_SECTIONS = [["branch", "branch", "branches"], ["repository", "commit", "commits"],
    ["pullrequest", "pull request", "pull requests"], ["review", "review", "reviews"], ["build", "build", "builds"],
    ["deployment-environment", "deployment environment", "deployment environments"]];

  function isDevSummary(value) {
    if (typeof value === "string") { return value.indexOf("{summaryBean=") === 0 || value.indexOf("devSummaryJson=") >= 0; }
    if (value && typeof value === "object" && !Array.isArray(value)) {
      return "cachedValue" in value || (!!value.summary && typeof value.summary === "object" && "pullrequest" in value.summary);
    }
    return false;
  }

  // Reads the JSON object that starts at text[start] (the text may continue after it).
  function readJsonObject(text, start) {
    var depth = 0, inString = false;
    for (var i = start; i < text.length; i++) {
      var c = text[i];
      if (inString) {
        if (c === "\\") { i += 1; } else if (c === "\"") { inString = false; }
      } else if (c === "\"") { inString = true; }
      else if (c === "{") { depth += 1; }
      else if (c === "}") {
        depth -= 1;
        if (depth === 0) { return JSON.parse(text.slice(start, i + 1)); }
      }
    }
    throw new Error("Incomplete JSON");
  }

  function devSummaryData(value) {
    var data = value;
    if (typeof value === "string") {
      var at = value.indexOf("devSummaryJson=");
      if (at < 0 || value[at + 15] !== "{") { return null; }
      try { data = readJsonObject(value, at + 15); } catch (error) { return null; }
    }
    if (data && typeof data.cachedValue === "object" && data.cachedValue) { data = data.cachedValue; }
    return data && data.summary && typeof data.summary === "object" ? data.summary : null;
  }

  // Fallback when there is no embedded JSON: read the counters in the Java text dump.
  function devCountsFromText(text) {
    var re = /\b(branch|repository|pullrequest|review|build|deployment-environment)=com\.atlassian/g;
    var found = [], match, sections = {};
    while ((match = re.exec(text)) !== null) { found.push([match[1], match.index, re.lastIndex]); }
    found.forEach(function (item, n) {
      var part = text.slice(item[2], n + 1 < found.length ? found[n + 1][1] : text.length);
      var count = /\bcount=(\d+)/.exec(part);
      var state = /\bstate='?([A-Za-z]+)/.exec(part);
      sections[item[0]] = { overall: { count: count ? parseInt(count[1], 10) : 0, state: state ? state[1] : null } };
    });
    return sections;
  }

  function devDetails(section, overall) {
    var details = overall.details && typeof overall.details === "object" ? overall.details : {};
    function counts(source, pairs) {
      return pairs.filter(function (p) { return source[p[0]]; }).map(function (p) { return source[p[0]] + " " + p[1]; }).join(", ");
    }
    if (section === "pullrequest") {
      return counts(details, [["openCount", "open"], ["mergedCount", "merged"], ["declinedCount", "declined"]]) ||
        String(overall.state || "").toLowerCase();
    }
    if (section === "build") {
      return counts(overall, [["successfulBuildCount", "successful"], ["failedBuildCount", "failed"], ["unknownBuildCount", "unknown"]]);
    }
    if (section === "deployment-environment") {
      return (overall.topEnvironments || []).map(function (env) { return env && (env.title || env.name); }).filter(Boolean).join(", ");
    }
    return "";
  }

  // "1 branch, 3 commits, 1 pull request (merged) - Bitbucket Server", or "" when there is nothing.
  function fmtDevSummary(value) {
    var summary = devSummaryData(value) || (typeof value === "string" ? devCountsFromText(value) : {});
    var parts = [], sources = [];
    DEV_SECTIONS.forEach(function (section) {
      var item = summary[section[0]] && typeof summary[section[0]] === "object" ? summary[section[0]] : {};
      var overall = item.overall && typeof item.overall === "object" ? item.overall : {};
      var count = parseInt(overall.count, 10) || 0;
      if (count <= 0) { return; }
      var text = count + " " + (count === 1 ? section[1] : section[2]);
      var details = devDetails(section[0], overall);
      parts.push(details ? text + " (" + details + ")" : text);
      Object.keys(item.byInstanceType || {}).forEach(function (type) {
        var name = (item.byInstanceType[type] || {}).name;
        if (name && sources.indexOf(name) < 0) { sources.push(String(name)); }
      });
    });
    if (!parts.length) { return ""; }
    return parts.join(", ") + (sources.length ? " - " + sources.join(", ") : "");
  }

  // Any Jira value (user, option, version, list...) as short text.
  function fmt(value) {
    if (isEmpty(value)) { return ""; }
    if (isDevSummary(value)) { return fmtDevSummary(value); }
    if (typeof value === "boolean") { return value ? "Yes" : "No"; }
    if (typeof value === "number") { return String(value); }
    if (typeof value === "string") {
      if (value.indexOf(SPRINT_PREFIX) === 0) { return fmtSprint(value); }
      if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}/.test(value)) { return fmtDateTime(value); }
      return value;
    }
    if (Array.isArray(value)) { return value.map(fmt).filter(Boolean).join(", "); }
    if (typeof value === "object") { return fmtObject(value); }
    return String(value);
  }

  function fmtObject(value) {
    var name = objectName(value);
    return name !== null ? name : flatText(value);
  }

  var NAME_KEYS = ["name", "value", "label", "title", "key", "objectKey", "summary", "text"];

  // Short text of a Jira object when it has an obvious one (user, option, version...), else null.
  function objectName(value) {
    if (value.child && typeof value.child === "object") { return (value.value || "") + " > " + fmt(value.child); }
    if ("displayName" in value) {
      var name = value.displayName || value.name || "";
      return value.active === false ? name + " (inactive)" : name;
    }
    if ("votes" in value) { return String(value.votes || 0); }
    if ("watchCount" in value) { return String(value.watchCount || 0); }
    if ("percent" in value && "total" in value) {
      return (value.percent || 0) + "% (" + fmtSeconds(value.progress) + " of " + fmtSeconds(value.total) + ")";
    }
    if ("originalEstimate" in value || "remainingEstimate" in value || "timeSpent" in value) {
      return [["originalEstimate", "Original"], ["remainingEstimate", "Remaining"], ["timeSpent", "Logged"]]
        .filter(function (p) { return value[p[0]]; })
        .map(function (p) { return p[1] + ": " + value[p[0]]; }).join(", ");
    }
    if ("key" in value && "fields" in value) {
      return (value.key + " " + ((value.fields || {}).summary || "")).trim();
    }
    if (value.data && typeof value.data === "object" && value.data.key) {   // "Parent Link" of Advanced Roadmaps
      return (value.data.key + " " + (value.data.summary || "")).trim();
    }
    // Jira Service Management: request type, SLA, satisfaction, durations.
    if (value.requestType && typeof value.requestType === "object") {
      var state = (value.currentStatus || {}).status;
      return (value.requestType.name || "") + (state ? " (" + state + ")" : "");
    }
    if ("ongoingCycle" in value || "completedCycles" in value) { return fmtSla(value); }
    if (typeof value.rating === "number") { return value.rating + " / 5"; }
    if (typeof value.friendly === "string") { return value.friendly; }
    if (sprintInfo(value)) { return fmtSprint(value); }
    var key = nameKey(value);
    return key === null ? null : String(value[key]);
  }

  function nameKey(value) {
    for (var i = 0; i < NAME_KEYS.length; i++) {
      var found = value[NAME_KEYS[i]];
      if ((typeof found === "string" && found !== "") || typeof found === "number") { return NAME_KEYS[i]; }
    }
    return null;
  }

  // Keys of the usual Jira objects (option, version, component, project, group...) that add nothing to their name.
  var PLAIN_KEYS = new Set(("id key name value label description disabled archived released releaseDate userReleaseDate " +
    "startDate userStartDate overdue projectId subtask statusCategory projectCategory projectTypeKey avatarId active " +
    "emailAddress timeZone colorName self iconUrl avatarUrls child isAssigneeTypeValid assigneeType realAssigneeType " +
    "lead leadUserName objectKey objectType").split(" "));

  // True when the short text of objectName() says everything worth showing about this object.
  function isPlainObject(value) {
    if (objectName(value) === null) { return false; }
    if (isUser(value)) { return true; }
    var key = nameKey(value);
    if (key === null || String(value[key]) !== objectName(value)) { return true; }   // user, SLA, sprint...: specific text
    return structKeys(value).every(function (k) { return k === key || PLAIN_KEYS.has(k); });
  }

  // SLA of Jira Service Management: "Time to resolution: met (2h 10m of 8h)".
  function fmtSla(value) {
    function times(cycle) {
      var elapsed = (cycle.elapsedTime || {}).friendly, goal = (cycle.goalDuration || {}).friendly;
      return elapsed ? " (" + elapsed + (goal ? " of " + goal : "") + ")" : "";
    }
    var parts = (Array.isArray(value.completedCycles) ? value.completedCycles : []).map(function (cycle) {
      return (cycle.breached ? "breached" : "met") + times(cycle);
    });
    var ongoing = value.ongoingCycle;
    if (ongoing && typeof ongoing === "object") {
      parts.push((ongoing.breached ? "breached" : ongoing.paused ? "paused" : "running") + times(ongoing));
    }
    return (value.name ? value.name + ": " : "") + (parts.join(", ") || "not started");
  }

  var STRUCT_SKIPPED_KEYS = /^(_links|self|avatarUrls|iconUrl|expand)$/;

  function structKeys(value) {
    return Object.keys(value).filter(function (key) { return !STRUCT_SKIPPED_KEYS.test(key) && !isEmpty(value[key]); });
  }

  // "remainingTime" / "remaining_time" -> "Remaining time"
  function keyLabel(key) {
    var text = String(key).replace(/([a-z0-9])([A-Z])/g, "$1 $2").replace(/[_-]+/g, " ").trim().toLowerCase();
    return text ? text[0].toUpperCase() + text.slice(1) : String(key);
  }

  // Any other object, as "Key: value, Key: value" (never as raw JSON).
  function flatText(value) {
    if (isEmpty(value)) { return ""; }
    if (typeof value !== "object") { return fmt(value); }
    if (Array.isArray(value)) { return value.map(fmt).filter(Boolean).join(", "); }
    return structKeys(value).map(function (key) {
      var text = fmt(value[key]);
      return text ? keyLabel(key) + ": " + text : "";
    }).filter(Boolean).join(", ");
  }

  // ====================================================================== icons
  var SVG_NS = "http://www.w3.org/2000/svg";

  function svg(cls, shapes, title) {
    var el = document.createElementNS(SVG_NS, "svg");
    el.setAttribute("viewBox", "0 0 16 16");
    el.setAttribute("class", cls);
    el.setAttribute("aria-hidden", "true");
    shapes.forEach(function (shape) {
      var node = document.createElementNS(SVG_NS, shape[0]);
      Object.keys(shape[1]).forEach(function (name) { node.setAttribute(name, shape[1][name]); });
      el.appendChild(node);
    });
    var wrap = h("span", { class: "icon", title: title || null });
    wrap.appendChild(el);
    return wrap;
  }

  var WHITE = "#ffffff";
  var STROKE = { fill: "none", stroke: WHITE, "stroke-width": "1.8", "stroke-linecap": "round", "stroke-linejoin": "round" };
  function stroke(d) { return ["path", Object.assign({ d: d }, STROKE)]; }

  var TYPE_ICONS = {
    bug: ["#e5493a", [["circle", { cx: 8, cy: 8, r: 3.5, fill: WHITE }]]],
    story: ["#63ba3c", [["path", { d: "M5 3.5h6v9l-3-2.2-3 2.2z", fill: WHITE }]]],
    task: ["#4bade8", [stroke("M4.5 8.3l2.4 2.4 4.6-5")]],
    epic: ["#904ee2", [["path", { d: "M9.5 2.5L4.5 9h3.2l-1.2 4.5L11.5 7H8.3z", fill: WHITE }]]],
    subtask: ["#4bade8", [["rect", { x: 3.5, y: 3.5, width: 5.5, height: 5.5, rx: 1, fill: "none", stroke: WHITE, "stroke-width": 1.5 }],
                          ["rect", { x: 7, y: 7, width: 5.5, height: 5.5, rx: 1, fill: WHITE }]]],
    improvement: ["#63ba3c", [["path", { d: "M8 3.5l4 4.5H9.3v4.5H6.7V8H4z", fill: WHITE }]]],
    feature: ["#63ba3c", [["path", { d: "M7 4h2v3h3v2H9v3H7V9H4V7h3z", fill: WHITE }]]],
    test: ["#00a3bf", [stroke("M6.5 3.5h3M7 3.5v3.3l-2.6 4.6a.8.8 0 0 0 .7 1.1h5.8a.8.8 0 0 0 .7-1.1L9 6.8V3.5")]],
    requirement: ["#2684ff", [stroke("M5 5h6M5 8h6M5 11h3.5")]],
    other: ["#8993a4", [["circle", { cx: 8, cy: 8, r: 3, fill: "none", stroke: WHITE, "stroke-width": 1.8 }]]]
  };

  // Issue type names can be in English, French or German.
  function typeKind(name, subtask) {
    var n = fold(name);
    if (subtask || /sub-?task|sous-tache|unteraufgabe/.test(n)) { return "subtask"; }
    if (/bug|defect|defaut|anomalie|fehler/.test(n)) { return "bug"; }
    if (/epic|epopee/.test(n)) { return "epic"; }
    if (/(^|[^a-z])test|cas de test|testfall/.test(n)) { return "test"; }   // Zephyr "Test" issues
    if (/stor|recit/.test(n)) { return "story"; }
    if (/requirement|exigence|anforderung/.test(n)) { return "requirement"; }   // R4J projects
    if (/improve|amelior|verbesser/.test(n)) { return "improvement"; }
    if (/feature|fonctionnalit|funktion/.test(n)) { return "feature"; }
    if (/task|tache|aufgabe/.test(n)) { return "task"; }
    return "other";
  }

  function typeIcon(name, subtask) {
    var icon = TYPE_ICONS[typeKind(name, subtask)];
    return svg("type-icon", [["rect", { width: 16, height: 16, rx: 3, fill: icon[0] }]].concat(icon[1]), name);
  }

  var UP = "M3.5 10l4.5-4.5 4.5 4.5";
  var DOWN = "M3.5 6l4.5 4.5 4.5-4.5";
  function priorityShapes(color, paths) {
    return paths.map(function (d) {
      return ["path", { d: d, fill: "none", stroke: color, "stroke-width": "2", "stroke-linecap": "round", "stroke-linejoin": "round" }];
    });
  }

  function priorityIcon(name) {
    if (!name) { return null; }
    var n = fold(name);
    var shapes;
    if (/highest|blocker|bloquant|critical|critique|kritisch|hochste|blocker/.test(n)) {
      shapes = priorityShapes("#cd1317", ["M3.5 8l4.5-4.5 4.5 4.5", "M3.5 12.5l4.5-4.5 4.5 4.5"]);
    } else if (/lowest|trivial|tres basse|niedrigste|unwesentlich/.test(n)) {
      shapes = priorityShapes("#57a55a", ["M3.5 3.5l4.5 4.5 4.5-4.5", "M3.5 8l4.5 4.5 4.5-4.5"]);
    } else if (/high|major|majeur|haute|elevee|hoch|wichtig/.test(n)) {
      shapes = priorityShapes("#e9494a", [UP]);
    } else if (/low|minor|mineur|basse|faible|niedrig|gering/.test(n)) {
      shapes = priorityShapes("#2a8735", [DOWN]);
    } else if (/medium|normal|moyenne|mittel/.test(n)) {
      shapes = priorityShapes("#e97f33", ["M3.5 6h9", "M3.5 10h9"]);
    } else {
      shapes = [["circle", { cx: 8, cy: 8, r: 3, fill: "#8993a4" }]];
    }
    return svg("priority-icon", shapes, name);
  }

  var AVATAR_COLORS = ["#0052cc", "#00875a", "#6554c0", "#ff5630", "#ff991f", "#00a3bf", "#5243aa", "#de350b", "#36b37e", "#172b4d"];

  function avatar(name, small) {
    var text = String(name || "?");
    var words = text.replace(/\(.*?\)/g, "").trim().split(/\s+/).filter(Boolean);
    var initials = words.length > 1 ? words[0][0] + words[words.length - 1][0] : text.slice(0, 2);
    var sum = 0;
    for (var i = 0; i < text.length; i++) { sum = (sum * 31 + text.charCodeAt(i)) % 9973; }
    var el = h("span", { class: "avatar" + (small ? " avatar-small" : ""), title: text, "aria-hidden": "true" },
      initials.toUpperCase());
    el.style.backgroundColor = AVATAR_COLORS[sum % AVATAR_COLORS.length];
    el.style.color = readableTextColor(AVATAR_COLORS[sum % AVATAR_COLORS.length]);
    return el;
  }

  function userNode(user, emptyText) {
    if (!user || isEmpty(user)) { return h("span", { class: "muted" }, emptyText || "None"); }
    var name = typeof user === "string" ? user : fmt(user);
    return h("span", { class: "user" }, avatar(name, true), h("span", null, name));
  }

  var STATUS_CATEGORY_ORDER = { "new": 0, "indeterminate": 1, "done": 2 };

  function lozenge(name, category) {
    if (!name) { return h("span", { class: "muted" }, "None"); }
    return h("span", { class: "lozenge lozenge-" + (category || "default") }, name);
  }

  function statusNode(status) {
    if (!status) { return lozenge(""); }
    return lozenge(status.name || fmt(status), (status.statusCategory || {}).key);
  }

  /** Address of an issue page; *highlight* (the text searched in the list) is highlighted in the page. */
  function issueHref(key, highlight) {
    return hash("issue/" + key, highlight ? paramsOf({ hl: highlight }) : null);
  }

  function issueLink(key, text, highlight) {
    if (byKey[key]) {
      return h("a", { href: issueHref(key, highlight), class: byKey[key].statusCategory === "done" ? "issue-link done" : "issue-link" },
        text || key);
    }
    return h("span", { class: "issue-link external-issue", title: "This issue is not part of this archive" }, text || key);
  }

  function emptyNote(text) { return h("p", { class: "muted" }, text); }

  // ============================================================ HTML sanitizer
  var ALLOWED_TAGS = new Set(("a abbr b big blockquote br caption center cite code col colgroup dd del dfn div dl dt em " +
    "font h1 h2 h3 h4 h5 h6 hr i ins kbd li mark ol p pre q s samp small span strike strong sub sup table tbody td " +
    "tfoot th thead tr tt u ul var").split(" "));
  // Removed together with everything inside them.
  var DROPPED_TAGS = new Set(("script style iframe frame frameset object embed applet noscript template svg math " +
    "form input button textarea select option link meta base audio video canvas source track title head").split(" "));
  var ALLOWED_ATTRIBUTES = new Set(("class title align valign width height colspan rowspan color start type dir lang " +
    "border").split(" "));
  var UNSAFE_CSS = /url\s*\(|expression|javascript:|behavior|-moz-binding|@import|position|z-index/i;

  var EMOTICONS = {
    smile: "\u{1F642}", sad: "\u{1F641}", tongue: "\u{1F61B}", biggrin: "\u{1F603}", wink: "\u{1F609}",
    thumbs_up: "\u{1F44D}", thumbs_down: "\u{1F44E}", information: "ℹ️", check: "✅",
    error: "❌", warning: "⚠️", add: "➕", forbidden: "⛔", help_16: "❓",
    lightbulb_on: "\u{1F4A1}", lightbulb: "\u{1F4A1}", star_yellow: "⭐", star_red: "⭐",
    star_green: "⭐", star_blue: "⭐", flag: "\u{1F6A9}", flag_grey: "\u{1F3F3}️"
  };

  // context: { attachments: { "<attachment id>": "attachments/KEY-1/..." } }
  function sanitizeHtml(html, context) {
    var doc = new DOMParser().parseFromString("<!DOCTYPE html><html><body>" + String(html), "text/html");
    var out = document.createDocumentFragment();
    copyChildren(doc.body, out, context || {});
    return out;
  }

  function copyChildren(source, target, context) {
    Array.prototype.forEach.call(source.childNodes, function (node) {
      var clean = cleanNode(node, context);
      if (clean) { target.appendChild(clean); }
    });
  }

  function cleanNode(node, context) {
    if (node.nodeType === Node.TEXT_NODE) { return document.createTextNode(node.nodeValue); }
    if (node.nodeType !== Node.ELEMENT_NODE) { return null; }
    var tag = node.tagName.toLowerCase();
    if (DROPPED_TAGS.has(tag)) { return null; }
    if (tag === "img") { return cleanImage(node, context); }
    if (!ALLOWED_TAGS.has(tag)) {        // unknown tag: keep its content only
      var fragment = document.createDocumentFragment();
      copyChildren(node, fragment, context);
      return fragment;
    }
    var el = document.createElement(tag);
    Array.prototype.forEach.call(node.attributes, function (attr) {
      var name = attr.name.toLowerCase();
      if (name === "style") {
        var css = cleanStyle(attr.value);
        if (css) { el.setAttribute("style", css); }
      } else if (ALLOWED_ATTRIBUTES.has(name)) {
        el.setAttribute(name, attr.value);
      }
    });
    if (tag === "a") { cleanLink(node.getAttribute("href"), el, context); }
    copyChildren(node, el, context);
    return el;
  }

  function cleanStyle(css) {
    return String(css).split(";").filter(function (rule) {
      return rule.trim() && !UNSAFE_CSS.test(rule);
    }).join(";");
  }

  function attachmentPath(url, context) {
    var m = /\/secure\/(?:attachment|thumbnail)\/(\d+)\//.exec(url || "");
    return m && context.attachments ? context.attachments[m[1]] || null : null;
  }

  function cleanLink(href, el, context) {
    href = String(href || "").trim();
    var local = attachmentPath(href, context);
    if (local) {
      el.setAttribute("href", fileHref(local, context.issueKey));
      if (opensDirectly(local)) { el.setAttribute("target", "_blank"); }
      return;
    }
    var browse = /\/browse\/([A-Za-z][A-Za-z0-9_]*-\d+)\/?(?:[?#].*)?$/.exec(href);
    if (browse && byKey[browse[1].toUpperCase()]) {
      el.setAttribute("href", hash("issue/" + browse[1].toUpperCase()));
      return;
    }
    if (isJiraServerUrl(href)) {
      // Pages of the old Jira server (user profiles, other projects...): they will not exist any more.
      el.setAttribute("title", "Link to the former Jira server: " + href);
      return;
    }
    if (/^(https?:|mailto:)/i.test(href)) {
      el.setAttribute("href", href);
      el.setAttribute("target", "_blank");
      el.setAttribute("rel", "noopener noreferrer");
      el.classList.add("external");
    }
    // Any other link (e.g. a page of the old Jira server) is kept as plain text.
  }

  function isJiraServerUrl(url) {
    var base = String(((store.project.archive || {}).jira || {}).base_url || "").replace(/\/+$/, "").toLowerCase();
    var lower = url.toLowerCase();
    return !!base && (lower === base || lower.indexOf(base + "/") === 0);
  }

  function cleanImage(node, context) {
    var src = node.getAttribute("src") || "";
    var alt = node.getAttribute("alt") || "";
    if (/emoticon/.test(node.getAttribute("class") || "") || /\/images\/icons\//.test(src)) {
      var name = (src.split("?")[0].split("/").pop() || "").replace(/\.\w+$/, "");
      return document.createTextNode(EMOTICONS[name] || (alt || "(" + name + ")"));
    }
    var local = attachmentPath(src, context);
    if (!local) {
      return h("span", { class: "missing-image" }, "[Image not available in the archive" + (alt ? ": " + alt : "") + "]");
    }
    var img = h("img", { src: encodePath(local), alt: alt, loading: "lazy", class: "rich-image" });
    ["width", "height"].forEach(function (name) {
      var value = node.getAttribute(name);
      if (value && /^\d+(\.\d+)?(px)?$/.test(value)) { img.setAttribute(name, value.replace("px", "")); }
    });
    return h("a", { href: fileHref(local, context.issueKey), target: opensDirectly(local) ? "_blank" : null, title: "Open the image" }, img);
  }

  // Files of the archive that the browser may open directly: only common, passive kinds (allow-list; a page
  // opened from the disk is typed by its extension). Any other file (web pages, SVG, XML, scripts, unknown
  // kinds, no extension...) could contain programs or load content from the Internet: it is never opened
  // directly, but through viewFile(). In Jira, the "Attachment Security Policy" forces downloads for this reason.
  var DIRECT_FILE_RE = new RegExp("\\.(png|jpe?g|gif|bmp|webp|ico|tiff?|pdf|txt|log|csv|tsv|md|json|docx?|xlsx?|" +
    "pptx?|odt|ods|odp|rtf|vsdx?|mpp|zip|7z|gz|tgz|tar|rar|mp3|m4a|wav|ogg|mp4|m4v|webm|mov|avi|wmv|eml|msg)$", "i");

  function opensDirectly(path) { return DIRECT_FILE_RE.test(path || ""); }

  /** Link to a file of the archive: the file itself when it is a passive kind, else its protected page. */
  function fileHref(path, issueKey) {
    return opensDirectly(path) ? encodePath(path) : hash("file", paramsOf({ path: path, issue: issueKey || "" }));
  }

  // Some fields hold raw HTML as their value (e.g. fields computed by ScriptRunner or other plugins:
  // '<span style="background:green">Green</span>'). Jira displays them formatted: so does the viewer.
  var HTML_TAG_RE = /<\/?(?:a|b|big|blockquote|br|center|code|dd|del|div|dl|dt|em|font|h[1-6]|hr|i|img|ins|li|ol|p|pre|s|small|span|strike|strong|sub|sup|table|tbody|td|th|thead|tr|tt|u|ul)\b[^<>]*>/i;

  function looksLikeHtml(value) { return typeof value === "string" && HTML_TAG_RE.test(value); }

  function htmlValue(value, context) {
    var block = /<\/?(?:blockquote|br|div|dl|h[1-6]|hr|li|ol|p|pre|table|ul)\b/i.test(value);
    return h(block ? "div" : "span", { class: "rich" + (block ? "" : " inline") }, sanitizeHtml(value, context));
  }

  function richText(html, plain, context) {
    if (html && String(html).trim()) {
      return h("div", { class: "rich" }, sanitizeHtml(html, context));
    }
    var text = fmt(plain);
    return text ? h("div", { class: "rich plain" }, linkify(text)) : emptyNote("None");
  }

  // -------------------------------------------------- values of any kind, as page elements
  // Web addresses and keys of archived issues inside a plain text become links.
  var LINK_RE = /\bhttps?:\/\/[^\s<>"'`]+|\b[A-Z][A-Z0-9_]+-\d+\b/g;

  function linkify(text) {
    text = String(text);
    var out = [], last = 0, match;
    LINK_RE.lastIndex = 0;
    while ((match = LINK_RE.exec(text)) !== null) {
      var found = match[0], node = null;
      if (/^https?:\/\//.test(found)) {
        // Punctuation that ends the sentence is not part of the address.
        var trail = (found.indexOf("(") < 0 ? /[.,;:!?'"\]})]+$/ : /[.,;:!?'"\]}]+$/).exec(found);
        if (trail) { found = found.slice(0, -trail[0].length); LINK_RE.lastIndex = match.index + found.length; }
        node = h("a", null, found);
        cleanLink(found, node, {});
      } else if (byKey[found]) {
        node = issueLink(found);
      }
      if (node) {
        out.push(text.slice(last, match.index), node);
        last = match.index + found.length;
      }
    }
    out.push(text.slice(last));
    return out;
  }

  // Some plugins store their value as JSON text: '{"a": 1}'. Returns the data, or undefined.
  function parseJsonText(text) {
    var t = text.trim();
    var wrapped = (t[0] === "{" && t[t.length - 1] === "}") || (t[0] === "[" && t[t.length - 1] === "]");
    if (!wrapped || t.length < 2 || t.length > 500000) { return undefined; }
    try {
      var data = JSON.parse(t);
      return data && typeof data === "object" && !isEmpty(data) ? data : undefined;
    } catch (error) { return undefined; }
  }

  function isUser(value) { return !!value && typeof value === "object" && !Array.isArray(value) && "displayName" in value; }

  function stringNode(text, context) {
    if (looksLikeHtml(text)) { return htmlValue(text, context || {}); }
    var special = fmt(text);                       // dates, sprints, "Development" summary
    if (special !== text) { return h("span", null, special); }
    return h("span", { class: "pre-wrap" }, linkify(text));
  }

  // Lists and objects nobody planned for (fields of plugins): shown as a readable outline.
  function structNode(value, context, depth) {
    depth = depth || 0;
    if (value === null || value === undefined) { return document.createTextNode(""); }
    if (typeof value === "string") { return stringNode(value, context); }
    if (typeof value !== "object") { return document.createTextNode(fmt(value)); }
    if (depth > 6) { return document.createTextNode(flatText(value)); }
    if (isUser(value)) { return userNode(value); }
    if (Array.isArray(value)) {
      var simple = value.every(function (v) { return v === null || typeof v !== "object" || (!Array.isArray(v) && isPlainObject(v)); });
      if (simple) {
        return h("span", null, value.filter(function (v) { return !isEmpty(v); }).map(function (v, n) {
          return [n ? ", " : null, structNode(v, context, depth + 1)];
        }));
      }
      return h("ul", { class: "struct-list" }, value.filter(function (v) { return !isEmpty(v); }).map(function (v) {
        return h("li", null, structNode(v, context, depth + 1));
      }));
    }
    if (isPlainObject(value)) { return document.createTextNode(objectName(value)); }
    return h("dl", { class: "struct" }, structKeys(value).map(function (key) {
      return h("div", null, h("dt", null, keyLabel(key) + ":"), h("dd", null, structNode(value[key], context, depth + 1)));
    }));
  }

  // "Time in Status" of Jira Software: "<status id>_*:*_<times>_*:*_<milliseconds>" joined by "_*|*_".
  var TIME_IN_STATUS_RE = /^\d+_\*:\*_\d+_\*:\*_\d+(?:_\*\|\*_\d+_\*:\*_\d+_\*:\*_\d+)*$/;

  // Status id -> { name, category }: statuses of the project, plus those seen in the history of the issue.
  function statusCatalog(issue) {
    var catalog = {};
    function add(id, name, category) {
      if (id === null || id === undefined || !name || catalog[String(id)]) { return; }
      catalog[String(id)] = { name: String(name), category: category || "" };
    }
    (store.project.statuses_by_issue_type || []).forEach(function (type) {
      ((type || {}).statuses || []).forEach(function (s) { if (s) { add(s.id, s.name, (s.statusCategory || {}).key); } });
    });
    var current = fieldValue(issue, "status");
    if (current && typeof current === "object") { add(current.id, current.name, (current.statusCategory || {}).key); }
    (issue.changelog || []).forEach(function (history) {
      ((history || {}).items || []).forEach(function (item) {
        if (String(own(item, "field") || "").toLowerCase() !== "status") { return; }
        add(own(item, "from"), own(item, "fromString"));
        add(own(item, "to"), own(item, "toString"));
      });
    });
    return catalog;
  }

  function timeInStatusNode(value, issue) {
    var catalog = statusCatalog(issue);
    var rows = value.split("_*|*_").map(function (part) {
      var bits = part.split("_*:*_");
      return { status: catalog[bits[0]] || { name: "Status " + bits[0], category: "" }, times: parseInt(bits[1], 10), ms: Number(bits[2]) };
    }).sort(function (a, b) { return b.ms - a.ms; });
    return h("table", { class: "mini-table", title: "As recorded by Jira at the last status change of the issue" },
      h("thead", null, h("tr", null, h("th", { scope: "col" }, "Status"), h("th", { scope: "col", class: "num" }, "Times"),
        h("th", { scope: "col", class: "num" }, "Total time"))),
      h("tbody", null, rows.map(function (row) {
        return h("tr", null, h("td", null, lozenge(row.status.name, row.status.category)),
          h("td", { class: "num" }, String(row.times)), h("td", { class: "num" }, fmtDuration(row.ms)));
      })));
  }

  function sprintNodes(value) {
    var sprints = (Array.isArray(value) ? value : [value]).map(sprintInfo).filter(Boolean);
    if (!sprints.length) { return null; }
    var categories = { closed: "done", active: "indeterminate", future: "new" };
    return h("span", { class: "value-list" }, sprints.map(function (sprint) {
      var state = String(sprint.state || "").toLowerCase();
      var dates = [sprint.startDate, sprint.completeDate || sprint.endDate].filter(Boolean).map(fmtDate).join(" to ");
      return h("span", { class: "with-icon" },
        h("a", { href: hash("issues", paramsOf({ sprint: sprint.name })), title: [dates, sprint.goal].filter(Boolean).join(" - ") || null }, sprint.name),
        state ? h("span", { class: "lozenge lozenge-" + (categories[state] || "default") }, state) : null);
    }));
  }

  // Objects of "Assets" (formerly Insight): "Server PAR-01 (ITSM-123)" -> name + key.
  function assetNodes(value) {
    var items = (Array.isArray(value) ? value : [value]).filter(function (v) { return !isEmpty(v); });
    return h("span", { class: "labels" }, items.map(function (item) {
      var name, key = "";
      if (item && typeof item === "object") {
        name = item.label || item.name || item.objectKey || fmt(item);
        key = item.objectKey && item.objectKey !== name ? String(item.objectKey) : "";
      } else {
        var match = /^([\s\S]*\S)\s+\(([A-Za-z][A-Za-z0-9_]*-\d+)\)$/.exec(String(item));
        name = match ? match[1] : String(item);
        key = match ? match[2] : "";
      }
      return h("span", { class: "label asset" }, name, key ? h("span", { class: "muted" }, " " + key) : null);
    }));
  }

  function fieldSchema(fieldId) { return ((store.project.fields || {})[fieldId] || {}).schema || {}; }

  // A field that only says "nothing to show" (e.g. the "Parent Link" object of an issue without parent).
  function isBlankObject(value) {
    return !!value && typeof value === "object" && !Array.isArray(value) && value.showField === false && !value.data;
  }

  // The value of any field, chosen from the type of the field and from the shape of the value.
  function fieldNode(fieldId, field, issue, context) {
    var value = field.value;
    var schema = fieldSchema(fieldId);
    var custom = String(schema.custom || "");
    if (typeof value === "string" && TIME_IN_STATUS_RE.test(value)) { return timeInStatusNode(value, issue); }
    if (/:gh-sprint$/.test(custom) || sprintInfo(Array.isArray(value) ? value[0] : value)) {
      var sprints = sprintNodes(value);
      if (sprints) { return sprints; }
    }
    if (/insight|cmdb|assets/i.test(custom) && !looksLikeHtml(value)) { return assetNodes(value); }
    if (Array.isArray(value) && value.length && (/:labels$/.test(custom) || (schema.type === "array" && schema.items === "string")) &&
        value.every(function (v) { return typeof v === "string" && v.length < 60 && !byKey[v] && !looksLikeHtml(v); })) {
      return h("span", { class: "labels" }, value.map(function (label) { return h("span", { class: "label" }, label); }));
    }
    if (typeof value === "string" && (schema.type === "date" || schema.type === "datetime") && DATE_RE.test(value)) {
      return dateNode(value, schema.type === "datetime");
    }
    return genericValue(value, context);
  }

  // Tables, outlines and paragraphs need the whole width of the "Details" block.
  function isWideNode(node) {
    if (!node || node.nodeType !== Node.ELEMENT_NODE) { return false; }
    return /^(TABLE|DL|UL|DIV)$/.test(node.tagName) || !!node.querySelector("table, dl, ul, ol, div, p, pre");
  }

  function genericValue(value, context) {
    context = context || {};
    if (isEmpty(value)) { return h("span", { class: "muted" }, "None"); }
    if (typeof value === "string") {
      if (byKey[value]) { return issueLink(value, value + " " + byKey[value].summary); }
      var parsed = isDevSummary(value) ? undefined : parseJsonText(value);
      return parsed !== undefined ? structNode(parsed, context) : stringNode(value, context);
    }
    if (typeof value !== "object") { return h("span", null, fmt(value)); }
    if (isDevSummary(value)) { return h("span", null, fmtDevSummary(value) || "None"); }
    if (isUser(value)) { return userNode(value); }
    if (Array.isArray(value)) {
      if (value.every(isUser)) { return h("span", { class: "value-list" }, value.map(function (v) { return userNode(v); })); }
      if (value.every(function (v) { return typeof v === "string" && byKey[v]; })) {
        return h("span", { class: "value-list" }, value.map(function (v) { return issueLink(v, v + " " + byKey[v].summary); }));
      }
    } else {
      var linked = value.key && value.fields ? value : (value.data && typeof value.data === "object" && value.data.key ? value.data : null);
      if (linked) {
        var summary = (linked.fields || {}).summary || linked.summary || (byKey[linked.key] || {}).summary || "";
        return issueLink(String(linked.key), (linked.key + " " + summary).trim());
      }
    }
    return structNode(value, context);
  }

  // ===================================================================== layout
  var app, main, navLinks = {}, quickSearch;
  var lastListHash = "#/issues";
  var lastResults = [];        // keys of the last issue list shown (for previous / next)
  var lastResultsHighlight = ""; // text searched in that list (kept by previous / next)
  var activityTab = "comments";

  function projectInfo() { return store.project.project || {}; }

  function buildLayout() {
    var project = projectInfo();
    var archive = store.project.archive || {};
    app = document.getElementById("app");

    quickSearch = h("input", { type: "search", name: "q", class: "quick-search", placeholder: "Search issues",
      "aria-label": "Search issues (key or text)", role: "combobox", "aria-autocomplete": "list", "aria-expanded": "false",
      "aria-controls": "quick-suggest", autocomplete: "off", spellcheck: "false" });
    var suggestList = h("div", { class: "suggest", id: "quick-suggest", role: "listbox", "aria-label": "Matching issues", hidden: true });
    var suggest = createSuggest(quickSearch, suggestList);
    quickSearch.addEventListener("input", suggest.update);
    quickSearch.addEventListener("keydown", suggest.onKey);
    quickSearch.addEventListener("blur", function () { setTimeout(suggest.close, 150); });
    var form = h("form", { class: "quick-search-form", role: "search", onsubmit: function (event) { event.preventDefault(); } },
      h("div", { class: "quick-search-wrap" }, quickSearch, suggestList));

    function nav(id, label, target) {
      navLinks[id] = h("a", { href: target, class: "topnav-link" }, label);
      return navLinks[id];
    }

    var header = h("header", { class: "topbar" },
      h("a", { href: "#/", class: "brand", title: "Project summary" },
        svg("brand-icon", [["rect", { x: 1.5, y: 3, width: 13, height: 10.5, rx: 1.5, fill: "none", stroke: WHITE, "stroke-width": 1.5 }],
          ["path", { d: "M1.5 6.5h13M6 9h4", fill: "none", stroke: WHITE, "stroke-width": 1.5, "stroke-linecap": "round" }]]),
        h("span", null, "Jira archive")),
      h("nav", { class: "topnav" }, nav("issues", "Issues", "#/issues"), nav("board", "Board", "#/board")),
      h("div", { class: "topbar-spacer" }),
      form,
      h("span", { class: "readonly-badge", title: "This is an archive: nothing can be changed" }, "Read-only archive"));

    function side(id, label, target) {
      navLinks["side-" + id] = h("a", { href: target, class: "sidenav-link" }, label);
      return navLinks["side-" + id];
    }

    var sidebar = h("aside", { class: "sidebar" },
      h("div", { class: "sidebar-project" },
        projectAvatar(project, 40),
        h("div", null,
          h("div", { class: "sidebar-project-name" }, project.name || project.key || "Project"),
          h("div", { class: "muted small" }, (project.key || "") + (project.projectTypeKey ? " · " + project.projectTypeKey + " project" : "")))),
      h("nav", { class: "sidenav" },
        side("summary", "Summary", "#/"),
        side("issues", "Issues", "#/issues"),
        side("board", "Board", "#/board"),
        side("components", "Components", "#/components"),
        side("versions", "Versions", "#/versions"),
        allSprints().length ? side("sprints", "Sprints", "#/sprints") : null,
        r4j.tree ? side("requirements", "Requirements", "#/requirements") : null,
        r4j.baselines.length ? side("baselines", "Baselines", "#/baselines") : null),
      h("div", { class: "sidebar-footer muted small" },
        "Archived on " + fmtDate(archive.generated_at),
        h("br"), "Read-only copy, works offline."));

    main = h("main", { class: "content", id: "content", tabindex: "-1" });
    // WCAG 2.4.1 "Bypass Blocks": first stop of the Tab key, jumps over the top bar and the menu.
    var skip = h("a", { class: "skip-link", href: "#content", onclick: function (event) {
      event.preventDefault();  // a plain "#content" address would be taken for a page of the viewer
      var heading = main.querySelector("h1");
      if (heading) { focusHeading(); } else { main.focus(); }
    } }, "Skip to the content");
    appendAll(app, [skip, header, h("div", { class: "layout" }, sidebar, main)]);
  }

  /**
   * Suggestions under the top-bar search box (WAI-ARIA combobox + listbox pattern): up to 8 issues whose
   * key or summary match, plus "Search the full text". Up / Down to choose, Enter to open, Escape to close.
   * The focus stays in the input; the chosen option is announced with aria-activedescendant.
   * Same component as in the Confluence viewer.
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
      options.forEach(function (opt, i) { opt.el.setAttribute("aria-selected", i === active ? "true" : "false"); });
      input.setAttribute("aria-activedescendant", options[active].el.id);
      options[active].el.scrollIntoView({ block: "nearest" });
    }

    function go(href, clearInput) {
      close();
      if (clearInput) { input.value = ""; }
      input.blur();
      location.hash = href;
    }

    function addOption(content, href, isIssue) {
      var opt = { href: href, issue: isIssue };
      opt.el = h("div", { id: "ja-suggest-" + options.length, class: "suggest-option" + (isIssue ? "" : " suggest-fulltext"),
        role: "option", "aria-selected": "false",
        onmousedown: function (event) { event.preventDefault(); },  // keep the focus in the input
        onclick: function () { go(opt.href, opt.issue); } }, content);
      options.push(opt);
      list.appendChild(opt.el);
    }

    function fullTextHref(query) { return hash("issues", paramsOf({ q: query })); }

    function update() {
      var query = input.value.trim();
      clear(list);
      options = [];
      active = -1;
      input.removeAttribute("aria-activedescendant");
      if (!query) { close(); return; }
      var terms = JASearch.parseQuery(query);
      var exact = byKey[query.toUpperCase()];
      var matches = [];
      if (terms.length) {
        issues.forEach(function (issue) {
          if (issue === exact || !JASearch.matchesAll(issue.folded, terms)) { return; }
          matches.push({ issue: issue, score: JASearch.scoreItem({ title: issue.folded, labels: issue.foldedLabels, body: "" }, terms) });
        });
        matches.sort(function (a, b) { return b.score - a.score || cmpKey(a.issue, b.issue); });  // "ABC-1" -> ABC-10, ABC-11...
      }
      if (exact) { matches.unshift({ issue: exact }); }
      matches.slice(0, MAX_SUGGESTIONS).forEach(function (match) {
        var issue = match.issue;
        var label = issue.key + "  " + (issue.summary || "(no summary)");
        addOption([
          h("span", { class: "suggest-title" }, highlightedText(label, JASearch.findRanges(label, terms), "search-mark")),
          h("span", { class: "suggest-context" }, [issue.type, issue.status, issue.assignee].filter(Boolean).join(" · "))
        ], issueHref(issue.key), true);
      });
      addOption(h("span", { class: "suggest-title" }, "Search the full text for “" + query + "” →"), fullTextHref(query), false);
      list.hidden = false;
      input.setAttribute("aria-expanded", "true");
    }

    function onKey(event) {
      if (event.isComposing || event.keyCode === 229) { return; }  // typing with an input method (Japanese, Chinese...)
      if (event.key === "ArrowDown") {
        event.preventDefault();
        if (list.hidden) { update(); }
        setActive(active + 1);
      } else if (event.key === "ArrowUp") {
        event.preventDefault();
        if (!list.hidden) { setActive(active < 0 ? options.length - 1 : active - 1); }
      } else if (event.key === "Enter") {
        event.preventDefault();
        var query = input.value.trim();
        if (!list.hidden && active >= 0 && options[active]) { go(options[active].href, options[active].issue); }
        else if (byKey[query.toUpperCase()]) { go(issueHref(query.toUpperCase()), true); }  // "ABC-123" + Enter
        else if (query) { go(fullTextHref(query), false); }
      } else if (event.key === "Escape") {
        event.stopPropagation();
        if (!list.hidden) { event.preventDefault(); close(); }
        else { input.blur(); }
      }
    }

    return { update: update, close: close, onKey: onKey };
  }

  function projectAvatar(project, size) {
    var el = avatar(project.name || project.key || "?");
    el.textContent = String(project.key || project.name || "?").slice(0, 1).toUpperCase();
    el.classList.add("project-avatar");
    el.style.width = el.style.height = size + "px";
    el.style.lineHeight = size + "px";
    el.style.fontSize = Math.round(size / 2) + "px";
    return el;
  }

  function setActiveNav(view) {
    Object.keys(navLinks).forEach(function (id) {
      var active = id === view || id === "side-" + view || (view === "issue" && (id === "issues" || id === "side-issues")) ||
        (view === "baseline" && id === "side-baselines");
      navLinks[id].classList.toggle("active", active);
    });
  }

  function setTitle(text) {
    var project = projectInfo();
    document.title = (text ? text + " - " : "") + (project.name || project.key || "Jira") + " (archive)";
  }

  function pageHeader(title, extra) {
    return h("div", { class: "page-header" }, h("h1", null, title), extra || null);
  }

  function module(title, content, options) {
    options = options || {};
    return h("section", { class: "module" + (options.cls ? " " + options.cls : "") },
      h("h2", { class: "module-title" }, title, options.count !== undefined ? h("span", { class: "count" }, String(options.count)) : null),
      h("div", { class: "module-content" }, content));
  }

  // ================================================================ summary view
  function countBy(getter) {
    var counts = new Map();
    issues.forEach(function (issue) {
      var values = getter(issue);
      (Array.isArray(values) ? values : [values]).forEach(function (value) {
        counts.set(value, (counts.get(value) || 0) + 1);
      });
    });
    return counts;
  }

  function barList(counts, filterId, limit, decorate) {
    var entries = Array.from(counts.entries()).sort(function (a, b) { return b[1] - a[1] || collator.compare(a[0], b[0]); });
    var max = entries.length ? entries[0][1] : 1;
    var shown = limit ? entries.slice(0, limit) : entries;
    var list = h("table", { class: "bar-list" });
    shown.forEach(function (entry) {
      var bar = h("span", { class: "bar" });
      bar.style.width = Math.max(2, Math.round(100 * entry[1] / max)) + "%";
      list.appendChild(h("tr", null,
        h("td", { class: "bar-label" },
          h("a", { href: hash("issues", paramsOf(filterValue(filterId, entry[0]))), class: "with-icon" },
            decorate ? decorate(entry[0]) : entry[0])),
        h("td", { class: "bar-cell" }, bar),
        h("td", { class: "bar-count" }, String(entry[1]))));
    });
    if (!shown.length) { return emptyNote("No issues."); }
    var wrap = h("div", null, list);
    if (limit && entries.length > limit) { wrap.appendChild(h("p", { class: "muted small" }, "and " + (entries.length - limit) + " more")); }
    return wrap;
  }

  function filterValue(filterId, value) { var obj = {}; obj[filterId] = value; return obj; }

  function infoTable(rows) {
    var table = h("table", { class: "info-table" });
    rows.forEach(function (row) {
      if (row[1] === null || row[1] === undefined || row[1] === "") { return; }
      table.appendChild(h("tr", null, h("th", null, row[0]), h("td", null, row[1])));
    });
    return table;
  }

  function viewSummary() {
    var data = store.project;
    var project = projectInfo();
    var archive = data.archive || {};
    var jira = archive.jira || {};
    setTitle("Summary");

    var categories = countBy(function (i) { return i.statusCategory || "other"; });
    var open = (categories.get("new") || 0) + (categories.get("indeterminate") || 0);
    var done = categories.get("done") || 0;
    var attachments = issues.reduce(function (sum, i) { return sum + (i.attachments || 0); }, 0);
    var comments = issues.reduce(function (sum, i) { return sum + (i.comments || 0); }, 0);
    var withNotes = issues.filter(function (i) { return i.notes; }).length;

    function stat(label, value, target) {
      var content = [h("div", { class: "stat-value" }, String(value)), h("div", { class: "stat-label" }, label)];
      return target ? h("a", { class: "stat", href: target }, content) : h("div", { class: "stat" }, content);
    }

    var lead = project.lead ? userNode(project.lead) : null;
    var header = h("div", { class: "project-header" },
      projectAvatar(project, 64),
      h("div", null,
        h("h1", null, project.name || project.key),
        h("div", { class: "muted" }, [project.key, project.projectTypeKey && project.projectTypeKey + " project",
          (project.projectCategory || {}).name].filter(Boolean).join(" · "))));

    var about = infoTable([
      ["Key", project.key],
      ["Lead", lead],
      ["Category", (project.projectCategory || {}).name],
      ["Project type", project.projectTypeKey],
      ["URL", /^https?:/i.test(project.url || "") ? h("a", { href: project.url, target: "_blank", rel: "noopener noreferrer", class: "external" }, project.url) : project.url],
      ["Components", (data.components || []).length ? h("a", { href: "#/components" }, String(data.components.length)) : "0"],
      ["Versions", (data.versions || []).length ? h("a", { href: "#/versions" }, String(data.versions.length)) : "0"]
    ]);

    var types = countBy(function (i) { return i.type || "Unknown"; });
    var subtaskTypes = new Set(issues.filter(function (i) { return i.subtask; }).map(function (i) { return i.type; }));

    var warnings = archive.warnings || [];
    var archiveRows = infoTable([
      ["Archived on", fmtDateTime(archive.generated_at)],
      ["Export started", fmtDateTime(archive.export_started_at)],
      ["Source", (jira.base_url || "") + (jira.version ? " (Jira " + jira.version + ")" : "")],
      ["Created with", archive.tool],
      ["Archive format", archive.format_version],
      ["Permission scheme", (data.schemes || {}).permission],
      ["Notification scheme", (data.schemes || {}).notification],
      ["Issue security scheme", (data.schemes || {}).issue_security || "None"],
      ["Issues with archive notes", withNotes ? h("a", { href: hash("issues", paramsOf({ notes: "1" })) }, String(withNotes)) : "0"],
      ["Issues archived in Jira", archive.issues_archived_in_jira === undefined ? null : archive.issues_archived_in_jira
        ? h("a", { href: hash("issues", paramsOf({ archivedInJira: "1" })), title: "Issues that Jira searches no longer returned" },
          String(archive.issues_archived_in_jira)) : "0"]
    ]);
    var restricted = archive.restricted_content || {};
    var restrictedParts = [[restricted.issues_with_security_level, "issue", " with an issue security level"],
      [restricted.restricted_comments, "comment", " restricted to a group or role"],
      [restricted.restricted_worklogs, "work log", " restricted to a group or role"]]
      .filter(function (part) { return part[0]; })
      .map(function (part) { return plural(part[0], part[1]) + part[2]; });

    var left = [
      module("About this project", [
        project.description ? richText(/<[a-z]/i.test(project.description) ? project.description : null, project.description, {}) : null,
        about]),
      module("Issues by status", barList(countBy(function (i) { return i.status || "None"; }), "status", 0, function (name) {
        var sample = issues.find(function (i) { return i.status === name; });
        return lozenge(name, sample && sample.statusCategory);
      })),
      module("Issues by type", barList(types, "type", 0, function (name) { return [typeIcon(name, subtaskTypes.has(name)), name]; })),
      module("Issues by priority", barList(countBy(function (i) { return i.priority || "None"; }), "priority", 0, function (name) {
        return [priorityIcon(name), name];
      })),
      module("Issues by assignee", barList(countBy(function (i) { return i.assignee || "Unassigned"; }), "assignee", 15))
    ];

    var right = [
      module("Roles", rolesTable(data.roles || {})),
      module("Archive information", [archiveRows,
        restrictedParts.length ? h("div", { class: "message message-warning" },
          h("strong", null, "\u{1F512} Restricted content"),
          h("p", null, "In Jira, part of this project was visible only to some users: " + restrictedParts.join(", ") +
            ". In this archive, anyone who can open the files can read it."),
          h("a", { href: hash("issues", paramsOf({ restricted: "1" })) }, "Show these issues")) : null,
        warnings.length ? h("div", { class: "message message-warning" },
          h("strong", null, "Warnings recorded during the export"),
          h("ul", null, warnings.map(function (w) { return h("li", null, w); }))) : null,
        h("p", { class: "muted small" }, "The complete data is in project.json. Every file of the archive and its SHA-256 " +
          "fingerprint are listed in manifest.json (see README.txt).")])
    ];

    clear(main);
    appendAll(main, [
      header,
      h("div", { class: "stats" },
        stat("Issues", issues.length, "#/issues"),
        stat("Open", open, hash("issues", paramsOf({ category: "open" }))),
        stat("Done", done, hash("issues", paramsOf({ category: "done" }))),
        stat("Comments", comments),
        stat("Attachments", attachments)),
      h("div", { class: "columns" }, h("div", { class: "column-main" }, left), h("div", { class: "column-side" }, right))
    ]);
  }

  function rolesTable(roles) {
    var names = Object.keys(roles).sort(collator.compare);
    var rows = names.map(function (name) {
      var actors = (roles[name] || {}).actors || [];
      return h("tr", null, h("th", null, name),
        h("td", null, actors.length ? actors.map(function (actor) {
          var label = actor.displayName || actor.name || "";
          return h("span", { class: "actor" }, actor.type === "atlassian-group-role-actor" ? "Group: " + label : label);
        }) : h("span", { class: "muted" }, "Nobody")));
    });
    return rows.length ? h("table", { class: "info-table roles" }, rows) : emptyNote("No roles recorded.");
  }

  // ================================================================= issue lists
  function listValue(values, emptyLabel) { return values && values.length ? values : [emptyLabel]; }

  var FILTERS = [
    { id: "type", label: "Type", values: function (i) { return [i.type || "Unknown"]; } },
    { id: "status", label: "Status", values: function (i) { return [i.status || "None"]; } },
    { id: "priority", label: "Priority", values: function (i) { return [i.priority || "None"]; } },
    { id: "resolution", label: "Resolution", values: function (i) { return [i.resolution || "Unresolved"]; } },
    { id: "assignee", label: "Assignee", values: function (i) { return [i.assignee || "Unassigned"]; } },
    { id: "reporter", label: "Reporter", values: function (i) { return [i.reporter || "None"]; } },
    { id: "component", label: "Component", values: function (i) { return listValue(i.components, "No component"); } },
    { id: "fixVersion", label: "Fix version", values: function (i) { return listValue(i.fixVersions, "No fix version"); } },
    { id: "version", label: "Affects version", values: function (i) { return listValue(i.versions, "No affects version"); } },
    { id: "label", label: "Label", values: function (i) { return listValue(i.labels, "No label"); } },
    // Jira Software. "optional": shown only when the project uses it.
    { id: "sprint", label: "Sprint", optional: true, values: function (i) { return listValue(i.sprints, "No sprint"); } },
    { id: "epic", label: "Epic", optional: true, values: function (i) { return [i.epic || "No epic"]; },
      text: function (v) { return byKey[v] ? v + " " + byKey[v].summary : v; } }
  ];
  var HIDDEN_FILTERS = {
    category: { label: function (v) { return v === "open" ? "Open issues" : v === "done" ? "Done issues" : v; },
      test: function (i, v) { return v === "open" ? i.statusCategory !== "done" : i.statusCategory === v; } },
    notes: { label: function () { return "Issues with archive notes"; }, test: function (i) { return i.notes > 0; } },
    parent: { label: function (v) { return "Sub-tasks of " + v; }, test: function (i, v) { return i.parent === v; } },
    parentLink: { label: function (v) { return "Child issues of " + v; }, test: function (i, v) { return i.parentLink === v; } },
    restricted: { label: function () { return "Issues with restricted content in Jira"; }, test: function (i) { return i.restricted > 0; } },
    archivedInJira: { label: function () { return "Issues archived in Jira"; }, test: function (i) { return !!i.archivedInJira; } }
  };
  var filterOptionsCache = {};

  function filterOptions(filter) {
    if (!filterOptionsCache[filter.id]) {
      var counts = new Map();
      issues.forEach(function (issue) {
        filter.values(issue).forEach(function (value) { counts.set(value, (counts.get(value) || 0) + 1); });
      });
      filterOptionsCache[filter.id] = Array.from(counts.entries()).sort(function (a, b) { return collator.compare(a[0], b[0]); });
    }
    return filterOptionsCache[filter.id];
  }

  // Folded search terms of the "q" parameter: words and "exact phrases" (see viewer/search.js).
  function searchTerms(params) { return JASearch.parseQuery(params.get("q") || ""); }

  /** Issues matching the filters and the text search; *scores* (optional) receives the relevance of each one. */
  function filterIssues(params, scores) {
    var terms = searchTerms(params);
    var active = FILTERS.filter(function (f) { return params.get(f.id); });
    var hidden = Object.keys(HIDDEN_FILTERS).filter(function (id) { return params.get(id); });
    return issues.filter(function (issue) {
      for (var a = 0; a < active.length; a++) {
        if (active[a].values(issue).indexOf(params.get(active[a].id)) < 0) { return false; }
      }
      for (var b = 0; b < hidden.length; b++) {
        if (!HIDDEN_FILTERS[hidden[b]].test(issue, params.get(hidden[b]))) { return false; }
      }
      if (terms.length) {
        var body = store.searchFolded[issue.key] || "";
        if (!JASearch.matchesAll(issue.folded + "\u0001" + body, terms)) { return false; }
        if (scores) { scores[issue.key] = JASearch.scoreItem({ title: issue.folded, labels: issue.foldedLabels, body: body }, terms); }
      }
      return true;
    });
  }

  function cmpText(a, b) { return collator.compare(a || "￿", b || "￿"); }
  function cmpDate(a, b) { return (a || "").slice(0, 19) < (b || "").slice(0, 19) ? -1 : (a || "").slice(0, 19) > (b || "").slice(0, 19) ? 1 : 0; }
  function cmpKey(a, b) { return cmpText(a.key.replace(/-\d+$/, ""), b.key.replace(/-\d+$/, "")) || a.keyNumber - b.keyNumber; }

  var COLUMNS = [
    { id: "type", label: "T", title: "Type", sort: function (a, b) { return cmpText(a.type, b.type); },
      cell: function (i) { return typeIcon(i.type, i.subtask); } },
    { id: "key", label: "Key", sort: cmpKey, cell: function (i, ctx) { return issueLink(i.key, null, ctx.q); } },
    { id: "summary", label: "Summary", sort: function (a, b) { return cmpText(a.summary, b.summary); },
      cell: function (i, ctx) {
        var summary = i.summary || "(no summary)";
        return [i.parent ? h("span", { class: "parent-ref" }, issueLink(i.parent), " / ") : null,
          h("a", { href: issueHref(i.key, ctx.q), class: "summary-link" },
            ctx.terms.length ? highlightedText(summary, JASearch.findRanges(summary, ctx.terms), "search-mark") : summary),
          ctx.terms.length ? searchSnippet(i.key, ctx.terms) : null];
      } },
    { id: "assignee", label: "Assignee", sort: function (a, b) { return cmpText(a.assignee, b.assignee); },
      cell: function (i) { return i.assignee || h("span", { class: "muted" }, "Unassigned"); } },
    { id: "reporter", label: "Reporter", sort: function (a, b) { return cmpText(a.reporter, b.reporter); },
      cell: function (i) { return i.reporter || ""; } },
    { id: "priority", label: "P", title: "Priority", sort: function (a, b) { return cmpText(a.priority, b.priority); },
      cell: function (i) { return priorityIcon(i.priority); } },
    { id: "status", label: "Status", sort: function (a, b) {
        return (STATUS_CATEGORY_ORDER[a.statusCategory] || 1) - (STATUS_CATEGORY_ORDER[b.statusCategory] || 1) || cmpText(a.status, b.status);
      }, cell: function (i) { return lozenge(i.status, i.statusCategory); } },
    { id: "resolution", label: "Resolution", sort: function (a, b) { return cmpText(a.resolution, b.resolution); },
      cell: function (i) { return i.resolution || h("span", { class: "muted" }, "Unresolved"); } },
    { id: "created", label: "Created", sort: function (a, b) { return cmpDate(a.created, b.created); },
      cell: function (i) { return h("time", { title: i.created }, fmtDate(i.created)); } },
    { id: "updated", label: "Updated", sort: function (a, b) { return cmpDate(a.updated, b.updated); },
      cell: function (i) { return h("time", { title: i.updated }, fmtDate(i.updated)); } }
  ];

  // Sorted by the column of the "sort" parameter; without it, by relevance when *scores* are given, else by key.
  function sortIssues(list, params, scores) {
    if (scores && !params.get("sort")) {
      return list.slice().sort(function (a, b) { return (scores[b.key] || 0) - (scores[a.key] || 0) || -cmpKey(a, b); });
    }
    var column = COLUMNS.find(function (c) { return c.id === params.get("sort"); }) || COLUMNS[1];
    var direction = params.get("dir") === "asc" ? 1 : params.get("dir") === "desc" ? -1 : (column.id === "key" ? -1 : 1);
    return list.slice().sort(function (a, b) { return direction * column.sort(a, b) || -cmpKey(a, b); });
  }

  // The issue list and the board share the same filters: "mode" is "issues" or "board".
  function viewIssueList(params, mode) {
    setTitle(mode === "board" ? "Board" : "Issues");
    var results = h("div", { class: "results" });

    function currentHash() { return hash(mode, params); }

    function update(resetPage) {
      if (resetPage) { params.delete("page"); }
      history.replaceState(history.state, "", currentHash()); // keeps the key of the saved scroll position
      lastListHash = currentHash();
      renderResults();
    }

    var searchBox = h("input", { type: "search", name: "q", class: "filter-search", placeholder: "Search text (summary, description, comments...)",
      value: params.get("q") || "", "aria-label": "Search text" });
    var typing = null;
    var listToken = renderToken;
    searchBox.addEventListener("input", function () {
      clearTimeout(typing);
      typing = setTimeout(function () {
        if (listToken !== renderToken) { return; }  // the reader left this page meanwhile
        params.set("q", searchBox.value);
        if (!searchBox.value) { params.delete("q"); }
        update(true);
      }, 250);
    });

    var selects = FILTERS.filter(function (filter) {
      return !filter.optional || params.get(filter.id) || filterOptions(filter).length > 1;
    }).map(function (filter) {
      var current = params.get(filter.id) || "";
      var text = filter.text || function (v) { return v; };
      var select = h("select", { name: filter.id, class: "filter-select" + (current ? " active" : ""), "aria-label": filter.label, title: filter.label },
        h("option", { value: "" }, filter.label + ": All"));
      var found = false;
      filterOptions(filter).forEach(function (entry) {
        var option = h("option", { value: entry[0] }, filter.label + ": " + text(entry[0]) + " (" + entry[1] + ")");
        if (entry[0] === current) { option.selected = true; found = true; }
        select.appendChild(option);
      });
      if (current && !found) { select.appendChild(h("option", { value: current, selected: true }, filter.label + ": " + current + " (0)")); }
      select.addEventListener("change", function () {
        if (select.value) { params.set(filter.id, select.value); } else { params.delete(filter.id); }
        select.classList.toggle("active", !!select.value);
        update(true);
      });
      return select;
    });

    var hiddenChips = Object.keys(HIDDEN_FILTERS).filter(function (id) { return params.get(id); }).map(function (id) {
      return h("span", { class: "chip" }, HIDDEN_FILTERS[id].label(params.get(id)),
        h("button", { type: "button", class: "chip-remove", title: "Remove this filter", "aria-label": "Remove this filter",
          onclick: function () { params.delete(id); location.hash = currentHash(); } }, "×"));
    });

    var reset = h("a", { href: "#/" + mode, class: "button button-subtle" }, "Clear filters");
    var activeCount = FILTERS.filter(function (f) { return params.get(f.id); }).length + hiddenChips.length;
    // Small screens: the filters are folded behind this button, so that the results show on the first screen.
    var filterBox = h("div", { class: "filters" });
    var toggle = h("button", { type: "button", class: "button filters-toggle", "aria-expanded": "false", "aria-controls": "filter-fields",
      onclick: function () {
        var open = filterBox.classList.toggle("filters-open");
        toggle.setAttribute("aria-expanded", open ? "true" : "false");
      } }, "Filters" + (activeCount ? " (" + activeCount + " active)" : ""));
    var exportButton = h("button", { type: "button", class: "button", title: "Download the issues of this list as a CSV file (opens in Excel)",
      onclick: function () { exportIssuesCsv(currentFound); } }, "Export CSV");
    var status = h("p", { class: "visually-hidden", role: "status" });
    var currentFound = [];

    var switcher = h("div", { class: "view-switch" },
      h("a", { href: hash("issues", params), class: "button" + (mode === "issues" ? " selected" : "") }, "List"),
      h("a", { href: hash("board", params), class: "button" + (mode === "board" ? " selected" : "") }, "Board"));

    clear(main);
    appendAll(main, [
      pageHeader(mode === "board" ? "Board" : "Issues", switcher),
      appendAll(filterBox, [searchBox, toggle, h("div", { class: "filters-fields", id: "filter-fields" }, selects, hiddenChips, reset),
        exportButton]),
      status,
      results
    ]);
    lastListHash = currentHash();

    function renderResults() {
      var terms = searchTerms(params);
      var loadingText = terms.length && !searchReady();
      var scores = terms.length ? Object.create(null) : null;
      var found = sortIssues(filterIssues(params, scores), params, scores);
      var ctx = { terms: terms, q: terms.length ? params.get("q") : "", relevance: !!scores && !params.get("sort") };
      currentFound = found;
      lastResults = found.map(function (i) { return i.key; });
      lastResultsHighlight = ctx.q;
      status.textContent = loadingText ? "Searching…" : plural(found.length, "issue") + " found.";
      clear(results);
      if (loadingText) {
        var progress = h("div", { class: "message message-info" }, "Searching in descriptions and comments…");
        results.appendChild(progress);
        loadSearchText(function (done, total) { progress.textContent = "Searching in descriptions and comments… (" + done + " / " + total + ")"; })
          .then(function () { if (results.isConnected) { renderResults(); } })
          .catch(function (error) { progress.className = "message message-error"; progress.textContent = "Full-text search is not available: " + error.message; });
      }
      if (mode === "board") { results.appendChild(renderBoard(found, params, ctx, update)); }
      else { results.appendChild(renderTable(found, params, update, ctx)); }
    }
    renderResults();
  }

  function renderTable(found, params, update, ctx) {
    var pages = Math.max(1, Math.ceil(found.length / PAGE_SIZE));
    var page = Math.min(Math.max(parseInt(params.get("page"), 10) || 1, 1), pages);
    var shown = found.slice((page - 1) * PAGE_SIZE, page * PAGE_SIZE);
    var sortId = params.get("sort") || (ctx.relevance ? "" : "key");
    var dir = params.get("dir") || (sortId === "key" ? "desc" : "asc");

    var head = h("tr", null, COLUMNS.map(function (column) {
      var active = column.id === sortId;
      var th = h("th", { class: "sortable col-" + column.id + (active ? " sorted" : ""), title: "Sort by " + (column.title || column.label),
        "aria-sort": active ? (dir === "asc" ? "ascending" : "descending") : null, scope: "col" },
        h("button", { type: "button", onclick: function () {
          params.set("dir", active && dir === "asc" ? "desc" : "asc");
          params.set("sort", column.id);
          update(true);
        } }, column.label, active ? h("span", { class: "sort-arrow" }, dir === "asc" ? " ↑" : " ↓") : null));
      return th;
    }));

    var body = h("tbody", null, shown.map(function (issue) {
      return h("tr", null, COLUMNS.map(function (column) { return h("td", { class: "col-" + column.id }, column.cell(issue, ctx)); }));
    }));

    function goTo(n) {
      return function () { params.set("page", String(n)); update(false); window.scrollTo(0, 0); };
    }

    var pager = h("div", { class: "pager" },
      h("span", { class: "muted" }, found.length ? ((page - 1) * PAGE_SIZE + 1) + "–" + ((page - 1) * PAGE_SIZE + shown.length) +
        " of " + plural(found.length, "issue") : "No issues match these filters."),
      pages > 1 ? h("span", { class: "pager-buttons" },
        h("button", { type: "button", class: "button", disabled: page <= 1, onclick: goTo(page - 1) }, "‹ Previous"),
        h("span", { class: "muted" }, " Page " + page + " of " + pages + " "),
        h("button", { type: "button", class: "button", disabled: page >= pages, onclick: goTo(page + 1) }, "Next ›")) : null);

    return h("div", null,
      ctx.relevance && found.length > 1 ? h("p", { class: "muted small" }, "Best matches first. Click a column title to sort by it.") : null,
      found.length ? h("div", { class: "table-scroll" }, h("table", { class: "issue-table" }, h("thead", null, head), body)) : null,
      pager);
  }

  /** Excerpt of the issue text around the search terms, or null when they only match the key or summary. */
  function searchSnippet(key, terms) {
    var text = store.searchText[key];
    if (!text || (store.index.searchFormat || 1) < 2) { return null; } // format 1: the text is folded, not shown
    var snip = JASearch.makeSnippet(text, terms, 200);
    if (!snip.ranges.length) { return null; }
    return h("div", { class: "search-snippet" }, snip.before ? "… " : "",
      highlightedText(snip.text, snip.ranges, "search-mark"), snip.after ? " …" : "");
  }

  // ------------------------------------------------------------- CSV export
  function csvDate(value) {
    var m = DATE_RE.exec(value || "");
    return m ? m[1] + "-" + m[2] + "-" + m[3] + (m[4] ? " " + m[4] + ":" + m[5] : "") : (value || "");
  }

  var CSV_COLUMNS = [
    ["Key", function (i) { return i.key; }], ["Summary", function (i) { return i.summary; }],
    ["Type", function (i) { return i.type; }], ["Status", function (i) { return i.status; }],
    ["Priority", function (i) { return i.priority; }], ["Resolution", function (i) { return i.resolution || "Unresolved"; }],
    ["Assignee", function (i) { return i.assignee; }], ["Reporter", function (i) { return i.reporter; }],
    ["Created", function (i) { return csvDate(i.created); }], ["Updated", function (i) { return csvDate(i.updated); }],
    ["Resolved", function (i) { return csvDate(i.resolved); }], ["Due date", function (i) { return csvDate(i.due); }],
    ["Components", function (i) { return i.components; }], ["Fix versions", function (i) { return i.fixVersions; }],
    ["Affects versions", function (i) { return i.versions; }], ["Labels", function (i) { return i.labels; }],
    ["Sprints", function (i) { return i.sprints; }], ["Epic", function (i) { return i.epic; }],
    ["Parent", function (i) { return i.parent || i.parentLink; }],
    ["Comments", function (i) { return i.comments; }], ["Attachments", function (i) { return i.attachments; }]
  ];

  function csvCell(value) {
    var text = Array.isArray(value) ? value.join(", ") : String(value === null || value === undefined ? "" : value);
    // OWASP "CSV Injection": a cell starting with = + - @ (or a tab / line break) could run as a formula in Excel.
    if (/^[=+\-@\t\r\n]/.test(text)) { text = "\t" + text; }
    return "\"" + text.replace(/"/g, "\"\"") + "\"";
  }

  /** Download *list* as a CSV file for Excel: UTF-8 with BOM, ";" separator (as Excel expects in Europe). */
  function exportIssuesCsv(list) {
    var lines = [CSV_COLUMNS.map(function (c) { return csvCell(c[0]); }).join(";")].concat(list.map(function (issue) {
      return CSV_COLUMNS.map(function (c) { return csvCell(c[1](issue)); }).join(";");
    }));
    var blob = new Blob(["\ufeff" + lines.join("\r\n") + "\r\n"], { type: "text/csv;charset=utf-8" });
    var url = URL.createObjectURL(blob);
    var link = h("a", { href: url, download: (projectInfo().key || "issues") + "_issues.csv", hidden: true });
    document.body.appendChild(link);
    link.click();
    link.remove();
    setTimeout(function () { URL.revokeObjectURL(url); }, 10000);
  }

  // ======================================================================== board
  function boardColumns() {
    var columns = [];
    var seen = new Set();
    function add(name, category) {
      if (!name || seen.has(name)) { return; }
      seen.add(name);
      columns.push({ name: name, category: category || "" });
    }
    (store.project.statuses_by_issue_type || []).forEach(function (type) {
      (type.statuses || []).forEach(function (status) { add(status.name, (status.statusCategory || {}).key); });
    });
    issues.forEach(function (issue) { add(issue.status, issue.statusCategory); });
    var used = new Set(issues.map(function (i) { return i.status; }));
    return columns.filter(function (c) { return used.has(c.name); }).map(function (c, position) {
      c.position = position;
      return c;
    }).sort(function (a, b) {
      var ca = STATUS_CATEGORY_ORDER[a.category], cb = STATUS_CATEGORY_ORDER[b.category];
      return (ca === undefined ? 1 : ca) - (cb === undefined ? 1 : cb) || a.position - b.position;
    });
  }

  // Boards of Jira Software archived with the project (agile.py): their columns, in order, with their statuses.
  function projectBoards() {
    return (Array.isArray(store.project.boards) ? store.project.boards : []).filter(function (b) {
      return b && Array.isArray(b.columns) && b.columns.length;
    });
  }

  function statusCategoryById() {
    var categories = Object.create(null);
    (store.project.statuses_by_issue_type || []).forEach(function (type) {
      (type.statuses || []).forEach(function (st) { categories[String(st.id)] = (st.statusCategory || {}).key || ""; });
    });
    issues.forEach(function (issue) { if (issue.statusId) { categories[issue.statusId] = issue.statusCategory; } });
    return categories;
  }

  /** Columns of the board view: one per status, or the columns of a Jira Software board ("board" parameter). */
  function boardLayout(found, params) {
    var board = projectBoards().find(function (b) { return String(b.id) === params.get("board"); });
    var groups = new Map();
    if (!board) {
      found.forEach(function (issue) {
        if (!groups.has(issue.status)) { groups.set(issue.status, []); }
        groups.get(issue.status).push(issue);
      });
      return { columns: boardColumns().map(function (c) { return { name: c.name, category: c.category, cards: groups.get(c.name) || [],
        statusFilter: c.name }; }), hidden: 0 };
    }
    var categories = statusCategoryById();
    var columnOf = Object.create(null);
    var columns = board.columns.map(function (column, n) {
      (column.status_ids || []).forEach(function (id) { columnOf[String(id)] = n; });
      var ids = column.status_ids || [];
      return { name: column.name || "Column " + (n + 1), category: ids.length ? categories[String(ids[0])] : "", cards: [],
        statusFilter: null };
    });
    var hidden = 0;
    found.forEach(function (issue) {
      var n = columnOf[issue.statusId];
      if (n === undefined) { hidden += 1; } else { columns[n].cards.push(issue); }
    });
    return { columns: columns, hidden: hidden, board: board };
  }

  function renderBoard(found, params, ctx, update) {
    var layout = boardLayout(found, params);
    var boards = projectBoards();
    var chooser = boards.length ? h("select", { class: "filter-select", "aria-label": "Columns of the board", onchange: function (event) {
      if (event.target.value) { params.set("board", event.target.value); } else { params.delete("board"); }
      update(false);
    } }, h("option", { value: "" }, "Columns: one per status"), boards.map(function (b) {
      return h("option", { value: String(b.id), selected: layout.board === b }, "Columns of the board “" + b.name + "”");
    })) : null;
    var board = h("div", { class: "board" });
    layout.columns.forEach(function (column) {
      var cards = column.cards;
      var list = h("div", { class: "board-cards" }, cards.slice(0, BOARD_COLUMN_LIMIT).map(function (issue) { return boardCard(issue, ctx.q); }));
      if (cards.length > BOARD_COLUMN_LIMIT && column.statusFilter) {
        var more = new URLSearchParams(params);
        more.set("status", column.statusFilter);
        list.appendChild(h("a", { class: "board-more", href: hash("issues", more) },
          "Show all " + cards.length + " issues in the list"));
      }
      board.appendChild(h("section", { class: "board-column" },
        h("h2", { class: "board-column-title" }, lozenge(column.name, column.category), h("span", { class: "count" }, String(cards.length))),
        list));
    });
    return h("div", null,
      h("div", { class: "board-header" }, chooser,
        h("p", { class: "muted small" }, plural(found.length, "issue") + ". " + (layout.board
          ? "Columns of the Jira Software board, with the issues as they were when archived." +
            (layout.hidden ? " " + plural(layout.hidden, "issue") + " not shown: their status has no column on this board (as in Jira)." : "")
          : "The board shows the issues by status, as they were when archived."))),
      h("div", { class: "board-scroll" }, board));
  }

  function boardCard(issue, highlight) {
    return h("a", { class: "card", href: issueHref(issue.key, highlight) },
      h("div", { class: "card-summary" }, issue.summary || "(no summary)"),
      h("div", { class: "card-footer" },
        typeIcon(issue.type, issue.subtask), priorityIcon(issue.priority),
        h("span", { class: "card-key" + (issue.statusCategory === "done" ? " done" : "") }, issue.key),
        h("span", { class: "topbar-spacer" }),
        issue.assignee ? avatar(issue.assignee, true) : null));
  }

  // ================================================================== issue view
  var DETAIL_FIELDS = [["issuetype", "Type"], ["status", "Status"], ["priority", "Priority"], ["resolution", "Resolution"],
    ["versions", "Affects Version/s"], ["fixVersions", "Fix Version/s"], ["components", "Component/s"], ["labels", "Labels"],
    ["security", "Security Level"]];
  var PEOPLE_FIELDS = [["assignee", "Assignee"], ["reporter", "Reporter"], ["creator", "Creator"]];
  var DATE_FIELDS = [["created", "Created"], ["updated", "Updated"], ["resolutiondate", "Resolved"], ["duedate", "Due Date"]];
  var HANDLED_FIELDS = new Set(DETAIL_FIELDS.concat(PEOPLE_FIELDS, DATE_FIELDS).map(function (f) { return f[0]; }).concat([
    "summary", "description", "environment", "project", "issuelinks", "subtasks", "parent", "timetracking",
    "timeoriginalestimate", "timeestimate", "timespent", "aggregatetimeoriginalestimate", "aggregatetimeestimate",
    "aggregatetimespent", "progress", "aggregateprogress", "workratio", "lastViewed", "thumbnail", "votes", "watches"]));
  // Jira Software "Rank" (internal ordering string) and "Epic Colour" (internal colour code).
  var HIDDEN_CUSTOM_TYPES = ["gh-lexo-rank", "gh-epic-color"];

  function fieldValue(issue, fieldId) { return ((issue.fields || {})[fieldId] || {}).value; }

  function listLinks(values, filterId) {
    if (!values || !values.length) { return h("span", { class: "muted" }, "None"); }
    return h("span", null, values.map(function (value, n) {
      var name = typeof value === "string" ? value : fmt(value);
      return [n ? ", " : null, h("a", { href: hash("issues", paramsOf(filterValue(filterId, name))) }, name)];
    }));
  }

  function detailValue(issue, fieldId) {
    var value = fieldValue(issue, fieldId);
    switch (fieldId) {
      case "issuetype": return h("span", { class: "with-icon" }, typeIcon((value || {}).name, (value || {}).subtask), fmt(value));
      case "status": return statusNode(value);
      case "priority": return value ? h("span", { class: "with-icon" }, priorityIcon(fmt(value)), fmt(value)) : h("span", { class: "muted" }, "None");
      case "resolution": return value ? fmt(value) : h("span", { class: "muted" }, "Unresolved");
      case "versions": return listLinks(value, "version");
      case "fixVersions": return listLinks(value, "fixVersion");
      case "components": return listLinks(value, "component");
      case "labels":
        if (!value || !value.length) { return h("span", { class: "muted" }, "None"); }
        return h("span", { class: "labels" }, value.map(function (label) {
          return h("a", { class: "label", href: hash("issues", paramsOf({ label: label })) }, label);
        }));
      default: return genericValue(value);
    }
  }

  function isHiddenField(fieldId) {
    var schema = ((store.project.fields || {})[fieldId] || {}).schema || {};
    return HIDDEN_CUSTOM_TYPES.some(function (t) { return String(schema.custom || "").indexOf(t) >= 0; });
  }

  // "Development" field: its custom field type ends with ":devsummarycf" (or ":devsummary").
  function isDevSummaryField(fieldId) {
    var schema = ((store.project.fields || {})[fieldId] || {}).schema || {};
    return String(schema.custom || "").indexOf("devsummary") >= 0;
  }

  function viewIssue(key, params, restoreY) {
    key = String(key || "").toUpperCase();
    setTitle(key);
    if (!byKey[key]) {
      clear(main);
      appendAll(main, [pageHeader("Issue not found"), h("p", null, "The issue " + key + " is not part of this archive."),
        h("p", null, h("a", { href: "#/issues" }, "Back to the issue list"))]);
      pageReady(restoreY);
      return;
    }
    clear(main);
    main.appendChild(h("p", { class: "muted" }, "Loading " + key + "…"));
    var token = renderToken;
    loadIssue(key).then(function (issue) {
      if (token !== renderToken) { return; }  // the reader went elsewhere meanwhile
      var hitNav = renderIssue(issue, params);
      pageReady(restoreY, function () {
        if (!hitNav || !hitNav.hits.length) { return false; }
        hitNav.goTo(0, true);  // opened from the search results: show the first match
        return true;
      });
    }).catch(function (error) {
      if (token !== renderToken) { return; }
      clear(main);
      appendAll(main, [pageHeader(key), h("div", { class: "message message-error" },
        "The data of this issue could not be loaded (" + error.message + "). The archive may be incomplete. " +
        "The same data is also in project.json.")]);
      pageReady(restoreY);
    });
  }

  function renderIssue(issue, params) {
    var key = issue.key;
    var entry = byKey[key];
    var project = projectInfo();
    var context = { attachments: {}, issueKey: key };
    var highlight = (params && params.get("hl")) || "";
    if (highlight) { activityTab = "all"; }  // every comment, work log and change is shown, so it can be highlighted
    (issue.attachments || []).forEach(function (att) {
      if ((att.archive || {}).path) { context.attachments[String(att.id)] = att.archive.path; }
    });
    var summary = fieldValue(issue, "summary") || "(no summary)";
    var parent = fieldValue(issue, "parent");
    setTitle("[" + key + "] " + summary);

    // Header
    var crumbs = h("nav", { class: "breadcrumbs", "aria-label": "Breadcrumbs" },
      h("a", { href: "#/" }, project.name || project.key), " / ",
      parent && parent.key ? [issueLink(parent.key), " / "] : null,
      h("a", { href: hash("issue/" + key) }, key));

    var position = lastResults.indexOf(key);
    var navigation = position >= 0 ? h("span", { class: "issue-nav" },
      h("a", { class: "button" + (position > 0 ? "" : " disabled"), href: position > 0 ? issueHref(lastResults[position - 1], lastResultsHighlight) : null,
        title: "Previous issue of the list" }, "‹"),
      h("span", { class: "muted small" }, (position + 1) + " of " + lastResults.length),
      h("a", { class: "button" + (position < lastResults.length - 1 ? "" : " disabled"),
        href: position < lastResults.length - 1 ? issueHref(lastResults[position + 1], lastResultsHighlight) : null,
        title: "Next issue of the list" }, "›")) : null;

    var toolbar = h("div", { class: "toolbar" },
      h("a", { class: "button", href: lastListHash, onclick: function () { backToList = true; } }, "← Back to the list"),
      h("button", { type: "button", class: "button", title: "Print this issue, or save it as a PDF file (choose \"Save as PDF\" as printer)",
        onclick: function () { window.print(); } }, "Print / Save as PDF"),
      h("span", { class: "topbar-spacer" }),
      navigation);

    // Main column
    var mainColumn = [];
    var detailRows = DETAIL_FIELDS.map(function (f) { return [f[1], detailValue(issue, f[0])]; });
    if (parent && parent.key) { detailRows.push(["Parent", issueLink(parent.key, parent.key + " " + ((parent.fields || {}).summary || ""))]); }
    var richFields = [];
    var others = [];
    Object.keys(issue.fields || {}).forEach(function (fieldId) {
      var field = issue.fields[fieldId] || {};
      if (HANDLED_FIELDS.has(fieldId) || isEmpty(field.value) || isHiddenField(fieldId) || isBlankObject(field.value)) { return; }
      if (isDevSummaryField(fieldId) || isDevSummary(field.value)) {
        var development = fmtDevSummary(field.value);
        if (development) { others.push([field.name || fieldId, h("span", null, development)]); }
        return;   // an empty "Development" summary is not shown
      }
      if (field.rendered_html && field.rendered_html.indexOf("<") >= 0) { richFields.push([field.name || fieldId, field]); }
      else { others.push([field.name || fieldId, fieldNode(fieldId, field, issue, context)]); }
    });
    others.sort(function (a, b) { return collator.compare(a[0], b[0]); });
    // Short values first (two columns), then the values that need the whole width (tables, paragraphs...).
    var wide = others.filter(function (row) { return isWideNode(row[1]); });
    others = others.filter(function (row) { return wide.indexOf(row) < 0; });
    mainColumn.push(module("Details", h("dl", { class: "details" }, detailRows.concat(requirementRows(key), others, wide).map(function (row) {
      return h("div", { class: "detail" + (wide.indexOf(row) >= 0 ? " detail-wide" : "") }, h("dt", null, row[0] + ":"), h("dd", null, row[1]));
    }))));

    var description = (issue.fields || {}).description || {};
    mainColumn.push(module("Description", richText(description.rendered_html, description.value, context)));
    var environment = (issue.fields || {}).environment || {};
    if (!isEmpty(environment.value)) { mainColumn.push(module("Environment", richText(environment.rendered_html, environment.value, context))); }
    richFields.sort(function (a, b) { return collator.compare(a[0], b[0]); }).forEach(function (rich) {
      mainColumn.push(module(rich[0], richText(rich[1].rendered_html, rich[1].value, context)));
    });

    if (issue.zephyr) { mainColumn = mainColumn.concat(renderZephyr(issue.zephyr, context)); }

    var attachments = issue.attachments || [];
    if (attachments.length) { mainColumn.push(module("Attachments", renderAttachments(attachments, key), { count: attachments.length })); }
    var links = renderIssueLinks(fieldValue(issue, "issuelinks") || []);
    if (links) { mainColumn.push(module("Issue Links", links)); }
    var subtasks = fieldValue(issue, "subtasks") || [];
    if (subtasks.length) { mainColumn.push(module("Sub-Tasks", renderSubtasks(subtasks, key), { count: subtasks.length })); }
    var inEpic = issues.filter(function (i) { return i.epic === key; });
    if (inEpic.length) { mainColumn.push(module("Issues in Epic", relatedTable(inEpic, "epic", key), { count: inEpic.length })); }
    var childIssues = issues.filter(function (i) { return i.parentLink === key; });
    if (childIssues.length) { mainColumn.push(module("Child Issues", relatedTable(childIssues, "parentLink", key), { count: childIssues.length })); }
    var requirements = childRequirements(key);
    if (requirements) { mainColumn.push(module("Child Requirements", requirements, { count: requirements.rows.length })); }
    var remote = issue.remote_links || [];
    if (remote.length) { mainColumn.push(module("Web Links", renderRemoteLinks(remote), { count: remote.length })); }
    var notes = issue.archive_notes || [];
    if (notes.length) {
      mainColumn.push(module("Archive Notes", h("div", { class: "message message-warning" },
        h("p", null, "Problems noticed while this issue was archived:"),
        h("ul", null, notes.map(function (note) { return h("li", null, note); })))));
    }
    var activity = renderActivity(issue, context);
    mainColumn.push(module("Activity", activity));

    // Side column
    var sideColumn = [
      module("People", infoTable(PEOPLE_FIELDS.map(function (f) {
        return [f[1], userNode(fieldValue(issue, f[0]), f[0] === "assignee" ? "Unassigned" : "None")];
      }).concat([["Votes", fmt(fieldValue(issue, "votes")) || "0"], ["Watchers", fmt(fieldValue(issue, "watches")) || "0"]]))),
      module("Dates", infoTable(DATE_FIELDS.map(function (f) {
        return [f[1], dateNode(fieldValue(issue, f[0]), f[0] !== "duedate")];
      })))
    ];
    var tracking = renderTimeTracking(issue);
    if (tracking) { sideColumn.push(module("Time Tracking", tracking)); }
    sideColumn.push(module("Archive", infoTable([
      ["Data", "project.json"],
      ["Issue ID", issue.id]
    ])));

    var archive = store.project.archive || {};
    var source = h("p", { class: "print-only print-source" }, "Archived Jira issue " + key + " - project " + (project.name || "") +
      " (" + (project.key || "") + ") - archived from " + ((archive.jira || {}).base_url || "Jira") + " on " +
      fmtDateTime(archive.generated_at) + ". Read-only copy, the complete data is in project.json.");

    // Printing (button above, or Ctrl+P): show everything, including the closed parts.
    printHooks = {
      before: function () {
        var state = { tab: activityTab, closed: [] };
        Array.prototype.forEach.call(main.querySelectorAll("details:not([open])"), function (d) { d.open = true; state.closed.push(d); });
        Array.prototype.forEach.call(main.querySelectorAll("img[loading]"), function (img) { img.removeAttribute("loading"); });
        activity.showTab("all");
        return state;
      },
      after: function (state) {
        state.closed.forEach(function (d) { d.open = false; });
        activity.showTab(state.tab);
      }
    };

    var level = fmt(fieldValue(issue, "security"));
    var columns = h("div", { class: "columns issue-columns" }, h("div", { class: "column-main" }, mainColumn),
      h("div", { class: "column-side" }, sideColumn));
    clear(main);
    appendAll(main, [
      source,
      h("div", { class: "issue-header" }, crumbs,
        h("h1", { class: "issue-summary" }, typeIcon(entry.type, entry.subtask), h("span", null, summary))),
      toolbar,
      level ? h("div", { class: "message message-warning" }, "\u{1F512} In Jira, only the members of the issue security level “" +
        level + "” could see this issue.") : null,
      columns
    ]);
    if (!highlight) { return null; }
    var hitNav = buildSearchHitNav(columns.querySelector(".column-main"), highlight, key, params);
    main.insertBefore(hitNav.el, columns);
    activity.onShow = hitNav.refresh;  // the Activity tabs redraw their content: highlight it again
    return hitNav;
  }

  // ------------------------------------------------- search hits inside an issue
  // Elements that separate words (a phrase never spans two of them), and elements never highlighted.
  var HIT_BLOCKS = "p, div, li, dt, dd, td, th, caption, pre, blockquote, h1, h2, h3, h4, h5, h6, section, details, " +
    "summary, tr, table, ul, ol, dl";
  var HIT_SKIP = "svg, mark, button, .tabs, .count, .file-ext";

  /**
   * Wrap the search terms found in the text of *container* in <mark class="search-hit">. The text is read
   * block by block, so words split by inline tags ("Ji<b>ra</b>") match, as in the search data. Returns one
   * entry per match: the list of its <mark> elements (a match over "<b>foo</b> bar" needs two).
   * Same algorithm as the Confluence viewer.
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
    var ranges = JASearch.findRanges(text, terms);
    var hits = [];
    var perSegment = new Map();
    var first = 0;
    ranges.forEach(function (range, hitIndex) {
      hits.push([]);
      while (first < segments.length && segments[first].end <= range[0]) { first += 1; }
      for (var k = first; k < segments.length && segments[k].start < range[1]; k++) {
        var seg = segments[k];
        var a = Math.max(range[0], seg.start) - seg.start;
        var b = Math.min(range[1], seg.end) - seg.start;
        if (b > a && seg.node.nodeValue.slice(a, b).trim()) {
          if (!perSegment.has(k)) { perSegment.set(k, []); }
          perSegment.get(k).push([a, b, hitIndex]);
        }
      }
    });
    perSegment.forEach(function (list, k) {
      var textNode = segments[k].node;
      var value = textNode.nodeValue;
      var frag = document.createDocumentFragment();
      var last = 0;
      list.forEach(function (r) {
        if (r[0] > last) { frag.appendChild(document.createTextNode(value.slice(last, r[0]))); }
        var mark = h("mark", { class: "search-hit" }, value.slice(r[0], r[1]));
        hits[r[2]].push(mark);
        frag.appendChild(mark);
        last = r[1];
      });
      if (last < value.length) { frag.appendChild(document.createTextNode(value.slice(last))); }
      textNode.parentNode.replaceChild(frag, textNode);
    });
    return hits.filter(function (marks) { return marks.length > 0; });
  }

  /** Bar "N matches for …" with previous / next buttons, above an issue opened from the search results. */
  function buildSearchHitNav(container, query, key, params) {
    var terms = JASearch.parseQuery(query);
    var hits = terms.length ? highlightSearchHits(container, terms) : [];
    var current = -1;
    var counter = h("span", { class: "search-hit-counter", "aria-live": "polite" });
    var total = h("span", null);

    function unwrap(marks) {
      marks.forEach(function (mark) {
        var parent = mark.parentNode;
        if (!parent) { return; }
        parent.replaceChild(document.createTextNode(mark.textContent), mark);
        parent.normalize();
      });
    }

    // Part of the page was drawn again (Activity tab): remove the old marks, highlight everything again.
    function refresh() {
      if (!bar.isConnected) { return; }
      hits.forEach(unwrap);
      hits = terms.length ? highlightSearchHits(container, terms) : [];
      current = -1;
      counter.textContent = "";
      total.textContent = hits.length === 1 ? "1 match" : hits.length + " matches";
    }
    var clearParams = new URLSearchParams(params);
    clearParams.delete("hl");

    function goTo(index, instant) {
      if (!hits.length) { return; }
      if (current >= 0) { hits[current].forEach(function (m) { m.classList.remove("current"); }); }
      current = (index + hits.length) % hits.length;
      var marks = hits[current];
      marks.forEach(function (m) { m.classList.add("current"); });
      for (var el = marks[0].parentElement; el && el !== container; el = el.parentElement) {
        if (el.tagName === "DETAILS" && !el.open) { el.open = true; }  // e.g. a closed Zephyr execution
      }
      var reduce = window.matchMedia && window.matchMedia("(prefers-reduced-motion: reduce)").matches;
      marks[0].scrollIntoView({ block: "center", behavior: instant || reduce ? "auto" : "smooth" });
      counter.textContent = (current + 1) + " / " + hits.length;
    }
    function next() { goTo(current < 0 ? 0 : current + 1); }
    function previous() { goTo(current < 0 ? hits.length - 1 : current - 1); }

    var quoted = "“" + query + "”";
    total.textContent = hits.length === 1 ? "1 match" : hits.length + " matches";
    var bar = h("div", { class: "search-hit-bar", role: "region", "aria-label": "Search matches in this issue" },
      hits.length
        ? [h("span", null, total, " for ", h("strong", null, quoted)),
          counter,
          h("button", { type: "button", class: "button", "aria-label": "Previous match", onclick: previous }, "↑"),
          h("button", { type: "button", class: "button", "aria-label": "Next match", onclick: next }, "↓")]
        : h("span", null, h("strong", null, quoted), " is not in the text shown on this page: it was found in the key, " +
          "the summary or data not displayed here (file names, web addresses...)."),
      h("a", { href: hash("issue/" + key, clearParams), class: "search-hit-clear", onclick: function (event) {
        event.preventDefault();  // remove the highlights in place: the reader stays where they are
        hits.forEach(unwrap);
        hits = [];
        bar.remove();
        try { history.replaceState(history.state, "", hash("issue/" + key, clearParams)); } catch (e) { /* ignore */ }
      } }, "Clear highlighting"));
    return { el: bar, get hits() { return hits; }, goTo: goTo, refresh: refresh };
  }

  // ============================================================ Zephyr tests
  // Test steps and executions of a Zephyr Squad "Test" issue (see zephyr.py).
  var COLOR_RE = /^#[0-9a-f]{3}([0-9a-f]{3})?$/i;

  function zephyrStatus(status) {
    status = status || {};
    var name = status.name || "UNEXECUTED";
    var node = h("span", { class: "lozenge zephyr-status", title: "Zephyr status" }, name);
    if (COLOR_RE.test(status.color || "")) { node.style.backgroundColor = status.color; node.style.color = readableTextColor(status.color); }
    return node;
  }

  function zephyrDefects(defects) {
    var keys = (Array.isArray(defects) ? defects : []).map(function (d) {
      return d && typeof d === "object" ? d.key || d.defectKey : d;
    }).filter(Boolean).map(String);
    return keys.length ? h("span", { class: "value-list" }, keys.map(function (k) { return issueLink(k); })) : null;
  }

  function zephyrFiles(files, context) {
    if (!files || !files.length) { return null; }
    return h("ul", { class: "zephyr-files" }, files.map(function (file) {
      var path = (file.archive || {}).path;
      var name = file.filename || file.fileName || "file";
      return h("li", null, path ? h("a", { href: fileHref(path, context.issueKey), target: opensDirectly(path) ? "_blank" : null }, name)
        : h("span", { class: "muted", title: (file.archive || {}).status || "" }, name + " (not archived)"));
    }));
  }

  function zephyrCycle(execution) {
    return [execution.cycleName, execution.folderName].filter(Boolean).join(" / ");
  }

  function zephyrText(html, plain, context) {
    if (isEmpty(plain) && isEmpty(html)) { return null; }
    return richText(html, plain, context);
  }

  function renderZephyr(zephyr, context) {
    var steps = zephyr.steps || [];
    var executions = zephyr.executions || [];
    var stepById = {};
    steps.forEach(function (step, n) { stepById[String(step.id)] = { number: step.orderId || n + 1, step: step }; });

    var stepTable = steps.length ? h("table", { class: "data-table zephyr-steps" },
      h("thead", null, h("tr", null, ["#", "Test Step", "Test Data", "Expected Result", "Attachments"].map(function (t) {
        return h("th", { scope: "col" }, t);
      }))),
      h("tbody", null, steps.map(function (step, n) {
        return h("tr", null, h("td", { class: "col-number" }, String(step.orderId || n + 1)),
          h("td", null, zephyrText(step.htmlStep, step.step, context)),
          h("td", null, zephyrText(step.htmlData, step.data, context)),
          h("td", null, zephyrText(step.htmlResult, step.result, context)),
          h("td", null, zephyrFiles(step.attachments, context)));
      }))) : emptyNote("This test has no test steps.");

    var details = executions.filter(function (e) { return (e.step_results || []).length || (e.attachments || []).length; });
    var executionTable = executions.length ? h("table", { class: "data-table zephyr-executions" },
      h("thead", null, h("tr", null, ["Version", "Test Cycle", "Status", "Defects", "Executed By", "Executed On"].map(function (t) {
        return h("th", { scope: "col" }, t);
      }))),
      h("tbody", null, executions.map(function (e) {
        return h("tr", null, h("td", null, e.versionName || ""), h("td", null, zephyrCycle(e)),
          h("td", null, zephyrStatus(e.archive_status)), h("td", null, zephyrDefects(e.defects)),
          h("td", null, e.executedByDisplay || e.executedBy || ""), h("td", null, e.executedOn || ""));
      }))) : emptyNote("This test was never added to a test cycle.");

    var executionDetails = details.map(function (e) {
      var results = e.step_results || [];
      return h("details", { class: "zephyr-execution" },
        h("summary", null, zephyrStatus(e.archive_status), " ", zephyrCycle(e) || "Test cycle", " - ", e.versionName || "",
          e.executedOn ? h("span", { class: "muted" }, " - " + e.executedOn) : null),
        e.comment ? h("div", { class: "zephyr-comment" }, h("strong", null, "Comment: "), richText(e.htmlComment, e.comment, context)) : null,
        results.length ? h("table", { class: "data-table" },
          h("thead", null, h("tr", null, ["#", "Test Step", "Status", "Comment", "Defects"].map(function (t) { return h("th", { scope: "col" }, t); }))),
          h("tbody", null, results.map(function (r) {
            var step = stepById[String(r.stepId)] || { number: "?", step: {} };
            return h("tr", null, h("td", { class: "col-number" }, String(step.number)),
              h("td", null, zephyrText(step.step.htmlStep, step.step.step, context)),
              h("td", null, zephyrStatus(r.archive_status)),
              h("td", null, zephyrText(r.htmlComment, r.comment, context)),
              h("td", null, zephyrDefects(r.defects)));
          }))) : null,
        (e.attachments || []).length ? h("div", null, h("strong", null, "Attachments:"), zephyrFiles(e.attachments, context)) : null);
    });

    return [
      module("Test Details", stepTable, { count: steps.length }),
      module("Test Executions", [executionTable, executionDetails.length ?
        h("div", { class: "zephyr-details" }, h("p", { class: "muted small" }, "Click an execution to see the result of each step:"),
          executionDetails) : null], { count: executions.length })
    ];
  }

  function renderAttachments(attachments, issueKey) {
    return h("div", { class: "attachments" }, attachments.map(function (att) {
      var archive = att.archive || {};
      var name = att.filename || "file";
      var meta = h("div", { class: "attachment-meta" },
        h("div", { class: "attachment-name", title: name }, name),
        h("div", { class: "muted small" }, [fmtSize(att.size), fmtDate(att.created), fmt(att.author)].filter(Boolean).join(" · ")));
      if (!archive.path) {
        return h("div", { class: "attachment missing", title: "This file is not in the archive" },
          h("div", { class: "attachment-preview" }, h("span", { class: "file-ext" }, "N/A")), meta,
          h("div", { class: "attachment-status" }, "Not archived: " + (archive.status || "unknown reason")));
      }
      var path = encodePath(archive.path);
      var direct = opensDirectly(archive.path);
      var isImage = /^image\/(png|jpe?g|gif|bmp|webp|svg\+xml)$/i.test(att.mimeType || "") ||
        /\.(png|jpe?g|gif|bmp|webp)$/i.test(name);
      var ext = (/\.([A-Za-z0-9]{1,5})$/.exec(name) || [null, "file"])[1].toUpperCase();
      // An image shown with <img> never runs scripts, even an SVG file.
      var preview = isImage ? h("img", { src: path, alt: name, loading: "lazy" }) : h("span", { class: "file-ext" }, ext);
      if (!direct) { meta.appendChild(h("div", { class: "attachment-status protected" }, "Not opened directly (protected)")); }
      return h("a", { class: "attachment", href: fileHref(archive.path, issueKey), target: direct ? "_blank" : null,
        title: "Open " + name }, h("div", { class: "attachment-preview" }, preview), meta);
    }));
  }

  function renderIssueLinks(links) {
    if (!links.length) { return null; }
    var groups = new Map();
    links.forEach(function (link) {
      var type = link.type || {};
      var outward = !!link.outwardIssue;
      var relation = (outward ? type.outward : type.inward) || type.name || "relates to";
      if (!groups.has(relation)) { groups.set(relation, []); }
      groups.get(relation).push(outward ? link.outwardIssue : link.inwardIssue || {});
    });
    var table = h("table", { class: "link-table" });
    groups.forEach(function (others, relation) {
      others.forEach(function (other, n) {
        var fields = other.fields || {};
        table.appendChild(h("tr", null,
          h("th", null, n === 0 ? relation : ""),
          h("td", { class: "col-type" }, typeIcon(fmt(fields.issuetype), (fields.issuetype || {}).subtask)),
          h("td", { class: "col-key" }, issueLink(other.key || "")),
          h("td", null, fields.summary || ""),
          h("td", { class: "col-priority" }, priorityIcon(fmt(fields.priority))),
          h("td", { class: "col-status" }, statusNode(fields.status))));
      });
    });
    return table;
  }

  function renderSubtasks(subtasks, parentKey) {
    var table = h("table", { class: "link-table" }, subtasks.map(function (task, n) {
      var fields = task.fields || {};
      var indexed = byKey[task.key];
      return h("tr", null,
        h("td", { class: "col-number muted" }, (n + 1) + "."),
        h("td", { class: "col-type" }, typeIcon(fmt(fields.issuetype), true)),
        h("td", { class: "col-key" }, issueLink(task.key)),
        h("td", null, fields.summary || ""),
        h("td", null, indexed && indexed.assignee ? indexed.assignee : ""),
        h("td", { class: "col-priority" }, priorityIcon(fmt(fields.priority))),
        h("td", { class: "col-status" }, statusNode(fields.status)));
    }));
    return h("div", null, table,
      h("p", { class: "small" }, h("a", { href: hash("issues", paramsOf({ parent: parentKey })) }, "Show the sub-tasks in the issue list")));
  }

  function renderRemoteLinks(remote) {
    return h("ul", { class: "web-links" }, remote.map(function (link) {
      var obj = link.object || {};
      var url = String(obj.url || "");
      var title = obj.title || url || "(no title)";
      var target = /^(https?:|mailto:)/i.test(url)
        ? h("a", { href: url, target: "_blank", rel: "noopener noreferrer", class: "external" }, title)
        : h("span", null, title);
      return h("li", null, link.relationship ? h("span", { class: "muted" }, link.relationship + ": ") : null, target,
        url && url !== title ? h("div", { class: "muted small break" }, url) : null);
    }));
  }

  function renderTimeTracking(issue) {
    var tracking = fieldValue(issue, "timetracking") || {};
    var estimate = tracking.originalEstimateSeconds || fieldValue(issue, "timeoriginalestimate") || 0;
    var remaining = tracking.remainingEstimateSeconds || fieldValue(issue, "timeestimate") || 0;
    var spent = tracking.timeSpentSeconds || fieldValue(issue, "timespent") || 0;
    if (!estimate && !remaining && !spent) { return null; }
    var max = Math.max(estimate, spent + remaining, 1);
    function row(label, seconds, text, cls, width) {
      var bar = h("span", { class: "tt-bar " + cls });
      bar.style.width = Math.round(100 * width / max) + "%";
      return h("div", { class: "tt-row" }, h("div", { class: "tt-label" }, h("span", null, label),
        h("span", null, text || (seconds ? fmtSeconds(seconds) : "Not specified"))), h("div", { class: "tt-track" }, bar));
    }
    var logged = h("div", { class: "tt-track" });
    var spentBar = h("span", { class: "tt-bar tt-spent" });
    spentBar.style.width = Math.round(100 * spent / max) + "%";
    var remainingBar = h("span", { class: "tt-bar tt-remaining" });
    remainingBar.style.width = Math.round(100 * remaining / max) + "%";
    appendAll(logged, [spentBar, remainingBar]);
    return h("div", { class: "time-tracking" },
      row("Estimated:", estimate, tracking.originalEstimate, "tt-estimate", estimate),
      row("Remaining:", remaining, tracking.remainingEstimate, "tt-remaining", remaining),
      h("div", { class: "tt-row" }, h("div", { class: "tt-label" }, h("span", null, "Logged:"),
        h("span", null, tracking.timeSpent || (spent ? fmtSeconds(spent) : "Not specified"))), logged));
  }

  // ------------------------------------------------------------------- activity
  // Tabs of the "Activity" block: WAI-ARIA tabs pattern (arrow keys, Home / End, one tab stop).
  function renderActivity(issue, context) {
    var comments = issue.comments || [];
    var worklogs = issue.worklogs || [];
    var histories = (issue.changelog || []).filter(function (h0) { return (h0.items || []).length; });
    var tabs = [["all", "All", null], ["comments", "Comments", comments.length], ["worklog", "Work Log", worklogs.length],
      ["history", "History", histories.length]];
    var panel = h("div", { class: "activity", role: "tabpanel", id: "activity-panel", tabindex: "0" });
    var bar = h("div", { class: "tabs", role: "tablist", "aria-label": "Activity" });

    function show(id, focus) {
      activityTab = id;
      Array.prototype.forEach.call(bar.children, function (button) {
        var selected = button.getAttribute("data-tab") === id;
        button.classList.toggle("selected", selected);
        button.setAttribute("aria-selected", selected ? "true" : "false");
        button.tabIndex = selected ? 0 : -1;
        if (selected) {
          panel.setAttribute("aria-labelledby", button.id);
          if (focus) { button.focus(); }
        }
      });
      clear(panel);
      var items = [];
      if (id === "all" || id === "comments") { items = items.concat(comments.map(function (c) { return [c.created, commentItem(c, context)]; })); }
      if (id === "all" || id === "worklog") { items = items.concat(worklogs.map(function (w) { return [w.started || w.created, worklogItem(w)]; })); }
      if (id === "all" || id === "history") { items = items.concat(histories.map(function (x) { return [x.created, historyItem(x)]; })); }
      if (id === "all") { items.sort(function (a, b) { return cmpDate(a[0], b[0]); }); }
      if (!items.length) {
        panel.appendChild(emptyNote({ comments: "There are no comments on this issue.", worklog: "No work has been logged on this issue.",
          history: "No changes recorded.", all: "No activity." }[id]));
      }
      items.forEach(function (item) { panel.appendChild(item[1]); });
      if (root.onShow) { root.onShow(); }  // e.g. highlight the searched words again
    }

    tabs.forEach(function (tab) {
      bar.appendChild(h("button", { type: "button", role: "tab", class: "tab", id: "activity-tab-" + tab[0], "aria-controls": "activity-panel",
        "data-tab": tab[0], onclick: function () { show(tab[0]); } },
        tab[1], tab[2] !== null ? h("span", { class: "count" }, String(tab[2])) : null));
    });
    bar.addEventListener("keydown", function (event) {
      var buttons = Array.prototype.slice.call(bar.children);
      var index = buttons.indexOf(document.activeElement);
      var target = { ArrowRight: index + 1, ArrowLeft: index - 1, Home: 0, End: buttons.length - 1 }[event.key];
      if (index < 0 || target === undefined) { return; }
      event.preventDefault();
      show(buttons[(target + buttons.length) % buttons.length].getAttribute("data-tab"), true);
    });
    var root = h("div", null, bar, panel);
    show(activityTab);
    root.showTab = show;
    return root;
  }

  function actionHeader(user, verb, date, extra) {
    var name = fmt(user) || "Unknown user";
    return h("div", { class: "action-header" }, avatar(name, true), h("strong", null, name), " " + verb + " - ",
      dateNode(date), extra || null);
  }

  function commentItem(comment, context) {
    var extra = [];
    if (comment.updated && comment.updated !== comment.created) {
      var editor = fmt(comment.updateAuthor);
      extra.push(h("span", { class: "muted", title: "Edited " + fmtDateTime(comment.updated) + (editor ? " by " + editor : "") }, " (edited)"));
    }
    extra.push(restrictedNote(comment.visibility, "comment"));
    return h("div", { class: "action" }, actionHeader(comment.author, "added a comment", comment.created, extra),
      h("div", { class: "action-body" }, richText(comment.renderedBody, comment.body, context)));
  }

  // "Restricted to role Developers": in Jira, only some users could see this comment / work log.
  function restrictedNote(visibility, what) {
    visibility = visibility || {};
    if (!visibility.value) { return null; }
    return h("span", { class: "restricted", title: "In Jira, only these users could see this " + what },
      "\u{1F512} Restricted to " + (visibility.type ? visibility.type + " " : "") + visibility.value);
  }

  function worklogItem(worklog) {
    return h("div", { class: "action" }, actionHeader(worklog.author, "logged work", worklog.started || worklog.created,
      restrictedNote(worklog.visibility, "work log")),
      h("div", { class: "action-body" },
        h("p", null, h("strong", null, "Time Spent: "), worklog.timeSpent || fmtSeconds(worklog.timeSpentSeconds)),
        worklog.comment ? h("div", { class: "pre-wrap" }, linkify(worklog.comment)) : null));
  }

  // Old or new value of a change. Internal texts of Jira (sprints, "Time in Status") are made readable.
  function changeValue(value) {
    if (value === null || value === undefined || value === "") { return ""; }
    var text = String(value);
    if (TIME_IN_STATUS_RE.test(text)) { return h("span", { class: "muted" }, "(internal counter)"); }
    return fmt(text);
  }

  function historyItem(history) {
    return h("div", { class: "action" }, actionHeader(history.author, "made changes", history.created),
      h("div", { class: "action-body" }, h("table", { class: "history-table" },
        h("thead", null, h("tr", null, h("th", null, "Field"), h("th", null, "Original Value"), h("th", null, "New Value"))),
        h("tbody", null, (history.items || []).map(function (item) {
          return h("tr", null, h("td", { class: "history-field" }, own(item, "field") || ""),
            h("td", null, h("div", { class: "change-value" }, changeValue(own(item, "fromString") || own(item, "from")))),
            h("td", null, h("div", { class: "change-value" }, changeValue(own(item, "toString") || own(item, "to")))));
        })))));
  }

  // ============================================================ related issues (epics, parents)
  function relatedTable(list, filterId, key) {
    var LIMIT = 200;
    var sorted = list.slice().sort(cmpKey);
    var table = h("table", { class: "link-table" }, sorted.slice(0, LIMIT).map(function (item) {
      return h("tr", null,
        h("td", { class: "col-type" }, typeIcon(item.type, item.subtask)),
        h("td", { class: "col-key" }, issueLink(item.key)),
        h("td", null, item.summary || ""),
        h("td", null, item.assignee || ""),
        h("td", { class: "col-priority" }, priorityIcon(item.priority)),
        h("td", { class: "col-status" }, lozenge(item.status, item.statusCategory)));
    }));
    return h("div", null, table, h("p", { class: "small" }, h("a", { href: hash("issues", paramsOf(filterValue(filterId, key))) },
      sorted.length > LIMIT ? "Show all " + sorted.length + " issues in the issue list" : "Show these issues in the issue list")));
  }

  // ============================================================ R4J requirements
  // Requirements tree (folders, issues, child requirements) and baselines of the R4J plugin (see r4j.py).
  var r4j = { tree: null, baselines: [], places: Object.create(null) };

  function prepareR4j() {
    var data = store.project.r4j || {};
    r4j.tree = data.tree && typeof data.tree === "object" ? data.tree : null;
    r4j.baselines = Array.isArray(data.baselines) ? data.baselines : [];
    if (!r4j.tree) { return; }
    // Where each issue sits in the tree: folder path, parent requirement, child requirements.
    function walkIssue(issue, path, parent) {
      if (!r4j.places[issue.key]) { r4j.places[issue.key] = []; }
      r4j.places[issue.key].push({ path: path, parent: parent, children: issue.children || [] });
      (issue.children || []).forEach(function (child) { walkIssue(child, path, issue.key); });
    }
    function walkFolder(folder, path) {
      (folder.issues || []).forEach(function (issue) { walkIssue(issue, path, null); });
      (folder.folders || []).forEach(function (sub) { walkFolder(sub, path.concat([sub.name || "(no name)"])); });
    }
    walkFolder(r4j.tree, []);
  }

  function folderIcon() {
    return svg("type-icon", [["path", { d: "M1.5 4.2c0-.7.5-1.2 1.2-1.2h3.1l1.4 1.6h6.1c.7 0 1.2.5 1.2 1.2v6c0 .7-.5 1.2-1.2 1.2H2.7c-.7 0-1.2-.5-1.2-1.2z", fill: "#ffab00" }]]);
  }

  // Printing a page made of closed blocks: open them all, close them again afterwards.
  function openAllForPrint(prepare) {
    return {
      before: function () {
        if (prepare) { prepare(); }
        var closed = [];
        Array.prototype.forEach.call(main.querySelectorAll("details:not([open])"), function (d) { d.open = true; closed.push(d); });
        return closed;
      },
      after: function (closed) { closed.forEach(function (d) { d.open = false; }); }
    };
  }

  // Text filter shared by the requirements tree and the baseline page. "nodes" is a list of
  // { el, text, children: [...], keepChildren }: an element stays visible when it, or something inside it, matches.
  function filterTree(nodes, words) {
    var anyVisible = false;
    nodes.forEach(function (node) {
      var self = words.every(function (word) { return node.text.indexOf(word) >= 0; });
      var inside = filterTree(node.children || [], self && node.keepChildren ? [] : words);
      var visible = self || inside;
      node.el.hidden = !visible;
      if (visible && words.length && node.el.tagName === "DETAILS" && inside) { node.el.open = true; }
      anyVisible = anyVisible || visible;
    });
    return anyVisible;
  }

  function filterBox(placeholder, nodes, empty) {
    var box = h("input", { type: "search", name: "filter", class: "filter-search", placeholder: placeholder, "aria-label": placeholder });
    var typing = null;
    box.addEventListener("input", function () {
      clearTimeout(typing);
      typing = setTimeout(function () {
        var found = filterTree(nodes, fold(box.value).split(/\s+/).filter(Boolean));
        empty.hidden = found;
      }, 200);
    });
    return box;
  }

  function viewRequirements(params) {
    setTitle("Requirements");
    clear(main);
    if (!r4j.tree) {
      appendAll(main, [pageHeader("Requirements"), emptyNote("This project has no R4J requirements tree.")]);
      return;
    }
    var target = (params.get("issue") || "").toUpperCase();
    var targetRows = [];
    var folderCount = 0, issueCount = 0;

    function issueNode(node) {
      issueCount += 1;
      var entry = byKey[node.key];
      var summary = entry ? entry.summary : node.summary;
      var row = h("div", { class: "tree-row" + (node.key === target ? " tree-target" : "") },
        typeIcon(entry ? entry.type : node.type, entry ? entry.subtask : false), issueLink(node.key),
        h("span", { class: "tree-summary" }, summary || ""),
        entry ? lozenge(entry.status, entry.statusCategory) : h("span", { class: "muted small" }, "not in this archive"));
      if (node.key === target) { targetRows.push(row); }
      var children = (node.children || []).map(issueNode);
      var el = h("li", { class: "tree-item" }, row,
        children.length ? h("ul", { class: "tree-list" }, children.map(function (c) { return c.el; })) : null);
      return { el: el, text: fold(node.key + " " + (summary || "")), children: children };
    }

    function folderNode(folder, level) {
      folderCount += 1;
      var before = issueCount;
      var folders = (folder.folders || []).map(function (sub) { return folderNode(sub, level + 1); });
      var items = (folder.issues || []).map(issueNode);
      var el = h("details", { class: "tree-folder" },
        h("summary", null, folderIcon(), h("span", { class: "tree-folder-name" }, folder.name || "(no name)"),
          h("span", { class: "count", title: "Issues in this folder and its sub-folders" }, String(issueCount - before))),
        folder.description ? h("p", { class: "muted small tree-description" }, folder.description) : null,
        folders.length || items.length
          ? h("ul", { class: "tree-list" }, folders.map(function (f) { return h("li", null, f.el); }), items.map(function (i) { return i.el; }))
          : h("p", { class: "muted small tree-description" }, "Empty folder."));
      el.open = level === 0;
      return { el: el, text: fold(folder.name || ""), children: folders.concat(items), keepChildren: true, folder: true };
    }

    var folders = (r4j.tree.folders || []).map(function (folder) { return folderNode(folder, 0); });
    var rootIssues = (r4j.tree.issues || []).map(issueNode);
    var nodes = folders.concat(rootIssues);
    var tree = h("ul", { class: "tree-list tree-root" }, folders.map(function (f) { return h("li", null, f.el); }),
      rootIssues.map(function (i) { return i.el; }));
    var allFolders = Array.prototype.slice.call(tree.querySelectorAll("details"));
    if (folderCount + issueCount <= 150) { allFolders.forEach(function (d) { d.open = true; }); }
    function setAll(open) { return function () { allFolders.forEach(function (d) { d.open = open; }); }; }

    var empty = h("p", { class: "muted" }, "Nothing matches this text.");
    empty.hidden = true;
    appendAll(main, [
      pageHeader("Requirements"),
      h("p", { class: "muted" }, "Requirements tree of the R4J plugin, as it was when archived: " + plural(folderCount, "folder") + ", " +
        plural(issueCount, "issue") + "."),
      h("div", { class: "filters" }, filterBox("Filter the tree (key, summary or folder name)", nodes, empty),
        h("button", { type: "button", class: "button", onclick: setAll(true) }, "Expand all"),
        h("button", { type: "button", class: "button", onclick: setAll(false) }, "Collapse all")),
      tree, empty
    ]);
    printHooks = openAllForPrint();

    if (targetRows.length) {
      targetRows.forEach(function (row) {
        for (var el = row.parentNode; el && el !== tree; el = el.parentNode) { if (el.tagName === "DETAILS") { el.open = true; } }
      });
      setTimeout(function () { if (targetRows[0].isConnected) { targetRows[0].scrollIntoView({ block: "center" }); } }, 0);
    }
  }

  // Rows of the issue page about R4J: where the issue is in the tree, and its parent requirement.
  function requirementRows(key) {
    var places = r4j.places[key] || [];
    if (!places.length) { return []; }
    var rows = [["Requirement path", h("span", { class: "value-list" }, places.map(function (place) {
      return h("a", { href: hash("requirements", paramsOf({ issue: key })), title: "Show in the requirements tree" },
        place.path.length ? place.path.join(" / ") : "(top of the tree)");
    }))]];
    var parents = places.map(function (place) { return place.parent; }).filter(function (parent, n, all) {
      return parent && all.indexOf(parent) === n;
    });
    if (parents.length) {
      rows.push(["Parent requirement", h("span", { class: "value-list" }, parents.map(function (parent) {
        return issueLink(parent, byKey[parent] ? parent + " " + byKey[parent].summary : parent);
      }))]);
    }
    return rows;
  }

  function childRequirements(key) {
    var seen = Object.create(null), children = [];
    (r4j.places[key] || []).forEach(function (place) {
      place.children.forEach(function (child) {
        if (!seen[child.key]) { seen[child.key] = true; children.push(child); }
      });
    });
    if (!children.length) { return null; }
    return h("table", { class: "link-table" }, children.map(function (child) {
      var entry = byKey[child.key];
      return h("tr", null,
        h("td", { class: "col-type" }, typeIcon(entry ? entry.type : child.type, entry ? entry.subtask : false)),
        h("td", { class: "col-key" }, issueLink(child.key)),
        h("td", null, entry ? entry.summary : child.summary || ""),
        h("td", { class: "col-status" }, entry ? lozenge(entry.status, entry.statusCategory) : h("span", { class: "muted small" }, "not in this archive")));
    }));
  }

  // ------------------------------------------------------------------ baselines
  function baselineStatus(status) {
    if (!status) { return null; }
    var text = String(status).replace(/_/g, " ").toLowerCase();
    return h("span", { class: "lozenge lozenge-" + (/fail/.test(text) ? "default" : /creating/.test(text) ? "indeterminate" : "done") }, text);
  }

  function viewBaselines() {
    setTitle("Baselines");
    clear(main);
    var table = h("table", { class: "data-table" },
      h("thead", null, h("tr", null, ["Baseline", "Description", "Created", "Created by", "Status", "Issues"].map(function (t) {
        return h("th", { scope: "col" }, t);
      }))),
      h("tbody", null, r4j.baselines.map(function (baseline, n) {
        return h("tr", null,
          h("td", null, h("a", { href: hash("baseline/" + n) }, h("strong", null, baseline.name || "Baseline " + (baseline.id || n + 1)))),
          h("td", { class: "pre-wrap" }, baseline.description || ""),
          h("td", { class: "nowrap" }, fmtAnyDate(baseline.created)),
          h("td", null, fmt(baseline.userId || baseline.user || baseline.author || "")),
          h("td", null, baselineStatus(baseline.status)),
          h("td", { class: "num" }, String(baseline.issue_count || 0)));
      })));
    appendAll(main, [pageHeader("Baselines"),
      h("p", { class: "muted" }, "A baseline of the R4J plugin is a frozen copy of the requirements, taken at a given date. " +
        "Open a baseline to see the issues it contains and the values their fields had on that day."),
      r4j.baselines.length ? h("div", { class: "table-scroll" }, table) : emptyNote("This project has no R4J baseline.")]);
  }

  // Fields of an issue of a baseline: [[name, value], ...] whatever the shape R4J used.
  function baselineFields(issue) {
    var fields = issue.fields;
    if (Array.isArray(fields)) {
      return fields.filter(function (f) { return f && typeof f === "object"; }).map(function (f) {
        var value = "values" in f ? f.values : f.value;
        return [String(f.name || f.id || ""), Array.isArray(value) && value.length === 1 ? value[0] : value, String(f.id || "")];
      });
    }
    if (fields && typeof fields === "object") { return Object.keys(fields).map(function (name) { return [name, fields[name], name]; }); }
    return [];
  }

  function viewBaseline(number) {
    var n = parseInt(number, 10);
    var meta = r4j.baselines[n];
    clear(main);
    if (!meta) {
      appendAll(main, [pageHeader("Baseline not found"), h("p", null, h("a", { href: "#/baselines" }, "Back to the baselines"))]);
      return;
    }
    var title = meta.name || "Baseline " + (meta.id || n + 1);
    setTitle(title);
    main.appendChild(h("p", { class: "muted" }, "Loading the baseline…"));
    var ready = store.baselines[n] ? Promise.resolve() : loadScript(DATA_DIR + "baselines/" + n + ".js");
    ready.then(function () {
      if (location.hash.replace(/^#\/?/, "").split("?")[0] !== "baseline/" + n) { return; }   // user went elsewhere
      if (!store.baselines[n]) { throw new Error("the data file is empty or damaged"); }
      renderBaseline(title, meta, store.baselines[n]);
    }).catch(function (error) {
      clear(main);
      appendAll(main, [pageHeader(title), h("div", { class: "message message-error" },
        "The content of this baseline could not be loaded (" + error.message + "). The same data is also in project.json.")]);
    });
  }

  function renderBaseline(title, meta, baseline) {
    var list = (Array.isArray(baseline.issues) ? baseline.issues : []).filter(function (i) { return i && typeof i === "object"; });
    var builders = [];
    var nodes = list.map(function (issue) {
      var key = String(issue.key || issue.id || "");
      var fields = baselineFields(issue);
      var summaryField = fields.filter(function (f) { return /^summary$/i.test(f[2]) || /^(summary|r[ée]sum[ée]|zusammenfassung)$/i.test(f[0]); })[0];
      var summary = summaryField ? fmt(summaryField[1]) : "";
      var body = h("div", { class: "baseline-fields" });
      var built = false;
      function build() {
        if (built) { return; }
        built = true;
        var rows = fields.filter(function (f) { return f !== summaryField && !isEmpty(f[1]); });
        body.appendChild(rows.length ? h("dl", { class: "details" }, rows.map(function (f) {
          var value = genericValue(f[1], {});
          return h("div", { class: "detail" + (isWideNode(value) ? " detail-wide" : "") }, h("dt", null, f[0] + ":"), h("dd", null, value));
        })) : emptyNote("No other field was saved in this baseline for this issue."));
      }
      builders.push(build);
      var el = h("details", { class: "baseline-issue", ontoggle: build },
        h("summary", null, h("span", { class: "tree-row" }, issueLink(key), h("span", { class: "tree-summary" }, summary))), body);
      return { el: el, text: fold(key + " " + summary), children: [] };
    });

    var empty = h("p", { class: "muted" }, "Nothing matches this text.");
    empty.hidden = true;
    clear(main);
    appendAll(main, [
      h("nav", { class: "breadcrumbs", "aria-label": "Breadcrumbs" }, h("a", { href: "#/baselines" }, "Baselines"), " / " + title),
      pageHeader(title),
      infoTable([
        ["Description", meta.description ? h("span", { class: "pre-wrap" }, meta.description) : null],
        ["Created", fmtAnyDate(meta.created)],
        ["Created by", fmt(meta.userId || meta.user || meta.author || "")],
        ["Status", baselineStatus(meta.status)],
        ["Issues", String(list.length)]
      ]),
      h("p", { class: "muted" }, "Values as they were when the baseline was taken. Click an issue to see them. " +
        "The key opens the issue as it was when the project was archived."),
      list.length ? h("div", { class: "filters" }, filterBox("Filter the issues (key or summary)", nodes, empty)) : null,
      list.length ? h("div", { class: "baseline-issues" }, nodes.map(function (node) { return node.el; }))
        : emptyNote("The content of this baseline is not in the archive."),
      empty
    ]);
    printHooks = openAllForPrint(function () { builders.forEach(function (build) { build(); }); });
  }

  // ================================================================== sprints
  function allSprints() {
    var byId = new Map();
    projectBoards().concat((store.project.boards || []).filter(function (b) { return b && !(b.columns || []).length; }))
      .forEach(function (board) {
        (board.sprints || []).forEach(function (sprint) {
          var id = String(sprint.id);
          if (!byId.has(id)) { byId.set(id, Object.assign({ boards: [] }, sprint)); }
          var entry = byId.get(id);
          if (entry.boards.indexOf(board.name) < 0) { entry.boards.push(board.name); }
        });
      });
    return Array.from(byId.values());
  }

  function viewSprints() {
    setTitle("Sprints");
    var counts = countBy(function (i) { return i.sprints || []; });
    var order = { active: 0, future: 1, closed: 2 };
    var sprints = allSprints().sort(function (a, b) {
      return (order[a.state] === undefined ? 3 : order[a.state]) - (order[b.state] === undefined ? 3 : order[b.state]) ||
        String(b.startDate || "").localeCompare(String(a.startDate || "")) || collator.compare(a.name || "", b.name || "");
    });
    var categories = { closed: "done", active: "indeterminate", future: "new" };
    var table = h("table", { class: "data-table" },
      h("thead", null, h("tr", null, ["Sprint", "State", "Start", "End", "Completed", "Goal", "Board", "Issues"].map(function (t) {
        return h("th", { scope: "col" }, t);
      }))),
      h("tbody", null, sprints.map(function (sprint) {
        var count = counts.get(sprint.name) || 0;
        return h("tr", null,
          h("td", null, h("strong", null, sprint.name || "")),
          h("td", null, lozenge(sprint.state || "", categories[sprint.state] || "default")),
          h("td", { class: "nowrap" }, sprint.startDate ? fmtDate(sprint.startDate) : ""),
          h("td", { class: "nowrap" }, sprint.endDate ? fmtDate(sprint.endDate) : ""),
          h("td", { class: "nowrap" }, sprint.completeDate ? fmtDate(sprint.completeDate) : ""),
          h("td", { class: "pre-wrap" }, sprint.goal || ""),
          h("td", null, sprint.boards.join(", ")),
          h("td", { class: "num" }, count ? h("a", { href: hash("issues", paramsOf({ sprint: sprint.name })) }, String(count)) : "0"));
      })));
    clear(main);
    appendAll(main, [pageHeader("Sprints"),
      h("p", { class: "muted" }, "Sprints of the Jira Software boards of this project, as they were when archived. " +
        "The number of issues counts the issues of this project only."),
      sprints.length ? h("div", { class: "table-scroll" }, table) : emptyNote("No sprint was archived for this project.")]);
  }

  // ============================================================ components etc.
  function viewComponents() {
    setTitle("Components");
    var counts = countBy(function (i) { return i.components || []; });
    var components = (store.project.components || []).slice().sort(function (a, b) { return collator.compare(a.name || "", b.name || ""); });
    var table = h("table", { class: "data-table" },
      h("thead", null, h("tr", null, ["Component", "Lead", "Description", "Issues"].map(function (t) { return h("th", { scope: "col" }, t); }))),
      h("tbody", null, components.map(function (c) {
        var count = counts.get(c.name) || 0;
        return h("tr", null,
          h("td", { class: "nowrap" }, h("strong", null, c.name)),
          h("td", null, c.lead ? userNode(c.lead) : h("span", { class: "muted" }, "None")),
          h("td", { class: "pre-wrap" }, c.description || ""),
          h("td", { class: "num" }, count ? h("a", { href: hash("issues", paramsOf({ component: c.name })) }, String(count)) : "0"));
      })));
    clear(main);
    appendAll(main, [pageHeader("Components"), components.length ? h("div", { class: "table-scroll" }, table) : emptyNote("This project has no components.")]);
  }

  function viewVersions() {
    setTitle("Versions");
    var fixCounts = countBy(function (i) { return i.fixVersions || []; });
    var affectCounts = countBy(function (i) { return i.versions || []; });
    var versions = (store.project.versions || []).slice().reverse();  // Jira lists the newest first
    var table = h("table", { class: "data-table" },
      h("thead", null, h("tr", null, ["Version", "Status", "Start date", "Release date", "Description", "Fixed issues", "Affected issues"]
        .map(function (t) { return h("th", { scope: "col" }, t); }))),
      h("tbody", null, versions.map(function (v) {
        var status = v.archived ? lozenge("Archived", "default") : v.released ? lozenge("Released", "done") : lozenge("Unreleased", "new");
        var fixed = fixCounts.get(v.name) || 0;
        var affected = affectCounts.get(v.name) || 0;
        return h("tr", null,
          h("td", { class: "nowrap" }, h("strong", null, v.name)),
          h("td", null, status),
          h("td", { class: "nowrap" }, v.startDate || ""),
          h("td", { class: "nowrap" }, v.releaseDate || ""),
          h("td", { class: "pre-wrap" }, v.description || ""),
          h("td", { class: "num" }, fixed ? h("a", { href: hash("issues", paramsOf({ fixVersion: v.name })) }, String(fixed)) : "0"),
          h("td", { class: "num" }, affected ? h("a", { href: hash("issues", paramsOf({ version: v.name })) }, String(affected)) : "0"));
      })));
    clear(main);
    appendAll(main, [pageHeader("Versions"), versions.length ? h("div", { class: "table-scroll" }, table) : emptyNote("This project has no versions.")]);
  }

  // ============================================================ protected file view
  // Files that are not opened directly (see opensDirectly). An SVG image is shown with <img>: as an image, it can
  // run no script and load nothing from the network. Other kinds are not opened at all: a sandboxed frame would
  // block their scripts but not the images or styles they may fetch from the Internet.
  // Address: #/file?path=attachments/KEY-1/...&issue=KEY-1
  function viewFile(params) {
    var path = params.get("path") || "";
    var issueKey = (params.get("issue") || "").toUpperCase();
    var name = path.split("/").pop().replace(/^[^_]*_/, "");  // without the "<id>_" prefix
    setTitle(name || "File");
    clear(main);
    var crumbs = h("nav", { class: "breadcrumbs", "aria-label": "Breadcrumbs" },
      h("a", { href: "#/" }, projectInfo().name || projectInfo().key), " / ",
      byKey[issueKey] ? [issueLink(issueKey), " / "] : null, name);
    if (!/^attachments\//.test(path) || path.split("/").indexOf("..") >= 0) {
      appendAll(main, [crumbs, pageHeader("File not found"), emptyNote("This address does not point to a file of the archive.")]);
      return;
    }
    var isSvg = /\.svgz?$/i.test(path);
    appendAll(main, [crumbs, pageHeader(name),
      isSvg
        ? h("div", { class: "message message-info" }, "SVG images can contain programs. This one is shown as a plain " +
          "image: its scripts and links are disabled. The file is in the folder of the archive: ", h("code", null, path))
        : h("div", { class: "message message-warning" }, "The viewer opens only common kinds of files (images, PDF, text, " +
          "Office documents...). This one (web page, XML, script, other kind) could contain programs or load content " +
          "from the Internet, so it is not opened. It is in the folder of the archive: ", h("code", null, path),
          ". Open it from there only if you trust it, for example with a text editor (Notepad)."),
      isSvg ? h("div", { class: "file-preview" }, h("img", { src: encodePath(path), alt: name })) : null]);
  }

  // ===================================================================== router
  // Set by the issue page: prepares the page before printing and restores it afterwards.
  var printHooks = null;
  var printState = null;
  window.addEventListener("beforeprint", function () { printState = printHooks ? printHooks.before() : null; });
  window.addEventListener("afterprint", function () {
    if (printHooks && printState) { printHooks.after(printState); }
    printState = null;
  });

  // Scroll position of each history entry (keyed through history.state), restored on Back / Forward.
  // Same mechanism as the Confluence viewer.
  var scrollPositions = Object.create(null);
  var currentScrollKey = "";
  var scrollKeySeq = 0;
  var renderToken = 0;      // incremented by each route(): an issue still loading is not drawn after the reader left
  var firstRoute = true;
  var currentView = "";
  var backToList = false;   // "Back to the list" clicked: return to where the list was
  var listScroll = { hash: "", y: 0 };

  // Kept for the browser tab (sessionStorage) so that a reload (F5) returns to the same place too.
  var SCROLL_STORE = "ja-scroll-positions";
  try { Object.assign(scrollPositions, JSON.parse(sessionStorage.getItem(SCROLL_STORE) || "{}")); } catch (e) { /* ignore */ }
  window.addEventListener("pagehide", function () {
    try { sessionStorage.setItem(SCROLL_STORE, JSON.stringify(scrollPositions)); } catch (e) { /* storage unavailable */ }
  });

  function historyEntryKey() {
    var state = history.state;
    if (state && typeof state.jaScrollKey === "string") { return state.jaScrollKey; }
    var key = "s" + Date.now().toString(36) + "-" + (++scrollKeySeq);
    try { history.replaceState({ jaScrollKey: key }, ""); } catch (e) { /* ignore: no restore for this entry */ }
    return key;
  }

  // Images above the position may still be loading (the page is then too short): the position is applied
  // again each time one loads, until it is reached, the reader scrolls, or 4 seconds have passed.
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
      main.removeEventListener("load", retry, true);
      READER_INPUTS.forEach(function (type) { window.removeEventListener(type, stop, true); });
      clearTimeout(timer);
      stopScrollRestore = function () {};
    }
    main.addEventListener("load", retry, true);  // "load" of <img> does not bubble: capture it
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
      if (currentView === "issues" || currentView === "board") { listScroll = { hash: location.hash, y: window.scrollY }; }
    });
  }

  // After a client-side navigation, screen reader and keyboard users start from the title of the new page.
  function focusHeading() {
    var heading = main.querySelector("h1");
    if (!heading) { return; }
    heading.setAttribute("tabindex", "-1");
    heading.focus({ preventScroll: true });
  }

  /** Called once the page is drawn: restored scroll position, or *onFresh()* / top of the page; focus. */
  function pageReady(restoreY, onFresh) {
    if (restoreY !== undefined) { restoreScroll(restoreY); }
    else if (!(onFresh && onFresh())) { window.scrollTo(0, 0); }
    if (!firstRoute) { focusHeading(); }
    firstRoute = false;
  }

  function route() {
    printHooks = null;
    renderToken += 1;
    stopScrollRestore();
    currentScrollKey = historyEntryKey();
    var restoreY = scrollPositions[currentScrollKey];  // undefined for a new history entry
    var raw = location.hash.replace(/^#\/?/, "");
    var at = raw.indexOf("?");
    var path = at >= 0 ? raw.slice(0, at) : raw;
    var params = new URLSearchParams(at >= 0 ? raw.slice(at + 1) : "");
    var parts = path.split("/");
    var view = parts[0] || "summary";
    if (restoreY === undefined && backToList && location.hash === listScroll.hash) { restoreY = listScroll.y; }
    backToList = false;
    currentView = view;
    var drawnLater = false;   // the issue page is drawn when its data file is loaded
    try {
      if (view === "summary") { viewSummary(); }
      else if (view === "issues" || view === "board") { viewIssueList(params, view); }
      else if (view === "issue") { viewIssue(decodeURIComponent(parts[1] || ""), params, restoreY); drawnLater = true; }
      else if (view === "file") { viewFile(params); }
      else if (view === "sprints") { viewSprints(); }
      else if (view === "components") { viewComponents(); }
      else if (view === "versions") { viewVersions(); }
      else if (view === "requirements") { viewRequirements(params); }
      else if (view === "baselines") { viewBaselines(); }
      else if (view === "baseline") { viewBaseline(decodeURIComponent(parts[1] || "")); }
      else { view = "summary"; viewSummary(); }
    } catch (error) {
      clear(main);
      appendAll(main, [pageHeader("Something went wrong"), h("div", { class: "message message-error" },
        "This page could not be displayed: " + error.message + ". The complete data is still available in project.json.")]);
      if (window.console) { console.error(error); }
      drawnLater = false;
    }
    setActiveNav(view === "file" ? "issue" : view);
    if (!drawnLater) { pageReady(restoreY); }
  }

  function showStartupError() {
    var startup = document.getElementById("startup");
    if (!startup) { return; }
    var help = startup.querySelector(".startup-help");
    if (help) { help.style.animation = "none"; help.style.opacity = "1"; }
    var message = startup.querySelector("p");
    if (message) { message.textContent = "The archive could not be loaded (files of the viewer folder missing or damaged)."; }
  }

  function start() {
    if (!store.project || !store.index || !JASearch) { showStartupError(); return; }
    prepareIndex();
    prepareR4j();
    buildLayout();
    var startup = document.getElementById("startup");
    if (startup) { startup.remove(); }
    app.hidden = false;
    document.addEventListener("keydown", function (event) {
      var tag = (event.target.tagName || "").toLowerCase();
      var typing = tag === "input" || tag === "select" || tag === "textarea" || event.target.isContentEditable;
      var slash = event.key === "/" && !typing && !event.ctrlKey && !event.metaKey && !event.altKey;
      var ctrlK = (event.ctrlKey || event.metaKey) && !event.altKey && (event.key === "k" || event.key === "K");
      if (slash || ctrlK) {
        event.preventDefault();
        quickSearch.focus();
        quickSearch.select();
      }
    });
    try { history.scrollRestoration = "manual"; } catch (e) { /* older browsers: the browser restores it */ }
    window.addEventListener("scroll", onWindowScroll, { passive: true });
    window.addEventListener("hashchange", route);
    route();
  }

  document.addEventListener("DOMContentLoaded", start);
}());
