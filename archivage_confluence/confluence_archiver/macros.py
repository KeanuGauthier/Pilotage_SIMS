"""Offline rendering of Confluence macros, macro by macro, with an audit of the result.

A Confluence page can hold dozens or hundreds of macros from many add-ons. Confluence renders
most of them on the server (``body.export_view`` / ``body.view``) and the archive keeps that HTML.
Some add-ons only leave an empty container that their JavaScript fills in the web browser; that
JavaScript cannot run in the offline viewer.

For every macro of the page's storage XML, :func:`render_macros_in_html`:

1. finds its container in the rendered HTML (``data-macro-id``, else macro name + occurrence);
2. decides how the macro will be shown offline (see :data:`STATUSES`);
3. writes the rebuilt HTML **in place** of the empty container, so the page layout is kept
   (only macros without any container in the HTML are added at the end of the page);
4. appends one entry per macro to *report* (``space.json`` > ``macro_rendering``, viewer "Macros").

Supporting a new add-on means adding a :class:`MacroRenderer` to :data:`RENDERERS` and a fixture
test with its real ``storage`` / ``export_view`` markup.
"""

from __future__ import annotations

import html
import re
from collections import Counter
from collections.abc import Callable
from dataclasses import dataclass, field
from html.parser import HTMLParser
from typing import Any
from urllib.parse import parse_qs, unquote, urlparse

from .charts import CHART_TYPES, chart_data, render_chart_svg, tables_from_html
from .html_assets import (
    DIAGRAM_MACRO_NAMES,
    DOCUMENT_VIEWER_MACROS,
    STRUCTURAL_MACROS,
    MacroInfo,
    _find_diagram_preview,
    _find_document_attachment,
    _MacroBlockParser,
    _MacroHtmlBlock,
    _render_document_card,
    _render_roadmap_html,
    _VisibleCheckParser,
    normalize_rendered_html,
)

#: How a macro is shown in the offline viewer.
STATUSES = {
    "server": "Static HTML rendered by Confluence (export view)",
    "view": "Static HTML rendered by Confluence (web view, used because the export view was empty)",
    "rebuilt": "Rebuilt by the archiver from the macro's data (diagram image, document card, chart...)",
    "fallback": "No static output: the macro's parameters and text are shown in a card",
    "empty": "No static output and nothing to show (no parameters, no body)",
    "structural": "Layout or navigation macro without output of its own",
    "unlocated": "Not found as such in the rendered HTML (often rendered inline without a marker): check visually",
}

#: Statuses that deserve a look by the person archiving (shown in the run summary and the viewer).
ATTENTION_STATUSES = ("fallback", "empty", "unlocated")


@dataclass
class RenderContext:
    """What renderers may use: attachments, what the page already shows, data fetched at export."""

    attachments: list[dict[str, Any]]
    extra_attachments: dict[str, list[dict[str, Any]]]
    notes: list[str]
    image_sources: str = ""          # decoded, lower-case image URLs of the rendered page
    link_hrefs: str = ""             # decoded, lower-case link URLs of the rendered page
    extra_data: dict[str, Any] = field(default_factory=dict)
    content_id: str = ""            # page being rendered (links to its attachments)
    space_key: str = ""             # space of the page (links to other pages)
    occurrence: int = 0             # index of the macro among the macros of the same name on the page
    block: _MacroHtmlBlock | None = None  # container of the macro being rendered (None: not located)


@dataclass(frozen=True)
class MacroRenderer:
    """Static offline rendering of one family of macros.

    *render* returns the HTML that replaces the macro's empty (or JavaScript-only) container, or
    ``None`` when it has nothing better than the generic fallback card. *server_output_ok* tells
    whether what Confluence rendered is already good offline (default: the container has visible
    content); when it returns False the renderer runs even if the container is not empty (e.g. a
    "Loading diagram..." placeholder).
    """

    label: str
    names: frozenset[str]
    render: Callable[[MacroInfo, RenderContext], str | None]
    server_output_ok: Callable[[MacroInfo, RenderContext, _MacroHtmlBlock | None], bool] | None = None
    matches: Callable[[MacroInfo], bool] | None = None
    #: Insert the rebuilt HTML before what the server rendered (e.g. a chart above its source table).
    keep_server_output: bool = False


# ------------------------------------------------------------------ renderers
def _diagram_render(macro: MacroInfo, ctx: RenderContext) -> str | None:
    preview, source = _find_diagram_preview(macro, ctx.attachments, ctx.extra_attachments)
    preview_path = str(((preview or {}).get("archive") or {}).get("path") or "")
    if not preview or not preview_path:
        return None
    preview_title = str(preview.get("title") or preview.get("filename") or "")
    caption = html.escape(
        macro.params.get("diagramDisplayName") or macro.params.get("diagramName") or macro.params.get("name")
        or preview_title
    )
    source_link = ""
    if source and (source.get("archive") or {}).get("path"):
        src_path = html.escape(str(source["archive"]["path"]))
        src_name = html.escape(str(source.get("title") or source.get("filename") or "source"))
        source_link = f' &middot; <a href="{src_path}">Download diagram source ({src_name})</a>'
    return (
        '<figure class="cf-diagram-fallback">'
        f'<img src="{html.escape(preview_path)}" alt="{caption}">'
        f'<figcaption>Diagram ({html.escape(macro.name)}): <strong>{caption}</strong>{source_link}</figcaption>'
        "</figure>"
    )


def _diagram_ok(macro: MacroInfo, ctx: RenderContext, block: _MacroHtmlBlock | None) -> bool:
    if block is not None and re.search(r"<(img|svg)\b", block.raw_html, re.IGNORECASE):
        return True
    preview, _ = _find_diagram_preview(macro, ctx.attachments, ctx.extra_attachments)
    title = str((preview or {}).get("title") or (preview or {}).get("filename") or "").lower()
    return bool(title) and title in ctx.image_sources


def _document_render(macro: MacroInfo, ctx: RenderContext) -> str | None:
    doc = _find_document_attachment(macro, ctx.attachments)
    return _render_document_card(macro, doc) if doc else None


def _document_ok(macro: MacroInfo, ctx: RenderContext, block: _MacroHtmlBlock | None) -> bool:
    doc = _find_document_attachment(macro, ctx.attachments)
    name = str((doc or {}).get("filename") or (doc or {}).get("title") or "").lower()
    if not name:
        return block is not None and block.has_content
    return name in ctx.link_hrefs or name in ctx.image_sources


def _roadmap_render(macro: MacroInfo, ctx: RenderContext) -> str | None:
    return _render_roadmap_html(macro)


def _roadmap_ok(macro: MacroInfo, ctx: RenderContext, block: _MacroHtmlBlock | None) -> bool:
    return block is not None and bool(re.search(r"<img\b", block.raw_html, re.IGNORECASE))


def _param(macro: MacroInfo, *names: str) -> str:
    """Value of the first of *names* found among the parameters (case-insensitive)."""
    lowered = {k.lower(): v for k, v in macro.params.items()}
    for name in names:
        if lowered.get(name.lower()):
            return lowered[name.lower()].strip()
    return ""


def _chart_type(macro: MacroInfo) -> str:
    declared = _param(macro, "type", "chartType", "chart-type", "chart")
    if declared:
        return declared
    for value in macro.params.values():  # undocumented parameter names (e.g. Chart from Table)
        if value.strip().lower().replace("-", "") in CHART_TYPES:
            return value.strip()
    return "bar"


def _chart_ok(macro: MacroInfo, ctx: RenderContext, block: _MacroHtmlBlock | None) -> bool:
    if block is not None:
        return bool(re.search(r"<(img|svg)\b", block.raw_html, re.IGNORECASE))
    # No marked container: Confluence's chart images are <img src=".../download/temp/chart...">
    return macro.name == "chart" and ctx.image_sources.count("/download/temp/chart") > ctx.occurrence


def _chart_render(macro: MacroInfo, ctx: RenderContext) -> str | None:
    source = storage_to_html(macro.rich_body_storage, ctx.content_id, ctx.space_key)
    tables = tables_from_html(source)
    if not tables:
        return None
    wanted = _param(macro, "tables")
    table = tables[0]
    if wanted.split(",")[0].strip().isdigit():
        number = int(wanted.split(",")[0].strip())
        table = tables[number - 1] if 0 < number <= len(tables) else tables[0]
    vertical = _param(macro, "dataOrientation").lower() == "vertical"
    data = chart_data(table, vertical)
    if data is None:
        return None
    kind = _chart_type(macro)
    width = _param(macro, "width")
    height = _param(macro, "height")
    svg = render_chart_svg(
        data[0], data[1], kind,
        title=_param(macro, "title"),
        width=int(width) if width.isdigit() else 640,
        height=int(height) if height.isdigit() else 360,
        stacked=_param(macro, "stacked").lower() == "true",
    )
    subtitle = _param(macro, "subTitle")
    caption = (f'<figcaption>{html.escape(subtitle) + " &middot; " if subtitle else ""}'
               f"Chart ({html.escape(kind)}) redrawn by the archive from the data table of the page."
               "</figcaption>")
    figure = f'<figure class="cf-chart" data-chart-type="{html.escape(kind.lower())}">{svg}{caption}</figure>'
    display = _param(macro, "dataDisplay").lower()
    if macro.name == "chart" and display in ("true", "after"):
        return figure + source
    if macro.name == "chart" and display == "before":
        return source + figure
    return figure


# Math: LaTeX formulas of the LaTeX / MathJax apps (Appfire "LaTeX Math" renders a PNG on the server,
# MathJax-based apps only leave the TeX source for their JavaScript). Converted to MathML, which web
# browsers display natively (Chrome/Edge 109+, Firefox, Safari), with the latex2mathml library.
MATH_MACROS = {
    "mathblock", "mathinline", "latex", "latex-block", "latex-inline", "latex-formatting", "latex-math",
    "mathjax", "mathjax-block-macro", "mathjax-inline-macro", "math", "math-block", "math-inline", "katex",
    "eazy-math", "easy-math", "mathematics", "formula",
}
_TEX_PARAMS = ("body", "equation", "formula", "latex", "tex", "math", "expression")
_TEX_DELIMITERS = re.compile(r"^\s*(?:\$\$(.*)\$\$|\\\[(.*)\\\]|\\\((.*)\\\)|\$(.*)\$)\s*$", re.DOTALL)
_INLINE_MATH_MACROS = {"mathinline", "latex-inline", "math-inline", "mathjax-inline-macro"}


def _tex_source(macro: MacroInfo) -> str:
    tex = macro.plain_body or _param(macro, *_TEX_PARAMS)
    match = _TEX_DELIMITERS.match(tex or "")
    if match:
        tex = next(group for group in match.groups() if group is not None)
    return (tex or "").strip()


def _math_ok(macro: MacroInfo, ctx: RenderContext, block: _MacroHtmlBlock | None) -> bool:
    # A server image (LaTeX Math PNG) or MathML/SVG already in the page; raw TeX text is not enough.
    if block is not None:
        return bool(re.search(r"<(img|math|svg)\b", block.raw_html, re.IGNORECASE))
    return "latexmath" in ctx.image_sources or "/plugins/servlet/latex" in ctx.image_sources


def _math_render(macro: MacroInfo, ctx: RenderContext) -> str | None:
    tex = _tex_source(macro)
    if not tex:
        return None
    try:
        from latex2mathml.converter import convert  # optional dependency (requirements.txt)
    except ImportError:
        return None
    inline = macro.name in _INLINE_MATH_MACROS
    try:
        mathml = convert(tex, display="inline" if inline else "block")
    except Exception:  # noqa: BLE001 - any TeX the library cannot read: keep the source card instead
        return None
    if re.search(r"<mi>\\[A-Za-z]", mathml):  # unknown command left as text (e.g. \ce of mhchem)
        return None
    if inline:
        return f'<span class="cf-math" title="{html.escape(tex)}">{mathml}</span>'
    return f'<div class="cf-math cf-math-block" title="{html.escape(tex)}">{mathml}</div>'


# Team Calendars: events exported at archive time (extra_data.py), listed month by month.
_MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October",
           "November", "December"]


def _calendar_render(macro: MacroInfo, ctx: RenderContext) -> str | None:
    calendars = ctx.extra_data.get("calendars") or {}
    wanted = [cid.strip() for cid in (macro.params.get("id") or "").split(",") if cid.strip() in calendars]
    if not wanted:
        return None
    events = []
    for cid in wanted:
        for event in calendars[cid].get("events") or []:
            events.append((cid, event))
    events.sort(key=lambda item: ((item[1].get("dtstart") or {}).get("date", ""),
                                  (item[1].get("dtstart") or {}).get("time", "")))
    names = [calendars[cid].get("name") or cid for cid in wanted]
    downloads = " &middot; ".join(
        f'<a href="{html.escape(calendars[cid]["path"])}">{html.escape(calendars[cid].get("name") or cid)} (.ics)</a>'
        for cid in wanted if calendars[cid].get("path")
    )
    title = html.escape(", ".join(names))
    parts = [f'<div class="cf-calendar"><div class="cf-calendar-header"><strong>{title}</strong>'
             f'<span class="cf-calendar-meta">{len(events)} event(s) exported with the archive'
             f'{" &middot; " + downloads if downloads else ""}</span></div>']
    if not events:
        parts.append("<p>No event.</p>")
    month = None
    for cid, event in events:
        start = event.get("dtstart") or {}
        date = start.get("date", "")
        if date[:7] != month:
            if month is not None:
                parts.append("</tbody></table></div>")
            month = date[:7]
            label = f"{_MONTHS[int(month[5:7]) - 1]} {month[:4]}" if re.fullmatch(r"\d{4}-\d{2}", month) else month
            parts.append(f'<h4 class="cf-calendar-month">{html.escape(label)}</h4><div class="table-wrap">'
                         '<table class="confluenceTable"><tbody>')
        end = event.get("dtend") or {}
        when = date + (f" {start['time']}" if start.get("time") else "")
        if end.get("date") and (end.get("date") != date or end.get("time")):
            when += f" – {end['date'] if end.get('date') != date else ''} {end.get('time', '')}".rstrip()
        details = [html.escape(event.get("summary") or "(no title)")]
        if event.get("repeat"):
            details.append(f'<span class="cf-calendar-repeat">↻ {html.escape(event["repeat"])}</span>')
        if event.get("location"):
            details.append(f'<span class="cf-calendar-meta">{html.escape(event["location"])}</span>')
        calendar_name = html.escape(calendars[cid].get("name") or "") if len(wanted) > 1 else ""
        parts.append(f'<tr><td class="nowrap">{html.escape(when)}</td><td>{" ".join(details)}</td>'
                     f'{"<td>" + calendar_name + "</td>" if calendar_name else ""}</tr>')
    if month is not None:
        parts.append("</tbody></table></div>")
    parts.append("</div>")
    return "".join(parts)


def _calendar_ok(macro: MacroInfo, ctx: RenderContext, block: _MacroHtmlBlock | None) -> bool:
    return False  # the server HTML of a Team Calendar is only a loading placeholder


# Table Filter and Charts (pivot table, Table Transformer): result table exported at archive time.
def _table_csv_render(macro: MacroInfo, ctx: RenderContext) -> str | None:
    rows = (ctx.extra_data.get("table_csv") or {}).get(macro.macro_id or f"{macro.name}#{ctx.occurrence}")
    if not rows:
        return None
    head = "".join(f"<th>{html.escape(cell)}</th>" for cell in rows[0])
    body = "".join("<tr>" + "".join(f"<td>{html.escape(cell)}</td>" for cell in row) + "</tr>" for row in rows[1:])
    return (f'<div class="cf-computed-table"><div class="table-wrap"><table class="confluenceTable"><thead><tr>{head}'
            f"</tr></thead><tbody>{body}</tbody></table></div><p class=\"cf-computed-note\">Result computed by "
            "Table Filter and Charts, exported with the archive. The source table follows.</p></div>")


def _table_csv_ok(macro: MacroInfo, ctx: RenderContext, block: _MacroHtmlBlock | None) -> bool:
    key = macro.macro_id or f"{macro.name}#{ctx.occurrence}"
    if (ctx.extra_data.get("table_csv") or {}).get(key):
        return False  # the computed result was exported: show it (above the server's source table)
    return block is not None and block.has_content  # no export: as for any macro


# Page Tree: an empty placeholder filled by JavaScript in Confluence. The parameters the server already
# resolved (root page id, depth, sort) are kept; the viewer draws the tree from the archived pages.
_INPUT_TAG_RE = re.compile(r"<input\b[^>]*>", re.IGNORECASE)
_ATTR_RE = re.compile(r"""\b(name|value)\s*=\s*("[^"]*"|'[^']*')""", re.IGNORECASE)


def _hidden_inputs(markup: str) -> dict[str, str]:
    values: dict[str, str] = {}
    for tag in _INPUT_TAG_RE.findall(markup or ""):
        attrs = {k.lower(): html.unescape(v[1:-1]) for k, v in _ATTR_RE.findall(tag)}
        if attrs.get("name"):
            values.setdefault(attrs["name"], attrs.get("value", ""))
    return values


def _pagetree_ok(macro: MacroInfo, ctx: RenderContext, block: _MacroHtmlBlock | None) -> bool:
    # A tree already rendered as a list of links (rare: some exports); the usual output is an empty placeholder.
    return block is not None and bool(re.search(r"<li\b[^>]*>\s*(<[^>]+>\s*)*<a\b", block.raw_html, re.IGNORECASE))


def _pagetree_render(macro: MacroInfo, ctx: RenderContext) -> str | None:
    if ctx.block is None:
        return None  # placeholder without marker: the viewer finds it by its class (plugin_pagetree)
    inputs = _hidden_inputs(ctx.block.raw_html)
    request = parse_qs(urlparse(inputs.get("treeRequestId", "")).query)
    root = inputs.get("rootPageId") or _param(macro, "root") or "@home"
    attrs = {
        "root": root,
        "sort": _param(macro, "sort") or (request.get("sort") or ["position"])[0],
        "reverse": _param(macro, "reverse") or (request.get("reverse") or ["false"])[0],
        "depth": inputs.get("startDepth") or _param(macro, "startDepth") or "1",
        "search": _param(macro, "searchBox") or "false",
        "buttons": _param(macro, "expandCollapseAll") or "false",
    }
    data = " ".join(f'data-pagetree-{k}="{html.escape(v)}"' for k, v in attrs.items())
    return f'<div class="cf-pagetree" {data}><p class="cf-pagetree-note">Page tree</p></div>'


# Page Properties Report: Confluence renders only the first page of rows; every row is fetched at export.
def _report_ok(macro: MacroInfo, ctx: RenderContext, block: _MacroHtmlBlock | None) -> bool:
    if (ctx.extra_data.get("report_lines") or {}).get(macro.macro_id or f"{macro.name}#{ctx.occurrence}"):
        return False
    return block is not None and block.has_content


def _report_render(macro: MacroInfo, ctx: RenderContext) -> str | None:
    report = (ctx.extra_data.get("report_lines") or {}).get(macro.macro_id or f"{macro.name}#{ctx.occurrence}")
    if not report or ctx.block is None:
        return None
    head = "".join(f"<th>{html.escape(h)}</th>" for h in [report["first"], *report["headings"]])
    rows = []
    for line in report["lines"]:
        link = html.escape(str(line.get("relativeLink") or ""))
        title = html.escape(str(line.get("title") or ""))
        cells = "".join(f"<td>{cell}</td>" for cell in line.get("details") or [])  # server HTML (viewer sanitizes)
        rows.append(f'<tr><td class="title"><a href="{link}">{title}</a></td>{cells}</tr>')
    return (f'<div class="table-wrap"><table class="aui metadata-summary-macro confluenceTable"><thead><tr>{head}'
            f'</tr></thead><tbody>{"".join(rows)}</tbody></table></div><p class="cf-computed-note">'
            f"All {len(report['lines'])} rows of the report, exported with the archive.</p>")


RENDERERS: list[MacroRenderer] = [
    MacroRenderer(
        "diagram preview image",
        frozenset(DIAGRAM_MACRO_NAMES),
        _diagram_render,
        _diagram_ok,
        matches=lambda m: "diagramName" in m.params,
    ),
    MacroRenderer("document card", frozenset(DOCUMENT_VIEWER_MACROS), _document_render, _document_ok),
    MacroRenderer("roadmap chart", frozenset({"roadmap"}), _roadmap_render, _roadmap_ok),
    MacroRenderer(
        "chart redrawn from its table",
        frozenset({"chart", "table-chart", "chart-from-table", "highcharts", "highchart"}),
        _chart_render,
        _chart_ok,
        keep_server_output=True,
    ),
    MacroRenderer(
        "formula converted to MathML",
        frozenset(MATH_MACROS),
        _math_render,
        _math_ok,
        matches=lambda m: ("latex" in m.name or "mathjax" in m.name) and bool(_tex_source(m)),
    ),
    MacroRenderer("calendar events exported", frozenset({"calendar", "team-calendar", "teamcalendar"}),
                  _calendar_render, _calendar_ok),
    MacroRenderer("page tree drawn from the archived pages", frozenset({"pagetree"}), _pagetree_render, _pagetree_ok),
    MacroRenderer("all report rows exported", frozenset({"detailssummary"}), _report_render, _report_ok),
    MacroRenderer("table computed by Table Filter and Charts",
                  frozenset({"pivot-table", "table-joiner", "table-transformer"}),
                  _table_csv_render, _table_csv_ok, keep_server_output=True),
]


def renderer_for(macro: MacroInfo) -> MacroRenderer | None:
    for renderer in RENDERERS:
        if macro.name in renderer.names or (renderer.matches is not None and renderer.matches(macro)):
            return renderer
    return None


# ------------------------------------------------- storage XML -> static HTML
class _StorageToHtml(HTMLParser):
    """Convert a fragment of Confluence storage XML (e.g. a macro's rich-text body) to plain HTML.

    Standard HTML tags are kept as they are (the viewer sanitizes them anyway); Confluence elements
    become their usual HTML rendering: ``ac:image`` -> ``<img>``, ``ac:link`` -> ``<a>`` (to the
    page, attachment or user), ``ac:task-list`` -> task list, ``ac:emoticon`` -> emoticon image,
    nested macros -> their body (plain-text bodies as ``<pre>``, ``status`` as a lozenge).
    Links and images use Confluence URLs (``/display/SPACE/Title``, ``/download/attachments/ID/file``)
    that the viewer resolves to the archived pages and files.
    """

    _VOID = frozenset({"br", "hr", "img", "col", "wbr", "input", "area", "source"})

    def __init__(self, content_id: str, space_key: str) -> None:
        super().__init__(convert_charrefs=True)
        self.content_id = content_id
        self.space_key = space_key
        self.out: list[list[str]] = [[]]
        self.frames: list[dict[str, Any]] = []  # Confluence elements being read
        self.skip = 0                            # depth inside content that is not shown (parameters...)

    # helpers
    def _emit(self, text: str) -> None:
        self.out[-1].append(text)

    def _frame(self, kind: str) -> dict[str, Any] | None:
        for frame in reversed(self.frames):
            if frame["kind"] == kind:
                return frame
        return None

    def _attachment_url(self, filename: str, page_title: str = "") -> str:
        if page_title:  # attachment of another page: the viewer cannot resolve it, keep a readable link
            return f"/display/{self.space_key}/{page_title}"
        return f"/download/attachments/{self.content_id}/{filename}"

    # parser callbacks
    def handle_starttag(self, tag: str, attrs: list[tuple[str, str | None]]) -> None:
        t = tag.lower()
        a = {k.lower(): (v or "") for k, v in attrs}
        if self.skip:
            if t in ("ac:parameter", "ac:task-id", "ac:placeholder"):
                self.skip += 1
            return
        if t in ("ac:parameter", "ac:task-id", "ac:placeholder"):
            macro = self._frame("macro")
            if t == "ac:parameter" and macro is not None and macro is self.frames[-1]:
                macro["param"] = a.get("ac:name", "")
                macro["param_text"] = []
            self.skip = 1
            return
        if t in ("ac:structured-macro", "ac:macro"):
            self.frames.append({"kind": "macro", "name": a.get("ac:name", "").lower(), "params": {}, "plain": None})
            self.out.append([])
        elif t == "ac:plain-text-body":
            macro = self._frame("macro")
            if macro is not None:
                macro["plain"] = []
        elif t == "ac:image":
            self.frames.append({"kind": "image", "src": "", "alt": a.get("ac:alt", ""),
                                "width": a.get("ac:width", "")})
        elif t == "ac:link":
            self.frames.append({"kind": "link", "href": "", "label": "", "anchor": a.get("ac:anchor", "")})
            self.out.append([])
        elif t in ("ac:plain-text-link-body", "ac:link-body"):
            pass
        elif t == "ri:attachment":
            target = self.frames[-1] if self.frames else None
            if target is not None and target["kind"] in ("image", "link"):
                url = self._attachment_url(a.get("ri:filename", ""))
                target["src" if target["kind"] == "image" else "href"] = url
                if target["kind"] == "link":
                    target["label"] = target["label"] or a.get("ri:filename", "")
        elif t == "ri:url":
            target = self.frames[-1] if self.frames else None
            if target is not None and target["kind"] == "image":
                target["src"] = a.get("ri:value", "")
        elif t in ("ri:page", "ri:blog-post"):
            target = self.frames[-1] if self.frames else None
            if target is not None and target["kind"] == "link":
                space = a.get("ri:space-key") or self.space_key
                title = a.get("ri:content-title", "")
                target["href"] = f"/display/{space}/{title.replace(' ', '+')}"
                target["label"] = target["label"] or title
        elif t == "ri:user":
            target = self.frames[-1] if self.frames else None
            if target is not None and target["kind"] == "link":
                target["user"] = a.get("ri:username") or a.get("ri:userkey") or "user"
        elif t == "ac:emoticon":
            name = a.get("ac:name", "")
            self._emit(f'<img class="emoticon" src="/images/icons/emoticons/{html.escape(name)}.svg" '
                       f'alt="{html.escape(name)}">')
        elif t == "ac:task-list":
            self._emit('<ul class="inline-task-list">')
        elif t == "ac:task":
            self.frames.append({"kind": "task", "status": ""})
            self.out.append([])
        elif t == "ac:task-status":
            self.frames.append({"kind": "task-status"})
        elif t.startswith(("ac:", "ri:", "at:")):
            pass  # other Confluence elements: keep their content only
        else:
            attributes = "".join(f' {html.escape(k)}="{html.escape(v)}"' for k, v in a.items())
            self._emit(f"<{t}{attributes}>")

    def handle_startendtag(self, tag: str, attrs: list[tuple[str, str | None]]) -> None:
        t = tag.lower()
        self.handle_starttag(tag, attrs)
        if t in ("ac:image", "ac:link", "ac:structured-macro", "ac:macro", "ac:task", "ac:task-status"):
            self.handle_endtag(tag)

    def handle_endtag(self, tag: str) -> None:
        t = tag.lower()
        if self.skip:
            if t in ("ac:parameter", "ac:task-id", "ac:placeholder"):
                self.skip -= 1
                if self.skip == 0 and t == "ac:parameter":
                    macro = self._frame("macro")
                    if macro is not None and macro.get("param") is not None:
                        macro["params"][macro["param"]] = "".join(macro.get("param_text") or []).strip()
                        macro["param"] = None
            return
        if t in ("ac:structured-macro", "ac:macro") and self.frames and self.frames[-1]["kind"] == "macro":
            frame = self.frames.pop()
            body = "".join(self.out.pop())
            self._emit(self._nested_macro_html(frame, body))
        elif t == "ac:image" and self.frames and self.frames[-1]["kind"] == "image":
            frame = self.frames.pop()
            if frame["src"]:
                width = f' width="{html.escape(frame["width"])}"' if frame["width"].isdigit() else ""
                self._emit(f'<img src="{html.escape(frame["src"])}" alt="{html.escape(frame["alt"])}"{width}>')
        elif t == "ac:link" and self.frames and self.frames[-1]["kind"] == "link":
            frame = self.frames.pop()
            body = "".join(self.out.pop()).strip()
            if frame.get("user"):
                self._emit(f'<span class="user-mention">@{html.escape(frame["user"])}</span>')
                return
            href = frame["href"] or (f"#{frame['anchor']}" if frame["anchor"] else "")
            label = body or html.escape(frame["label"] or frame["anchor"] or href)
            self._emit(f'<a href="{html.escape(href)}">{label}</a>' if href else label)
        elif t == "ac:task" and self.frames and self.frames[-1]["kind"] == "task":
            frame = self.frames.pop()
            body = "".join(self.out.pop())
            checked = ' class="checked"' if frame["status"] == "complete" else ""
            self._emit(f"<li{checked}>{body}</li>")
        elif t == "ac:task-status" and self.frames and self.frames[-1]["kind"] == "task-status":
            self.frames.pop()
        elif t == "ac:task-list":
            self._emit("</ul>")
        elif t.startswith(("ac:", "ri:", "at:")):
            pass
        elif t not in self._VOID:
            self._emit(f"</{t}>")

    def handle_data(self, data: str) -> None:
        if self.skip:
            macro = self._frame("macro")
            if macro is not None and macro.get("param") is not None:
                macro["param_text"].append(data)
            return
        top = self.frames[-1] if self.frames else None
        if top is not None and top["kind"] == "task-status":
            task = self._frame("task")
            if task is not None:
                task["status"] = data.strip()
            return
        macro = self._frame("macro")
        if macro is not None and macro["plain"] is not None and top is macro:
            macro["plain"].append(data)
            return
        self._emit(html.escape(data, quote=False))

    def unknown_decl(self, data: str) -> None:
        if data.startswith("CDATA["):  # <![CDATA[...]]> (code bodies, link labels): plain text
            self.handle_data(data[6:])

    def _nested_macro_html(self, frame: dict[str, Any], body: str) -> str:
        name = frame["name"]
        params = frame["params"]
        if name == "status":
            colour = params.get("colour", "").lower()
            lozenge = {"green": "success", "red": "error", "yellow": "moved", "blue": "current"}.get(colour, "")
            css = f" aui-lozenge-{lozenge}" if lozenge else ""
            return f'<span class="status-macro aui-lozenge{css}">{html.escape(params.get("title", ""))}</span>'
        if frame["plain"] is not None:
            body += f'<pre>{html.escape("".join(frame["plain"]))}</pre>'
        if name in ("info", "tip", "note", "warning"):
            return (f'<div class="confluence-information-macro confluence-information-macro-{name}">'
                    f'<div class="confluence-information-macro-body">{body}</div></div>')
        return f'<div class="cf-storage-macro" data-macro-name="{html.escape(name)}">{body}</div>'

    def result(self) -> str:
        while len(self.out) > 1:  # unclosed elements in a truncated fragment
            chunk = "".join(self.out.pop())
            self._emit(chunk)
        return "".join(self.out[0])


def storage_to_html(storage_xml: str, content_id: str = "", space_key: str = "") -> str:
    """Static HTML of a fragment of Confluence storage XML (see :class:`_StorageToHtml`)."""
    if not storage_xml or not storage_xml.strip():
        return ""
    parser = _StorageToHtml(content_id, space_key)
    parser.feed(storage_xml)
    parser.close()
    return parser.result()


# ------------------------------------------------------------- fallback card
#: Parameter names whose value must never be shown in the viewer (credentials of SQL / JSON / REST macros).
_SENSITIVE_PARAM_RE = re.compile(r"pass(word|wd)?$|pwd|secret|token|api[-_]?key|credential|auth(orization)?$", re.I)


def _display_params(macro: MacroInfo) -> list[tuple[str, str]]:
    """Parameters to show in a card: internal ones dropped, secrets masked, URL-encoded values decoded."""
    shown = []
    for key, value in sorted(macro.params.items()):
        if key.startswith("_") or key == "title":
            continue
        if _SENSITIVE_PARAM_RE.search(key):
            value = "\u2022\u2022\u2022\u2022\u2022\u2022 (hidden)"
        elif "%" in value:
            decoded = unquote(value)
            if decoded != value and decoded.isprintable():
                value = decoded
        shown.append((key, value))
    return shown


def render_fallback_card(macro: MacroInfo, ctx: RenderContext | None = None, *, inline: bool = False) -> str:
    """Static card for a macro that only works with its add-on's JavaScript: its parameters and body.

    *inline*: compact chip for macros shown inside a line of text (their container is a ``<span>``).
    """
    if inline:
        details = ", ".join(f"{k}: {v}" for k, v in _display_params(macro))
        label = macro.params.get("title") or macro.params.get("key") or macro.params.get("name") or macro.name
        return (f'<span class="cf-macro-fallback-inline" title="{html.escape(macro.name)}'
                f'{" - " + html.escape(details) if details else ""}">{html.escape(label)}</span>')
    body_html = ""
    if macro.rich_body_storage and ctx is not None:
        body_html = storage_to_html(macro.rich_body_storage, ctx.content_id, ctx.space_key)
    title = macro.params.get("title") or macro.params.get("name") or ""
    parts = [
        f'<div class="cf-macro-fallback" data-fallback-for="{html.escape(macro.name)}">',
        '<div class="cf-macro-fallback-header">',
        f'<span class="cf-macro-fallback-name">{html.escape(macro.name)}</span>',
        f' <strong class="cf-macro-fallback-title">{html.escape(title)}</strong>' if title else "",
        '<span class="cf-macro-fallback-note">Interactive macro: its content was built by the add-on in the web '
        "browser and is not available offline. Archived settings:</span>",
        "</div>",
    ]
    params = _display_params(macro)
    if params:
        rows = "".join(
            f"<tr><th>{html.escape(k)}</th><td>{html.escape(v)}</td></tr>" for k, v in params
        )
        parts.append(f'<table class="cf-macro-fallback-params"><tbody>{rows}</tbody></table>')
    if macro.plain_body:
        parts.append(f'<pre class="cf-macro-fallback-body">{html.escape(macro.plain_body)}</pre>')
    elif body_html.strip():
        parts.append(f'<div class="cf-macro-fallback-content">{body_html}</div>')
    elif macro.rich_body_text:
        parts.append(f'<div class="cf-macro-fallback-text">{html.escape(macro.rich_body_text)}</div>')
    parts.append("</div>")
    return "".join(parts)


# ------------------------------------------------------------------- pipeline
_OPEN_TAG_END_RE = re.compile(r"""<[^\s>/]+(?:[^>"']|"[^"]*"|'[^']*')*>""")


def _replace_inner(raw: str, inner: str) -> str:
    """*raw* (one element's outer HTML) with its content replaced by *inner*; the element itself is kept."""
    match = _OPEN_TAG_END_RE.match(raw)
    close = raw.rfind("</")
    if not match or close < match.end():
        return inner
    return raw[: match.end()] + inner + raw[close:]


_RENDERED_MARK_RE = re.compile(r'data-cf-rendered-for="([^"]+)" data-cf-status="([a-z]+)"')
_FIRST_TAG_RE = re.compile(r"^(\s*<[a-zA-Z][\w-]*)")


def _mark_rendered(built: str, key: str, status: str) -> str:
    """Tag the first element of rebuilt output with its macro, so that a later run does not redo it."""
    mark = f' data-cf-rendered-for="{html.escape(key)}" data-cf-status="{status}"'
    return _FIRST_TAG_RE.sub(lambda m: m.group(1) + mark, built, count=1)


def _insert_before_inner(raw: str, inner: str) -> str:
    """*raw* (one element's outer HTML) with *inner* inserted before its current content."""
    match = _OPEN_TAG_END_RE.match(raw)
    if not match:
        return inner + raw
    return raw[: match.end()] + inner + raw[match.end():]


def _blocks(source: str) -> list[_MacroHtmlBlock]:
    parser = _MacroBlockParser(source)
    parser.feed(source)
    parser.close()
    return sorted(parser.blocks, key=lambda b: (b.start, -b.end))


@dataclass
class _BlockIndex:
    by_id: dict[str, _MacroHtmlBlock] = field(default_factory=dict)
    by_name: dict[tuple[str, int], _MacroHtmlBlock] = field(default_factory=dict)
    counts: Counter[str] = field(default_factory=Counter)  # containers per macro name

    def locate(self, macro: MacroInfo, occurrence: int, storage_count: int) -> _MacroHtmlBlock | None:
        """Container of *macro* (the *occurrence*-th of its name), or None when it cannot be told safely.

        By ``data-macro-id`` first. By name + occurrence only when the HTML has exactly as many
        containers of that name as the storage XML has macros (export_view sometimes renders a macro
        without any marker: counting would then give a macro another one's container).
        """
        if macro.macro_id and macro.macro_id in self.by_id:
            return self.by_id[macro.macro_id]
        if self.counts[macro.name] != storage_count:
            return None
        block = self.by_name.get((macro.name, occurrence))
        if block is not None and block.macro_id and macro.macro_id and block.macro_id != macro.macro_id:
            return None
        return block


def _index_blocks(blocks: list[_MacroHtmlBlock]) -> _BlockIndex:
    index = _BlockIndex()
    for blk in blocks:
        if blk.macro_id:
            index.by_id.setdefault(blk.macro_id, blk)
        if blk.macro_name:
            index.by_name.setdefault((blk.macro_name, blk.occurrence), blk)
            index.counts[blk.macro_name] += 1
    return index


def render_macros_in_html(
    rendered_html: str,
    macros: list[MacroInfo],
    attachments: list[dict[str, Any]],
    notes: list[str],
    *,
    extra_attachments: dict[str, list[dict[str, Any]]] | None = None,
    report: list[dict[str, Any]] | None = None,
    view_html: str = "",
    merged_from_view: set[str] | None = None,
    extra_data: dict[str, Any] | None = None,
    content_id: str = "",
    space_key: str = "",
) -> str:
    """Rendered HTML of a page with every macro made displayable offline (see the module docstring).

    *view_html* (``body.view``) helps to classify macros that have no marked container in the
    export HTML; *merged_from_view* holds the ``data-macro-id`` values (or ``name#occurrence``) of
    the containers that :func:`merge_export_and_view_html` took from ``body.view``.
    """
    rendered_html = normalize_rendered_html(rendered_html or "")
    view_html = normalize_rendered_html(view_html or "")
    if not macros:
        return rendered_html

    inspector = _VisibleCheckParser()
    inspector.feed(rendered_html)
    inspector.close()
    ctx = RenderContext(
        attachments=attachments,
        extra_attachments=extra_attachments or {},
        notes=notes,
        image_sources=" ".join(unquote(src).lower() for src in inspector.image_sources),
        link_hrefs=" ".join(unquote(href).lower() for href in inspector.link_hrefs),
        extra_data=extra_data or {},
        content_id=content_id,
        space_key=space_key,
    )
    page_blank = not inspector.has_media and not inspector.text_parts
    rendered_index = _index_blocks(_blocks(rendered_html))
    view_index = _index_blocks(_blocks(view_html)) if view_html else _BlockIndex()
    storage_counts = Counter(m.name for m in macros)
    from_view = merged_from_view or set()
    # Output of an earlier run on this same HTML (idempotence): {macro key: status}
    already = dict(_RENDERED_MARK_RE.findall(rendered_html))

    replacements: list[tuple[int, int, str, int]] = []  # (start, end, new outer html, report index)
    appended: list[tuple[str, int]] = []
    entries: list[dict[str, Any]] = []
    occurrences: Counter[str] = Counter()

    for macro in macros:
        occ = occurrences[macro.name]
        occurrences[macro.name] += 1
        block = rendered_index.locate(macro, occ, storage_counts[macro.name])
        view_block = view_index.locate(macro, occ, storage_counts[macro.name])
        took_view = bool(block) and (
            "*" in from_view
            or (bool(macro.macro_id) and macro.macro_id in from_view)
            or f"{macro.name}#{occ}" in from_view
        )
        server_status = "view" if took_view else "server"
        ctx.occurrence = occ
        ctx.block = block
        renderer = renderer_for(macro)
        has_payload = bool(macro.plain_body or macro.rich_body_text or macro.params)
        entry: dict[str, Any] = {"name": macro.name}
        if macro.macro_id:
            entry["id"] = macro.macro_id
        index = len(entries)
        entries.append(entry)
        key = macro.macro_id or f"{macro.name}#{occ}"
        if key in already:  # rebuilt or carded by an earlier run: keep it, do not add a second one
            entry["status"] = already[key]
            continue

        built: str | None = None
        if renderer is not None:
            ok = (renderer.server_output_ok(macro, ctx, block) if renderer.server_output_ok
                  else bool(block and block.has_content))
            if ok:
                entry["status"] = server_status
                continue
            built = renderer.render(macro, ctx)
            if built:
                entry["status"] = "rebuilt"
                entry["renderer"] = renderer.label
        if built is None:
            if block is not None and block.has_content:
                entry["status"] = server_status
                continue
            if macro.name in STRUCTURAL_MACROS:
                entry["status"] = "structural"
                continue
            if block is None and not page_blank:
                # No marked container in the export HTML: the web view tells whether the server
                # rendered it (export output is then inline without a marker) or not.
                if view_block is not None and view_block.has_content:
                    entry["status"] = "server"
                    continue
                if view_block is None:
                    entry["status"] = "unlocated"
                    continue
                if not view_block.has_markup and not (macro.plain_body or macro.rich_body_text):
                    # An empty container in the web view too: a marker (bookmark, index term, page
                    # break...) that Confluence itself draws as nothing.
                    entry["status"] = "empty"
                    continue
            if not has_payload:
                entry["status"] = "empty"
                continue
            inline = block is not None and block.raw_html[:5].lower() == "<span"
            built = render_fallback_card(macro, ctx, inline=inline)
            entry["status"] = "fallback"
            notes.append(
                f"Macro '{macro.name}' had no static server HTML output; its raw parameters/body were preserved."
            )

        built = _mark_rendered(built, key, entry["status"])
        if block is not None:
            entry["placement"] = "in place"
            inserts = renderer is not None and renderer.keep_server_output and entry["status"] == "rebuilt"
            if inserts:
                # Pure insertion before the container's content (e.g. a chart above its source table):
                # it erases nothing, so it coexists with the rebuilds of the macros nested inside.
                open_tag = _OPEN_TAG_END_RE.match(block.raw_html)
                position = block.start + (open_tag.end() if open_tag else 0)
                replacements.append((position, position, built, index))
            else:
                replacements.append((block.start, block.end, _replace_inner(block.raw_html, built), index))
        else:
            entry["placement"] = "end of page"
            appended.append((built, index))

    # Splice back to front. Nested containers: keep the innermost rebuilds (more precise); an outer
    # container whose rebuild would erase them only keeps its children.
    replacements.sort(key=lambda r: (r[0], -r[1]))
    kept: list[tuple[int, int, str, int]] = []
    for rep in replacements:
        overlapping = [k for k in kept if rep[0] < k[1] and k[0] < rep[1]]
        if not overlapping:
            kept.append(rep)
            continue
        for outer in overlapping:  # *rep* is inside an outer rebuild: prefer the inner one
            if outer[0] <= rep[0] and rep[1] <= outer[1]:
                kept.remove(outer)
                entries[outer[3]]["status"] = "structural"
                entries[outer[3]].pop("placement", None)
                entries[outer[3]].pop("renderer", None)
        kept.append(rep)
    out = rendered_html
    for start, end, chunk, _ in sorted(kept, key=lambda r: r[0], reverse=True):
        out = out[:start] + chunk + out[end:]
    if appended:
        out += "\n" + "\n".join(chunk for chunk, _ in appended)

    if report is not None:
        report.extend(entries)
    return out


def summarize(reports: list[list[dict[str, Any]]]) -> dict[str, dict[str, int]]:
    """``{macro name: {status: count}}`` over many pages' reports, most used macros first."""
    per_name: dict[str, Counter[str]] = {}
    for report in reports:
        for entry in report or []:
            name = str(entry.get("name") or "unknown")
            per_name.setdefault(name, Counter())[str(entry.get("status") or "unlocated")] += 1
    ordered = sorted(per_name.items(), key=lambda item: (-sum(item[1].values()), item[0]))
    return {name: dict(counts.most_common()) for name, counts in ordered}
