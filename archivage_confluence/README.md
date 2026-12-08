# automatic-confluence-archiving

Archive old Confluence spaces before removing them from Confluence.

For each space, the tool creates **one ZIP file** that contains:

- **`OPEN_ARCHIVE.html`**: an offline viewer that shows the whole space in the web browser, much like Confluence did: collapsible page tree, full-text search, rendered pages with their macros, diagrams and tables, blog posts, inline and footer comments, version history and attachments. **Anyone can use it: no Python, no installation, no Internet needed.**
- **`space.json`**: all the raw data of the space and of every page and blog post, including raw Confluence storage XML (`<ac:structured-macro>`), rendered HTML, macro inventory, comments, version history, labels, restrictions and the attachment list.
- **`attachments/`**: every file attached to the pages and blog posts.
- **`assets/`**: additional images, diagrams, icons and stylesheet assets generated or embedded by Confluence macros (cross-page includes, diagram servlets, charts, custom icons…).
- **`manifest.json`**: the list of all files with a digital fingerprint (SHA-256), to prove later that nothing was changed or damaged.
- **`README.txt`**: a short explanation for whoever opens the archive in a few years.

The tool **only reads** Confluence (`GET` requests only). It never creates, changes or deletes anything in Confluence.

Built for **Confluence Data Center**, running on **Windows** (as well as macOS and Linux) with **Python 3.10 or newer** (tested with 3.12).

---

## Table of contents

1. [Installation (first time only)](#1-installation-first-time-only)
2. [Configuration: URL and token](#2-configuration-url-and-token)
3. [Test the connection](#3-test-the-connection)
4. [Archive spaces](#4-archive-spaces)
5. [What you get](#5-what-you-get)
   - [Opening an archive (for everyone)](#opening-an-archive-for-everyone)
   - [How macros, plugins and diagrams are preserved](#how-macros-plugins-and-diagrams-are-preserved)
6. [Load on the Confluence server](#6-load-on-the-confluence-server)
7. [Updating the tool](#7-updating-the-tool)
8. [Troubleshooting](#8-troubleshooting)
9. [Security](#9-security)
10. [Known limitations](#10-known-limitations)
11. [For maintainers](#11-for-maintainers)

---

## 1. Installation (first time only)

You do **not** need to know Python. Follow these steps.

### How to type the commands

Every command in this guide is typed in a **terminal opened in the tool's folder**:

1. Open the tool's folder in the Windows Explorer.
2. Click the address bar at the top, type `cmd`, then press **Enter**. A black window opens, already in the right folder.
3. Type the command, then press **Enter**.

`py` is the Python launcher installed with Python on Windows. If the `py` command is not found, use `python` instead (e.g. `python install.py`).

> **Why no `.bat` files?** Company policy blocks `.bat` files on the workstations. The tool is therefore started directly with Python. You can also double-click `install.py`, `check_connection.py` or `archive_space.py`: the window stays open at the end so you can read the result.

**Step 1: get the files.** In a terminal opened in the folder where you want the tool, run:

```
git clone <URL of this git repository>
cd automatic-confluence-archiving
```

**Step 2: install.**

```
py install.py
```

It does three things:

- It creates a private Python environment in a `.venv` folder. Nothing is installed system-wide.
- It installs the 3 libraries listed in `requirements.txt`: `requests`, `pip-system-certs` and `latex2mathml` (turns the LaTeX formulas of math macros into formulas the web browser displays).
- It creates your configuration file `.env` from `.env.example`.

When it finishes, you see `=== Installation finished ===`.

You never need to "activate" the `.venv` folder: `check_connection.py` and `archive_space.py` find it and use it by themselves.

### Installation without `.venv`

If the installation says that *the Python of the .venv folder cannot start* (some company policies block programs in user folders), delete the `.venv` folder and run:

```
py install.py --no-venv
```

The libraries are then installed in your Windows user profile instead. Everything else works the same way.

> **Note:** `pip-system-certs` lets Python trust the company's internal certificate, which is installed in Windows. Without it, the connection to Confluence fails with a "certificate" error.

---

## 2. Configuration: URL and token

Open the **`.env`** file with Notepad and fill in two lines:

```
CONFLUENCE_BASE_URL=https://confluence.mycompany.local
CONFLUENCE_PAT=your-personal-access-token
```

- **`CONFLUENCE_BASE_URL`**: the address of Confluence, exactly as in your browser (including `/confluence` if your server uses a context path), without the trailing `/`.
- **`CONFLUENCE_PAT`**: your *Personal Access Token*. To create one in Confluence Data Center:
  1. Click your avatar (top right), then **Settings**.
  2. Open **Personal Access Tokens** in the left menu and click **Create token**.
  3. Give it a name (e.g. `automatic-confluence-archiving`) and an expiry date.
  4. Copy the token right away: Confluence shows it only once.

**Which account?** Being *Confluence Administrator* is **not** required. What matters are the account's permissions **on each space to archive**:

| Permission on the space | Needed for | If missing |
|---|---|---|
| **View** | Pages, blog posts, rendered macros, comments, version history, attachments | ❌ The space cannot be archived. |
| **Space Admin** | Space permission table + auditing restricted pages beforehand | ⚠️ Archived, without the space permission table. |

> ⚠️ **Page restrictions.** Just like Jira issue security, if individual pages have **View Restrictions** that exclude the account running the export, Confluence hides those pages from the API (even from Confluence Administrators, until they grant themselves access in **Space Tools > Permissions > Restricted Pages**). Always check restricted pages in Space Tools before archiving sensitive spaces.

> ⚠️ The `.env` file contains your token. **Never send it, never put it on git.** It is already excluded by `.gitignore`.

---

## 3. Test the connection

```
py check_connection.py
```

The script checks, one by one:

1. Python and the libraries.
2. The configuration.
3. That the Confluence server answers and its TLS certificate is valid.
4. That the Personal Access Token is accepted (and not treated as anonymous).
5. Global administrator group membership (for information only: not required).

### Check one space in detail

```
py check_connection.py DOCS
```

Several keys can be given (`py check_connection.py DOCS ENG ~jdoe`). For each space, the script:

- shows how many pages and blog posts are visible;
- checks *View Space* and *Space Admin* permissions;
- **really tries** the reads done by the archive on a sample page (`export_view` HTML, `styled_view` CSS, `storage` XML, attachments, inline/footer comments, version history).

### Check a whole list of spaces before archiving

```
py check_connection.py --file spaces.txt
```

Runs a quick check of every space in the list and writes an Excel-ready report to `output/space_check_<date>_<time>.csv`.

---

## 4. Archive spaces

### One space

```
py archive_space.py DOCS
```

Without a space key (or after double-clicking `archive_space.py`), the tool asks for it.

### Several spaces

```
py archive_space.py DOCS ENG PROJ
```

Or put the keys in a text file, one per line (see `spaces.example.txt`):

```
py archive_space.py --file spaces.txt
```

### Small spaces first

```
py archive_space.py --file spaces.txt --max-pages 1000
```

### All options

| Option | What it does |
|---|---|
| `--file FILE` | Read the space keys from a text file. |
| `--max-pages N` | Skip spaces with more than N pages + blog posts. |
| `--output FOLDER` | Put the archives in another folder (default: `output`). |
| `--no-attachments` | Do not download attachment and embedded asset files. |
| `--keep-work` | Keep the temporary working folder after success (for debugging). |
| `--verbose` | Show detailed messages in the console. |
| `--help` | Show the help. |

### If it stops in the middle (network cut, PC restarted…)

**Run the same command again.** Pages already exported are skipped, and the tool resumes where it stopped.

If some pages fail, the space is reported as `INCOMPLETE` and **no ZIP is created**, so you can never get an incomplete archive by mistake. Run the command again to retry failed items. Details are written to `output/work/<SLUG>/state/failures.json` and the log file.

---

## 5. What you get

In the `output` folder:

```
output/
├── DOCS_confluence_archive_20261130.zip          <- the archive to keep
├── DOCS_confluence_archive_20261130.zip.sha256   <- fingerprint of the ZIP file
└── logs/archive_20261130_083000.log              <- detailed log of the run
```

Inside the ZIP:

```
DOCS_confluence_archive_20261130/
├── OPEN_ARCHIVE.html      <- double-click it to browse the space (after extracting the ZIP)
├── README.txt
├── space.json
├── manifest.json
├── attachments/
│   └── 123456/
│       └── att900_architecture.png ...
├── assets/                <- cross-page images, servlet diagrams, icons & CSS fonts
└── viewer/                <- program, Confluence plugin CSS and data used by OPEN_ARCHIVE.html
```

### Opening an archive (for everyone)

**No Python and no installation are needed**, only a web browser (Edge, Chrome, Firefox or Safari).

1. **Extract the ZIP file:** right-click it, choose **Extract All…**, then **Extract**.
2. Open the extracted folder and **double-click `OPEN_ARCHIVE.html`**.

What you can do in the viewer:

| View | What it shows |
|---|---|
| **Overview** | Space description, link to the Space Homepage, counters, top macros/plugins used, content labels, space categories/permissions and archive metadata. |
| **Page Tree (left sidebar)** | Full hierarchical page tree in Confluence's exact page order, with expand/collapse buttons and instant tree filter. The tree scrolls by itself to the page being read. On a phone or a narrow window, the sidebar opens with the **☰** button of the top bar. |
| **Search box (top bar)** | As you type, up to 8 **matching page titles** appear (title and labels, accent-insensitive); choose one with the mouse or with **↑ ↓ Enter**. The last line, or **Enter** without choosing, runs the full-text search. Keyboard shortcut: **/** or **Ctrl+K** (**⌘K** on a Mac). |
| **All Pages / Search results** | Filterable, sortable table of pages with **accent-insensitive full-text search** across titles, page content, macro bodies, comments, labels and attachment names. All words must be found; put an exact phrase between `"double quotes"` (or `« guillemets »`). Results are sorted by **relevance** (title, then labels, then the text) and show an **excerpt of the page with the words highlighted**. |
| **Blog** | Chronological list of all blog posts in the space. |
| **Macros** | Complete catalog of every macro/plugin used in the space, with **how each one is rendered offline** (Confluence HTML, Rebuilt, Settings card, To check…); macros that need a look are marked. Click any macro to list the pages that use it. |
| **A Page / Blog post** | Breadcrumbs, author & version details, labels, faithful rendered HTML (layouts, tables with offline sorting & quick filter, panels with vector icons, syntax-highlighted code blocks with copy button, zoomable diagrams/images in a fullscreen lightbox, embedded PDF/Office cards, native Roadmap Gantt charts), floating **On this page** outline that highlights the section being read (it can be folded into a small button, a choice the viewer remembers), child pages, **Inline Comments** (highlighted directly inside the page text and linked to their thread), **Footer Comments** (threaded replies), **Attachments**, **Version History**, **Macros Used**, a **View Storage XML** button, **Print / Save as PDF** (pages always use the full window width, like Confluence). Tabs without content (no comments, no attachments) are hidden. Content that Confluence hides until an add-on's script shows it gets a **language switcher** (*Language Filter / Language Area*), a **section filter** (*Filter: Section / Header*) or a **slide navigation** (*Slideshow*), and any other such part can be revealed with **Show hidden parts (N)**. **Page Tree** macros are drawn from the archived pages (same root, depth, sort, search box and expand/collapse buttons as in Confluence). **Section / Column** macros keep their column widths, and the **Refined Toolkit** macros whose add-on scripts do not run offline are finished by the viewer: numbered **UI Steps**, clickable **UI Tabs** and **UI Expand**, coloured **UI Text Box** (info, tip, note, warning…). Macro content sized for Confluence's own page and scripts is fitted to the page by one generic pass, for every macro: a block wider than the page is narrowed (or scrolls sideways when its content cannot wrap, like a wide table), a row of cards wraps onto several lines, a box whose fixed height is too short grows to its content, and an image missing from the archive shows as a one-line box (only an icon for a small image). |
| **A page opened from the search results** | The searched words are **highlighted in the page**; a bar shows the number of matches, **↑ ↓** go from one match to the next (closed *Expand* sections and inactive tabs open by themselves) and **Clear highlighting** removes them. |

The web browser's **Back** and **Forward** buttons work everywhere and return to the place where you were in the page.

### How macros, plugins and diagrams are preserved

Confluence spaces frequently rely on **hundreds of different macros and add-ons**. Rather than re-implementing individual plugins, the tool lets Confluence execute them on the server and combines **eight documented mechanisms** in `confluence_archiver/html_assets.py`, `confluence_archiver/exporter.py` and `confluence_archiver/viewer_assets/app.js` so pages render cleanly and faithfully offline:

1. **Server-side macro rendering with smart `export_view` + `view` merge**: following the [Confluence Data Center REST API](https://docs.atlassian.com/ConfluenceServer/rest/latest/) `ContentBody` representations, Confluence executes every installed server macro (admonitions, panels, *Include Page*, *MultiExcerpt*, *Page Properties Report*, *Children Display*, *Jira Issues* tables, *Status* lozenges, *ScriptRunner* macros…). Because some add-ons do not implement the `EXPORT` XHTML marshaller (emitting empty `[data-macro-name]` containers in `export_view` while `view` is populated) whereas others (like *Jira Issues*) render statically in `export_view`, `merge_export_and_view_html()` merges both representations **macro by macro**. Raw `body.storage` XML is always archived alongside them in `space.json`. Confluence writes this HTML XHTML-style, so an empty element can come out self-closed (`<div class="rwui_item_number"/>`, `<span class="aui-icon"/>`); in HTML the `/` only closes void and SVG/MathML elements ([WHATWG HTML, start tags](https://html.spec.whatwg.org/multipage/syntax.html#start-tags)), so the rest of the page would end up inside the empty element (squeezed *UI Steps*, an empty tip, a *Language Area* swallowed by the previous one). Both the archiver and the viewer (for older archives) write such elements as `<div …></div>`.
2. **Per-page Confluence & plugin CSS harvesting and scoping (`webresource.uris.css` + `styled_view`)**: Confluence only loads an add-on's stylesheets on pages that actually use that add-on. On every exported page, the tool expands `body.export_view.webresource.uris.css`, `body.export_view.webresource.superbatch.uris.css` and `body.view.webresource.uris.css` (plus baseline `body.styled_view` on page 1), downloads each newly discovered stylesheet **once per space**, localizes same-origin fonts/sprites into `assets/css/`, and scopes every CSS selector under `.wiki-content` ([W3C CSS Cascade](https://www.w3.org/TR/css-cascade-4/)) so plugin styles (including [Atlassian User Interface (AUI)](https://aui.atlassian.com/aui/latest/docs/)) apply inside pages without clashing with the viewer chrome.
3. **Deduplicated embedded asset capture (including inline `background-image: url(...)`)**: scans rendered HTML for cross-page attachments, temporary charts (`/download/temp/...`), servlet diagrams (`/plugins/servlet/...`), thumbnails, media tags, `<object>`/`<embed>` downloads and inline `style="background-image: url(...)"` attributes (used by *Aura*, *Refined*, cards and banners). Each same-origin asset is downloaded **once per space** into `assets/`, receives a file extension inferred from its HTTP `Content-Type` (e.g. `image/svg+xml` → `.svg`) for `file://` compatibility, and uses shortened file names to stay well within Windows Explorer's 260-character [`MAX_PATH`](https://learn.microsoft.com/en-us/windows/win32/fileio/maximum-file-path-limitation) limit.
4. **Same-page and cross-page diagram recovery (*Draw.io*, *Gliffy*, *PlantUML*, *Lucidchart*, *Balsamiq*, *Visio*, *Excalidraw*…)**: parses `<ac:structured-macro>` blocks in `body.storage` ([Confluence Storage Format](https://confluence.atlassian.com/doc/confluence-storage-format-790796544.html)) and resolves diagram preview `.png`/`.svg` attachments on the current page **and on cross-referenced pages** (`pageId` / `custContentId` parameters). Whenever a plugin emitted only a JS placeholder container, the static diagram and a download link to its source file are injected automatically. In the viewer, clicking any image or large `<svg>` diagram opens an offline **zoomable fullscreen lightbox**.
5. **Code blocks (`syntaxhighlighter`), Office/PDF embeds & native *Roadmap Planner***:
   - Legacy `<script type="syntaxhighlighter">` blocks emitted by the Confluence [Code Block macro](https://confluence.atlassian.com/doc/macros-139387.html) are converted into safe escaped `<pre>` blocks before sanitization, then enhanced offline with language badges, line numbers, collapse toggle, a **Copy** button and lightweight zero-dependency syntax highlighting.
   - `viewpdf`, `viewdoc`, `viewxls`, `viewppt` and `view-file` macros render as clean local document cards pointing straight to the archived file.
   - Native `roadmap` Planner macros decode their URL-encoded JSON `source` parameter into a static Gantt chart when no server image is present.
6. **Offline reactivation of interactive Confluence & third-party UI macros**:
   - Empty `.client-side-toc-macro` blocks are populated offline directly from the page's headings (honoring `data-headerelements` and `data-numberedoutline`).
   - **Expand** sections (`.expand-container`), [AUI Tabs](https://aui.atlassian.com/aui/latest/docs/) (`.aui-tabs`), **Navitabs / jQuery UI Tabs** (`.ui-tabs`), **Composition Deck/Card** (`.deck`/`.card`) and ARIA tabs (`role="tablist"` — *Aura Tabs*, *Refined*) all switch tabs offline and auto-expand when printing to PDF.
   - Confluence tables (`.confluenceTable`) gain click-to-sort columns and an unobtrusive quick filter on larger / *Table Filter* tables.
   - Read-only `<input type="checkbox">` elements are preserved as `☑` / `☐`, `.inline-comment-marker` spans highlight commented text inside the page and jump to the matching inline comment thread, and external Jira icons inside *Jira Issues* macros degrade cleanly to crisp inline SVG badges.
7. **Macro-by-macro offline rendering, in place, with an audit** (`confluence_archiver/macros.py`): every macro of the storage XML is matched to its container in the rendered HTML (`data-macro-id`, else name + occurrence) and gets a status: *Confluence HTML*, *Rebuilt* (diagram image, document card, roadmap, chart redrawn from its table), *Settings card*, *Layout*, *Empty* or *To check*. Rebuilt output and cards replace the empty container **where the macro was** in the page (only macros without any container go to the end of the page). When a purely browser-side/AJAX macro has no static output, its card shows its parameters and its **rich body converted from [storage format](https://confluence.atlassian.com/doc/confluence-storage-format-790796544.html) to HTML** (tables, lists, images, links, tasks, nested macros), so zero data is silently lost; inline macros get a compact inline chip. Parameters that look like credentials (`password`, `token`, `apiKey`…) are masked in the viewer. The statuses are saved in `space.json`, summarised at the end of the run (macros to check) and shown in the viewer's **Macros** page and in each page's **Macros Used** tab. Supporting a new add-on = one renderer in `macros.RENDERERS` + a fixture in `tests/fixtures/macro_zoo/`.
   - **Charts** (`chart`, Stiltsoft *Chart from Table* `table-chart`, `highcharts`): when Confluence's chart image is not in the page (JavaScript chart, or the short-lived `/download/temp/chart….png` missing), the chart is **redrawn as an inline SVG** (bar, line, area, pie) from the data table of its body, honouring `type`, `title`, `dataOrientation`, `stacked`, `width`/`height` and `dataDisplay` (`confluence_archiver/charts.py`).
   - **Formulas** (LaTeX Math `mathblock`/`mathinline`, MathJax-based apps, `latex-*`): Appfire's server images are archived; TeX that only a browser script would have drawn is converted at export to **MathML** (library `latex2mathml`), which web browsers display natively; TeX the converter does not know (e.g. `\ce{}` chemistry) stays readable in a card.
   - **Data loaded by the browser, fetched at export** (`confluence_archiver/extra_data.py`, read-only `GET`): the events of **Team Calendars** (`calendar` macro, iCalendar export; the `.ics` files are kept in `assets/calendars/`) are listed month by month, and the results of *Table Filter and Charts* **Pivot Table** and **Table Transformer** (`pivot-table`, `table-joiner`, CSV export of the app, version 12.2+) are shown above their source table. A **Page Properties Report**
     (`detailssummary`) that Confluence paginated (`data-total-pages` greater than 1: only its first page is in the page's
     HTML) gets **all its rows** (up to 3,000) through the report's own paging call.
   - **Page Tree** (`pagetree`): Confluence only outputs an empty placeholder that its JavaScript fills. The archiver keeps
     the parameters Confluence resolved (root page, start depth, sort, reverse) and the viewer draws the tree from the
     archived pages, offline, with the search box and expand/collapse buttons when the macro had them; a root page that
     is not in the archive (other space, restricted) is named instead.
   - **Include Page / Excerpt Include**: the body of the included page is in the server HTML; its images and file links
     (`/download/attachments/<other page>/…`) are downloaded with the including page into `assets/`.
   - **User macros and add-ons that hide content with `display:none`** and show it with their own script: the viewer rebuilds the controls of the *Language Filter / Language Area*, *Filter: Section / Header* and *Slideshow* user macros ([charlesvissol/macroconfluence](https://github.com/charlesvissol/macroconfluence)) and, for every other macro, keeps the hidden parts reachable (**Show hidden parts** button; search matches inside them are revealed).
8. **Strict XSS-safe HTML + `<svg>` (with `<foreignObject>`) sanitization**: `OPEN_ARCHIVE.html` enforces a zero-network [Content Security Policy (CSP)](https://developer.mozilla.org/en-US/docs/Web/HTTP/CSP) and rebuilds all page DOM via an allow-list `DOMParser` sanitizer ([OWASP XSS Prevention](https://cheatsheetseries.owasp.org/cheatsheets/Cross_Site_Scripting_Prevention_Cheat_Sheet.html)). Because **Draw.io** and **Mermaid** SVG exports embed formatted node text inside [`<svg><foreignObject>`](https://www.drawio.com/doc/faq/svg-export-text-problems) ([W3C SVG 2](https://svgwg.org/svg2-draft/embedded.html#ForeignObjectElement)), `<foreignObject>` children are recursively sanitized through the same HTML allow-list so diagram text labels render crisply without compromising security.

---

## 6. Load on the Confluence server

Rendering macro-heavy Confluence pages can be CPU-intensive on the server. The same always-on protections as `automatic-jira-archiving` apply:

| Protection | What it means |
|---|---|
| **One request at a time** | Never two requests in flight simultaneously. |
| **At most 2 requests per second** | At least 0.5 s between two requests (`CONFLUENCE_REQUEST_DELAY`), never below 0.2 s. |
| **Adaptive pause** | If Confluence took 4 s to render a heavy macro page, the tool waits at least 4 s before the next request (up to 30 s). |
| **Automatic 429 / 503 back-off** | Honors `Retry-After` and doubles the minimum pause (up to 5 s), recovering gradually after 200 calm requests. |
| **Deduplicated assets** | Shared icons, stylesheets and cross-page included images are downloaded once per space, not once per page. |
| **Extra data only when needed** | Team Calendars events (one `.ics` per calendar and per space) and *Table Filter and Charts* results (one CSV per pivot/transformer macro; switched off at the first failure) are the only extra requests, made only for pages that use these macros, plus the next pages of a **Page Properties Report** that Confluence paginated (one request per page of rows). |
| **One run at a time** | A lock file prevents running two exports simultaneously from the same installation. |

---

## 7. Updating the tool

```
git pull
py install.py
```

---

## 8. Troubleshooting

| Message | What it means / what to do |
|---|---|
| `'py' is not recognized...` | Use `python` instead of `py`. |
| `.venv Python cannot start` | Delete `.venv` and run `py install.py --no-venv`. |
| `CONFIGURATION ERROR: CONFLUENCE_BASE_URL is not set` | Fill in `.env` (created by `py install.py`). |
| `TLS/SSL certificate error` | Ensure `pip-system-certs` is installed, or set `CONFLUENCE_CA_BUNDLE` in `.env`. |
| `HTTP 401 ... authentication failed` | Your PAT is invalid, expired, or Confluence treated the call as anonymous. Create a new PAT in Confluence. |
| `HTTP 403 / 404` on a space | Wrong space key (keys are case-sensitive on some endpoints, e.g. `DOCS`), or the account lacks *View* permission on the space. |
| A space is `INCOMPLETE` | Run the exact same command again to retry only the failed pages. |
| `OPEN_ARCHIVE.html` stays on "Loading the archive…" | Extract the ZIP file first (**Right-click > Extract All…**), then open `OPEN_ARCHIVE.html`. |
| Windows error `0x80010135` (*Path too long*) when extracting the ZIP | Windows Explorer has a 260-character path limit. Extract the ZIP into a shorter folder (for example `C:\Temp\archive`) rather than a deep OneDrive/Documents subfolder. |

---

## 9. Security

- **Token stored locally only** in `.env` (excluded by `.gitignore`), redacted from all logs, never displayed.
- **HTTPS enforced** with full certificate verification.
- **Same-origin credential check**: the token is never sent to any host other than `CONFLUENCE_BASE_URL`. External images inside pages are never fetched.
- **Strictly read-only**: only HTTP `GET` requests are ever issued.
- **Safe offline viewer**: strict [Content-Security-Policy](https://developer.mozilla.org/en-US/docs/Web/HTTP/CSP) (`default-src 'none'`, `connect-src 'none'`, `frame-src 'none'`) plus allow-list DOM sanitization of all HTML and SVG content following the [OWASP XSS Prevention Cheat Sheet](https://cheatsheetseries.owasp.org/cheatsheets/Cross_Site_Scripting_Prevention_Cheat_Sheet.html).

---

## 10. Known limitations

- **Interactive JavaScript macros** (e.g. *Table Filter and Charts* live filter dropdowns, *ConfiForms* submission forms, *Comala* workflow popups): Confluence's proprietary JavaScript does not run in the offline viewer. Underlying static HTML (such as the full data tables inside *Table Filter*) is preserved, and purely dynamic macros fall back to displaying their stored parameters and body.
- **Macros that load their content with AJAX at view time** (e.g. the *Page Workflow* or *Page History* user macros, Jira issues when the export account is not authorised on Jira): the archive keeps what the server rendered (often a placeholder) and their settings; Jira issue tables need the export account to have access to Jira through the application link.
- **Page Tree and reports that point outside the space**: a Page Tree whose root page is in another space, and report or
  list macros (Content by Label, Page Properties Report, Children Display…) are limited to the pages the export account can
  see when the archive is made; a tree whose root is not in the archive shows the name of that root instead.
- **Restricted pages**: pages with View Restrictions excluding the export account are invisible to the API (see section 2).
- **Historical page bodies**: the version history table (version number, author, date, version comment) is archived for every page, together with the full content and attachments of the **current** version. The HTML bodies of superseded historical versions are not downloaded.
- **Drafts and Trash**: unpublished personal drafts and pages in the space trash are not archived.
- **Search**: the offline search finds words and parts of words, ignoring case and accents (`deploie` finds *Déploiement*), but it has no spelling tolerance, synonyms or grammatical forms: a typo (`deploiment`) or another form of the word (`mice` / *mouse*) finds nothing. Accents are ignored for Latin, Greek and Cyrillic letters; the signs that change a letter in other scripts (Japanese, Indic, Thai…) are kept. Archives made with older versions of the tool show search excerpts in lower case without accents.

---

## 11. For maintainers

### Code layout

```
install.py                     Installation: .venv + libraries + .env (stdlib only)
archive_space.py               CLI entry point: archive Confluence spaces
check_connection.py            CLI entry point: connection and per-space permission checks
confluence_archiver/
├── bootstrap.py               Re-starts scripts with .venv Python; keeps double-clicked windows open
├── config.py                  Settings from environment variables / .env
├── confluence_client.py       Read-only REST client (PAT auth, retries, adaptive throttling, downloads)
├── html_assets.py             CSS harvesting/scoping, embedded asset collector, storage macro parser
├── macros.py                  Per-macro offline rendering in place + audit; renderer registry; storage XML -> HTML
├── charts.py                  SVG charts redrawn from a chart macro's data table
├── extra_data.py              Data some macros load in the browser, fetched at export (calendars, pivot results)
├── exporter.py                Resumable space metadata + page/blog/comment/version/attachment exporter
├── packager.py                Streams space.json, writes manifest.json, README.txt and verified ZIP
├── viewer.py                  Builds the offline viewer and its caLoad() data scripts
├── viewer_assets/             OPEN_ARCHIVE.html, app.js (plain JS, no library), app.css,
│                              search.js (accent folding, ranking, excerpts: pure functions)
├── logging_setup.py           Console + file logs with token redaction
└── utils.py                   Safe filenames, SHA-256 hashing, atomic writes, single-instance lock
docs/ARCHIVE_FORMAT.md         Specification of space.json, manifest.json and viewer data files
tests/test_archiver.py         Unit tests + end-to-end archive run against a mock Confluence server
tests/test_viewer.py           Viewer data files (search text, index, build) + runs the JavaScript tests
tests/js/search.test.js        Unit tests of viewer_assets/search.js (Node.js built-in test runner)
tests/test_macro_rendering.py  "Macro zoo": realistic storage/export_view/view fixtures of many add-ons
tests/fixtures/macro_zoo/      The fixtures, and build_demo.py to open them in the viewer for a visual check
tests/test_charts.py, tests/test_extra_data.py  Charts redrawn from tables; calendar/CSV data fetched at export
```

### Confluence REST endpoints used (all read-only `GET`)

Based on the [Confluence Server/Data Center REST API Reference](https://docs.atlassian.com/ConfluenceServer/rest/latest/) and [REST API Examples](https://developer.atlassian.com/server/confluence/confluence-rest-api-examples/):

- Server & user checks: `/rest/api/server-information` (fallbacks: `/rest/applinks/1.0/manifest`, `/status`), `/rest/api/user/current`, `/rest/api/user/memberof`.
- Space metadata & counts: `/rest/api/space/{key}` (`expand=description.plain,description.view,homepage,metadata.labels,permissions`), `/rest/api/space/{key}/property`, `/rest/api/content/search` (CQL `totalSize`).
- Content & children: `/rest/api/content` (paginated inventory), `/rest/api/content/{id}` (`expand=body.storage,body.export_view,body.view,body.export_view.webresource.uris.css,body.export_view.webresource.superbatch.uris.css,body.view.webresource.uris.css,version,history,ancestors,metadata.labels,metadata.properties,restrictions...,extensions`, plus `body.styled_view` once per space), `/rest/api/content/{id}/child/attachment` (including cross-page diagram sources), `/rest/api/content/{id}/child/comment` (`depth=all`, `location=inline,footer,resolved`), `/rest/experimental/content/{id}/version` (fallback: `/rest/api/content/{id}/version`).
- Binary/asset downloads (same-origin only): `/download/attachments/...`, `/download/thumbnails/...`, `/download/temp/...`, `/plugins/servlet/...`, `/s/...`.
- Macro data loaded by the browser (only for pages using these macros): `/rest/calendar-services/1.0/calendar/export/subcalendar/{id}.ics` (Team Calendars), `/rest/table-filter/1.0/service/export/csv` (Table Filter and Charts), `/rest/masterdetail/1.0/detailssummary/lines` (next pages of a Page Properties Report).

### Bibliography, technical standards & related open-source tools

This design stands on official vendor specifications, W3C/MDN/OWASP web standards, and established patterns from open-source Confluence exporters:

| Area | Reference | How it is applied here |
|---|---|---|
| Confluence REST API & WebResources | [Confluence Server/DC REST API Reference](https://docs.atlassian.com/ConfluenceServer/rest/latest/) · [REST API Examples](https://developer.atlassian.com/server/confluence/confluence-rest-api-examples/) | `body.export_view` / `body.view` / `body.styled_view` / `body.storage` representations, per-page `webresource.uris.css` & `webresource.superbatch.uris.css` expansions, `start`/`limit`/`_links.next` pagination, inline & resolved comment queries, version history. |
| Macro & XHTML syntax | [Confluence Storage Format](https://confluence.atlassian.com/doc/confluence-storage-format-790796544.html) | Parsing `<ac:structured-macro>`, `<ac:parameter>`, `<ac:plain-text-body>`, `<ri:attachment>` and `<ri:page>` for macro catalog, same/cross-page diagram recovery, Office/PDF cards, Roadmap JSON decoding, and dynamic macro fallbacks. |
| Built-in Confluence Macros | [Atlassian Confluence Macros Reference](https://confluence.atlassian.com/doc/macros-139387.html) | Handling Code Block (`syntaxhighlighter`), client-side Table of Contents (`.client-side-toc-macro`), Expand, Panel, Roadmap Planner (`source` JSON), View File (`viewpdf`/`viewdoc`/`viewxls`/`viewppt`) and Jira Issues macros. |
| Macro UI & AUI classes | [Atlassian User Interface (AUI) Docs](https://aui.atlassian.com/aui/latest/docs/) | Styling and offline interactivity for standard Confluence/add-on markup (`aui-message`, `aui-lozenge`, `aui-tabs`, `expand-container`, plus `.ui-tabs`, `.deck`/`.card` and ARIA `role="tablist"`). |
| SVG diagrams & `<foreignObject>` | [draw.io FAQ – SVG Export Text Problems](https://www.drawio.com/doc/faq/svg-export-text-problems) · [W3C SVG 2 `<foreignObject>`](https://svgwg.org/svg2-draft/embedded.html#ForeignObjectElement) | Explains why draw.io and Mermaid SVGs store formatted node labels inside `<foreignObject>` HTML subtrees, guiding our recursive SVG→HTML allow-list sanitization. |
| CSS Scoping & Cascade | [W3C CSS Cascading and Inheritance Level 4](https://www.w3.org/TR/css-cascade-4/) | Scoping harvested Confluence/plugin stylesheets under `.wiki-content` and sanitizing inline `style="background-image: url(...)"` so plugin rules never break viewer layout. |
| Offline `file://` viewer & `<script defer>` | [MDN – CORS request not HTTP (`file://`)](https://developer.mozilla.org/en-US/docs/Web/HTTP/CORS/Errors/CORSRequestNotHttp) · [MDN – `<script defer>`](https://developer.mozilla.org/en-US/docs/Web/HTML/Element/script#defer) | Explains why local archives load `caLoad(...)` `.js` scripts instead of `fetch()` on `.json`, and why `app.js` waits for `DOMContentLoaded` when `readyState` is already `"interactive"`. |
| Viewer security & sanitization | [MDN – Content Security Policy (CSP)](https://developer.mozilla.org/en-US/docs/Web/HTTP/CSP) · [MDN – `DOMParser`](https://developer.mozilla.org/en-US/docs/Web/API/DOMParser) · [OWASP XSS Prevention Cheat Sheet](https://cheatsheetseries.owasp.org/cheatsheets/Cross_Site_Scripting_Prevention_Cheat_Sheet.html) | Zero-network CSP in `OPEN_ARCHIVE.html` and allow-list DOM reconstruction for HTML, `<svg>`, `<foreignObject>` and local-only CSS URLs. |
| Offline search & suggestions | [Unicode UAX #15 – Normalization Forms (NFKD)](https://unicode.org/reports/tr15/) · [WAI-ARIA Authoring Practices – Combobox pattern](https://www.w3.org/WAI/ARIA/apg/patterns/combobox/) · [MDN – `<mark>`](https://developer.mozilla.org/en-US/docs/Web/HTML/Element/mark) | Accent- and case-insensitive matching by NFKD decomposition + removal of combining marks (plus `œ`→`oe`, `ß`→`ss`, typographic apostrophes…), with a character map so that excerpts and highlights are cut from the original text; top-bar suggestions follow the combobox/listbox pattern (`aria-activedescendant`, focus kept in the input); matches are wrapped in `<mark>` elements built with the DOM (never `innerHTML`). |
| Windows ZIP extraction paths | [Microsoft Learn – Maximum File Path Limitation (`MAX_PATH`)](https://learn.microsoft.com/en-us/windows/win32/fileio/maximum-file-path-limitation) | Explains Windows Explorer's 260-character limit (`0x80010135`), motivating capped filenames in `attachments/` (55 chars) and `assets/` (32 chars + 12-char SHA-256 prefix). |

Related open-source tools in the ecosystem (and how this project differs):

- **[siemens/confluence-dumper](https://github.com/siemens/confluence-dumper)**: pioneer Python tool dumping Confluence spaces to offline HTML with local attachments and link rewriting. `automatic-confluence-archiving` extends that model with adaptive server protection, per-page resume, per-page `webresource` plugin CSS harvesting, `export_view`+`view` macro merging, cross-page diagram recovery, a full-text searchable SPA viewer with lightbox zoom, and SHA-256 manifests.
- **[adriandarian/confluence-export](https://github.com/adriandarian/confluence-export)** & **[dernorberto/confluenceDumpWithPython](https://github.com/dernorberto/confluenceDumpWithPython)**: CLI exporters targeting HTML/Markdown/PDF/reST; optimized for fast exports rather than gentle long-term archival of large Data Center instances with `space.json` + SHA-256 integrity verification.
- **[Spenhouet/confluence-markdown-exporter](https://github.com/Spenhouet/confluence-markdown-exporter)**: exports spaces to Markdown (ideal for migrating to Git/Obsidian, whereas Markdown drops complex Confluence layouts and plugin macros preserved here).
- **Confluence built-in HTML space export** (*Space Tools > Content Tools > Export > HTML*): runs manually per space as Space Admin in a single heavy server-side job without throttling, `space.json`, structured inline comments, full-text search, or SHA-256 fingerprints.

### Quality checks

```
.venv\Scripts\python.exe -m pip install ruff pytest
.venv\Scripts\python.exe -m ruff check .
.venv\Scripts\python.exe -m pytest
```

The tests also run with the standard library only: `.venv\Scripts\python.exe -m unittest discover -s tests`.
The JavaScript tests of the viewer search (`tests/js/`) need [Node.js](https://nodejs.org/) 18 or newer: they run
inside the Python suite when `node` is installed (skipped otherwise), or directly with `node --test tests/js/`.

When changing the viewer, also check it by hand in a web browser on a real archive (wide window, narrow window,
search, a page opened from the search results, Back / Forward): see the list of features in section 5.
