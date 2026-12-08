"""HTML, CSS and macro processing for faithful offline Confluence rendering.

Architecture & References
-------------------------
Confluence Data Center pages commonly rely on hundreds of server-installed
macros and add-ons (panels, admonitions, code blocks, Draw.io, Gliffy, PlantUML,
Mermaid, Jira issue tables, Page Properties Reports, Include Page, MultiExcerpt,
Expand, Tabs, Status lozenges, Roadmap Planner, View File, Aura, Navitabs,
ScriptRunner...).

Rather than re-implementing individual plugins, we let Confluence execute them on
the server and apply seven complementary mechanisms grounded in official specs:

1. **Per-page Confluence + plugin CSS harvesting & scoping**
   (``body.export_view.webresource.uris.css``, ``webresource.superbatch.uris.css``,
   ``body.view.webresource.uris.css`` and ``body.styled_view``): Confluence only
   emits plugin stylesheets on pages that actually use those plugins. Collecting
   and deduplicating CSS URIs across every page ensures even rarely used plugins
   retain their real styles offline, scoped under ``.wiki-content`` (W3C CSS
   Cascade) so plugin rules never affect the viewer UI.
   *Ref: Confluence Server/DC REST API Reference (ContentBody webresource).*
2. **Macro-by-macro smart merge of ``body.export_view`` and ``body.view``**:
   Some add-ons do not implement the ``EXPORT`` XHTML marshaller (emitting empty
   ``[data-macro-name]`` containers in ``export_view`` while ``view`` is filled),
   whereas others (e.g. Jira Issues) render statically in ``export_view``. Merging
   empty macro blocks in ``export_view`` with their non-empty ``view`` counterpart
   gives the best of both worlds.
3. **SyntaxHighlighter ``<script type="syntaxhighlighter">`` normalization**:
   Older and current Confluence Code Block macros can emit code inside
   ``<script type="syntaxhighlighter">`` tags; converting them to escaped
   ``<pre class="syntaxhighlighter-pre">`` preserves all code blocks safely with
   zero script execution.
4. **Full embedded asset capture (including inline ``background-image: url(...)``)**:
   Collects cross-page attachments, ``/download/temp/...`` charts,
   ``/plugins/servlet/...`` diagram renders, thumbnails, icons, and inline CSS
   backgrounds (Aura, Refined, cards), deduplicating downloads across the space
   and inferring file extensions from ``Content-Type`` for ``file://`` browsing
   while respecting Windows Explorer's 260-char ``MAX_PATH`` limit.
   *Ref: Microsoft Win32 Maximum Path Length Limitation.*
5. **Same-page and cross-page diagram preview recovery**:
   Draw.io, Gliffy, Lucidchart, PlantUML, Balsamiq, Visio and Excalidraw store
   static ``.png``/``.svg`` previews as attachments (sometimes on another page
   referenced by ``pageId``/``custContentId``). Whenever a plugin emitted only a
   JS placeholder, we inject the static diagram plus a link to its source file.
   *Ref: Confluence Storage Format; draw.io & Gliffy Confluence storage model.*
6. **Structured renderers for Office/PDF embeds & Roadmap Planner**:
   Converts ``viewpdf`` / ``viewdoc`` / ``viewxls`` / ``viewppt`` / ``view-file``
   macros into local document cards, and decodes the native ``roadmap`` macro's
   URL-encoded JSON ``source`` parameter into a static Gantt chart when no server
   image is present.
7. **Lossless ``body.storage`` fallback, macro by macro** (``macros.py``):
   Any purely client-side/AJAX macro whose HTML container stays empty receives, in
   place, a structured card with its parameters and its rich body converted from
   storage XML; every macro gets an offline rendering status (audit).
   *Ref: Confluence Storage Format (``<ac:structured-macro>``).*
"""

from __future__ import annotations

import hashlib
import html
import json
import re
from collections import Counter
from dataclasses import dataclass, field
from datetime import datetime
from html.parser import HTMLParser
from pathlib import Path
from typing import Any
from urllib.parse import unquote, urljoin, urlparse

from .confluence_client import ConfluenceClient, ConfluenceError
from .logging_setup import get_logger
from .utils import atomic_write_bytes, atomic_write_json, read_json, safe_filename, sha256_file

log = get_logger("html")

#: MIME type -> file extension used when a servlet/plugin URL has no extension in its path
#: (browsers opening ``file://`` archives rely on the file extension to know the media type).
MIME_EXTENSIONS: dict[str, str] = {
    "image/png": "png",
    "image/jpeg": "jpg",
    "image/jpg": "jpg",
    "image/gif": "gif",
    "image/svg+xml": "svg",
    "image/webp": "webp",
    "image/bmp": "bmp",
    "image/x-icon": "ico",
    "image/vnd.microsoft.icon": "ico",
    "font/woff2": "woff2",
    "font/woff": "woff",
    "font/ttf": "ttf",
    "application/font-woff2": "woff2",
    "application/font-woff": "woff",
    "application/x-font-ttf": "ttf",
    "application/pdf": "pdf",
    "video/mp4": "mp4",
    "video/webm": "webm",
    "audio/mpeg": "mp3",
    "audio/ogg": "ogg",
    "audio/wav": "wav",
}

KNOWN_ASSET_EXTENSIONS = {
    "png", "jpg", "jpeg", "gif", "svg", "webp", "bmp", "ico",
    "woff2", "woff", "ttf", "eot", "otf",
    "mp4", "webm", "mp3", "ogg", "wav", "pdf",
}

#: Macro names known to store rendered diagram previews in page attachments.
DIAGRAM_MACRO_NAMES = {
    "drawio", "inc-drawio", "drawio-sketch", "drawio-board", "gliffy", "lucidchart",
    "balsamiq", "balsamiq-wireframes", "plantuml", "plantumlrender",
    "mermaid", "mermaid-cloud", "excalidraw", "graphviz", "graph", "visio",
}

#: Office / PDF file-viewer macros that embed an attached file via a Confluence JS/object viewer.
DOCUMENT_VIEWER_MACROS = {
    "viewpdf", "viewdoc", "viewxls", "viewppt", "view-file", "viewfile",
    "pdf", "officeword", "officeexcel", "officepowerpoint",
}

#: Standard layout/structural macros that legitimately have no visible text of their own
#: (or are rendered client-side by our offline viewer, such as ``toc``).
STRUCTURAL_MACROS = {
    "section", "column", "anchor", "toc", "toc-zone", "children", "pagetree",
    "div", "span", "style", "css", "livesearch", "recently-updated",
    "contributors", "labels-list", "popular-labels", "space-attachments",
    "attachments", "include", "excerpt",
}

_VOID_HTML_TAGS = {
    "area", "base", "br", "col", "embed", "hr", "img", "input",
    "link", "meta", "param", "source", "track", "wbr",
}

_CSS_COMMENT_RE = re.compile(r"/\*.*?\*/", re.DOTALL)
_CSS_IMPORT_RE = re.compile(
    r"""@import\s+(?:url\(\s*(?P<u1>"[^"]*"|'[^']*'|[^)]+)\s*\)|(?P<u2>"[^"]*"|'[^']*'))[^;]*;""",
    re.IGNORECASE,
)
_CSS_URL_RE = re.compile(r"""url\(\s*("[^"]*"|'[^']*'|[^)]+?)\s*\)""", re.IGNORECASE)
_UNSAFE_DECL_RE = re.compile(
    r"(?:^|;)\s*(?:position\s*:\s*fixed|behavior\s*:|-moz-binding\s*:|expression\s*\()",
    re.IGNORECASE,
)
_ATTACHMENT_URL_RE = re.compile(r"/download/(?:attachments|thumbnails)/(\d+)/([^?#]+)")
_ASSET_PATH_PREFIXES = (
    "/download/attachments/",
    "/download/thumbnails/",
    "/download/temp/",
    "/download/resources/",
    "/plugins/servlet/",
    "/s/",
    "/images/",
)
_CDATA_RE = re.compile(r"<!\[CDATA\[(.*?)\]\]>", re.DOTALL)
_SYNTAXHIGHLIGHTER_SCRIPT_RE = re.compile(
    r"""<script\b(?P<attrs>[^>]*\btype\s*=\s*(?:"syntaxhighlighter"|'syntaxhighlighter'|syntaxhighlighter)[^>]*)>"""
    r"(?P<body>.*?)</script>",
    re.IGNORECASE | re.DOTALL,
)
_ATTR_RE = re.compile(r"""([a-zA-Z0-9_:-]+)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))""")
_LINK_HREF_RE = re.compile(r"""<link\b[^>]*\bhref\s*=\s*(?:"([^"]+)"|'([^']+)')""", re.IGNORECASE)
_SAFE_HEX_COLOR_RE = re.compile(r"^#[0-9a-fA-F]{3,8}$")


# ============================================== XHTML self-closed elements
# Confluence writes its rendered HTML as XHTML: an empty element can come out self-closed, e.g. the
# number of a Refined "UI Step" (<div class="rwui_item_number"/>) or the icon of an info / tip panel
# (<span class="aui-icon ..."/>). A browser reads "<div/>" as an opening tag only: everything after it
# (the step's text, the following steps, the next language block...) ends up inside the empty element.
_SELF_CLOSED_RE = re.compile(
    r"""<(?P<tag>[a-zA-Z][a-zA-Z0-9:._-]*)"""
    r"""(?P<attrs>(?:\s+[^\s"'<>/=]+(?:\s*=\s*(?:"[^"]*"|'[^']*'|[^\s"'<>]+))?)*)\s*/>"""
)


def expand_self_closed_tags(html_text: str) -> str:
    """Write XHTML self-closed elements (``<div class="x"/>``) as ``<div class="x"></div>``.

    Void elements (``<br/>``, ``<img .../>``...) are left as they are. Run it after
    :func:`normalize_syntaxhighlighter_scripts`, so that code samples are already escaped text.
    """
    if not html_text or "/>" not in html_text:
        return html_text

    def replace(match: re.Match[str]) -> str:
        tag = match.group("tag")
        if tag.lower() in _VOID_HTML_TAGS:
            return match.group(0)
        return f"<{tag}{match.group('attrs')}></{tag}>"

    return _SELF_CLOSED_RE.sub(replace, html_text)


def normalize_rendered_html(html_text: str) -> str:
    """Rendered HTML (``body.export_view`` / ``body.view``) made safe to read as HTML5."""
    return expand_self_closed_tags(normalize_syntaxhighlighter_scripts(html_text or ""))


# ============================================== SyntaxHighlighter normalization
def normalize_syntaxhighlighter_scripts(html_text: str) -> str:
    """Convert ``<script type="syntaxhighlighter">`` code blocks into safe ``<pre>`` blocks.

    Confluence Data Center's Code Block macro historically emits code inside
    ``<script type="syntaxhighlighter" class="brush: java; gutter: true"><![CDATA[...]]></script>``.
    Without this step, HTML sanitizers drop the ``<script>`` element along with all code inside it.
    """
    if not html_text or "syntaxhighlighter" not in html_text.lower():
        return html_text

    def replace(match: re.Match[str]) -> str:
        raw_attrs = match.group("attrs") or ""
        body = match.group("body") or ""
        cdata_m = _CDATA_RE.search(body)
        code = cdata_m.group(1) if cdata_m else body
        code = code.strip("\r\n")

        attrs = {
            m.group(1).lower(): (m.group(2) if m.group(2) is not None else (m.group(3) or m.group(4) or ""))
            for m in _ATTR_RE.finditer(raw_attrs)
        }
        params = attrs.get("data-syntaxhighlighter-params") or attrs.get("class") or ""
        theme = attrs.get("data-theme") or "Confluence"
        escaped_params = html.escape(params, quote=True)
        escaped_theme = html.escape(theme, quote=True)
        escaped_code = html.escape(code, quote=False)
        return (
            f'<pre class="syntaxhighlighter-pre" '
            f'data-syntaxhighlighter-params="{escaped_params}" '
            f'data-theme="{escaped_theme}">{escaped_code}</pre>'
        )

    return _SYNTAXHIGHLIGHTER_SCRIPT_RE.sub(replace, html_text)


# ====================================== Smart merge: body.export_view + body.view
@dataclass
class _MacroHtmlBlock:
    start: int
    end: int
    macro_id: str
    macro_name: str
    occurrence: int
    has_content: bool
    raw_html: str
    has_markup: bool = False  # holds any element at all (an empty widget frame vs. an empty marker)


# What a reader cannot see does not make a macro's output "content": text of buttons and form
# controls, of elements Confluence hides with its ``hidden`` / ``aui-hide`` classes or the ``hidden``
# attribute, of an onboarding tour, and a bare "Loading..." placeholder left by a script.
_INVISIBLE_TAGS = {"button", "select", "option", "textarea"}
_INVISIBLE_CLASSES = {"hidden", "aui-hide", "assistive", "tourbus-legs"}
_DATA_MEDIA_ATTR_RE = re.compile(r"data-((image-|img-)?(url|src)|linking)$")  # drawn by a script from it
_LOADING_TEXT_RE = re.compile(r"(loading|chargement|laden|cargando|caricamento)\W*", re.IGNORECASE)


def _is_invisible(tag: str, attr_map: dict[str, str]) -> bool:
    return (tag in _INVISIBLE_TAGS or "hidden" in attr_map
            or not _INVISIBLE_CLASSES.isdisjoint(attr_map.get("class", "").lower().split()))


class _MacroBlockParser(HTMLParser):
    """Locate ``[data-macro-id]`` / ``[data-macro-name]`` blocks and whether they contain visible content."""

    def __init__(self, source: str) -> None:
        super().__init__(convert_charrefs=True)
        self._source = source
        self._line_offsets = self._compute_line_offsets(source)
        self._skip_depth = 0
        self._stack: list[dict[str, Any]] = []
        self._hidden: list[list[Any]] = []  # [tag, same-tag depth] of the invisible elements open
        self._name_counts: dict[str, int] = {}
        self.blocks: list[_MacroHtmlBlock] = []
        self.has_any_content = False

    @staticmethod
    def _compute_line_offsets(text: str) -> list[int]:
        offsets = [0]
        pos = 0
        for line in text.splitlines(keepends=True):
            pos += len(line)
            offsets.append(pos)
        return offsets

    def _offset(self) -> int:
        line, col = self.getpos()
        idx = max(0, min(line - 1, len(self._line_offsets) - 1))
        return self._line_offsets[idx] + col

    def handle_starttag(self, tag: str, attrs: list[tuple[str, str | None]]) -> None:
        t = tag.lower()
        if t in ("script", "style", "noscript", "template"):
            self._skip_depth += 1
            return
        if self._skip_depth:
            return

        attr_map = {k.lower(): (v or "").strip() for k, v in attrs}
        mname = attr_map.get("data-macro-name", "").lower()
        mid = attr_map.get("data-macro-id", "")

        for frame in self._stack:
            frame["has_markup"] = True
        self._note_media(t, attr_map)

        if t in _VOID_HTML_TAGS:
            return
        if self._hidden and self._hidden[-1][0] == t:
            self._hidden[-1][1] += 1
        elif _is_invisible(t, attr_map):
            self._hidden.append([t, 1])

        if mname or mid:
            occ = self._name_counts.get(mname, 0) if mname else 0
            if mname:
                self._name_counts[mname] = occ + 1
            self._stack.append({
                "tag": t,
                "start": self._offset(),
                "macro_id": mid,
                "macro_name": mname,
                "occurrence": occ,
                "has_content": False,
                "has_markup": False,
                "is_macro": True,
            })
        elif self._stack:
            # Track same-tag nesting inside an active macro container
            if any(frame["tag"] == t for frame in self._stack):
                self._stack.append({"tag": t, "is_macro": False, "has_content": False})

    def handle_startendtag(self, tag: str, attrs: list[tuple[str, str | None]]) -> None:
        t = tag.lower()
        if self._skip_depth:
            return
        for frame in self._stack:
            frame["has_markup"] = True
        self._note_media(t, {k.lower(): (v or "").strip() for k, v in attrs})

    def _note_media(self, t: str, attr_map: dict[str, str]) -> None:
        """Images, tables, code, links are content; so is a checkbox, not a hidden parameter field, and so is
        an element that only carries the address of an image a script would draw (``data-image-url``...)."""
        if self._hidden:
            return
        is_media = t in ("img", "svg", "table", "video", "audio", "pre", "object", "embed", "input")
        if t == "input" and attr_map.get("type", "text").lower() not in ("checkbox", "radio"):
            return
        if t == "a" and attr_map.get("href"):
            is_media = True
        if any(_DATA_MEDIA_ATTR_RE.match(name) and value for name, value in attr_map.items()):
            is_media = True
        if not is_media:
            return
        self.has_any_content = True
        for frame in self._stack:
            frame["has_content"] = True

    def handle_endtag(self, tag: str) -> None:
        t = tag.lower()
        if t in ("script", "style", "noscript", "template") and self._skip_depth > 0:
            self._skip_depth -= 1
            return
        if self._skip_depth:
            return
        if self._hidden and self._hidden[-1][0] == t:
            self._hidden[-1][1] -= 1
            if not self._hidden[-1][1]:
                self._hidden.pop()
        if not self._stack:
            return
        for idx in range(len(self._stack) - 1, -1, -1):
            if self._stack[idx]["tag"] == t:
                frame = self._stack.pop(idx)
                if frame["is_macro"]:
                    end_start = self._offset()
                    end_gt = self._source.find(">", end_start)
                    end = end_gt + 1 if end_gt >= 0 else len(self._source)
                    start = int(frame["start"])
                    self.blocks.append(
                        _MacroHtmlBlock(
                            start=start,
                            end=end,
                            macro_id=frame["macro_id"],
                            macro_name=frame["macro_name"],
                            occurrence=int(frame["occurrence"]),
                            has_content=bool(frame["has_content"]),
                            raw_html=self._source[start:end],
                            has_markup=bool(frame.get("has_markup")),
                        )
                    )
                    if frame["has_content"]:
                        for parent in self._stack:
                            parent["has_content"] = True
                break

    def handle_data(self, data: str) -> None:
        if self._skip_depth or self._hidden:
            return
        if data.strip() and not _LOADING_TEXT_RE.fullmatch(data.strip()):
            self.has_any_content = True
            for frame in self._stack:
                frame["has_content"] = True


def merge_export_and_view_html(export_html: str, view_html: str, taken_from_view: set[str] | None = None) -> str:
    """Combine ``body.export_view`` and ``body.view`` macro by macro.

    Uses ``export_view`` as the primary representation (static export mode), but
    whenever a ``[data-macro-id]`` or ``[data-macro-name]`` block rendered empty
    in ``export_view`` while ``view`` produced non-empty HTML, splices the ``view``
    block in place. The ``data-macro-id`` (or ``name#occurrence``) of each spliced
    block is added to *taken_from_view* when given (macro rendering audit).
    """
    exp = normalize_rendered_html(export_html or "")
    vw = normalize_rendered_html(view_html or "")
    if not exp.strip():
        if taken_from_view is not None and vw.strip():
            taken_from_view.add("*")  # the whole page comes from body.view
        return vw
    if not vw.strip():
        return exp

    exp_parser = _MacroBlockParser(exp)
    exp_parser.feed(exp)
    exp_parser.close()

    vw_parser = _MacroBlockParser(vw)
    vw_parser.feed(vw)
    vw_parser.close()

    if not exp_parser.has_any_content and vw_parser.has_any_content:
        if taken_from_view is not None:
            taken_from_view.add("*")
        return vw

    view_by_id: dict[str, _MacroHtmlBlock] = {}
    view_by_name_occ: dict[tuple[str, int], _MacroHtmlBlock] = {}
    for blk in vw_parser.blocks:
        if not blk.has_content:
            continue
        if blk.macro_id:
            view_by_id.setdefault(blk.macro_id, blk)
        if blk.macro_name:
            view_by_name_occ.setdefault((blk.macro_name, blk.occurrence), blk)

    # Matching by name + occurrence is only safe when both representations hold the same number of
    # containers for that macro (export_view sometimes renders a macro without any marker): otherwise
    # an empty container could receive ANOTHER macro's content.
    view_ids = {blk.macro_id for blk in vw_parser.blocks if blk.macro_id}
    export_counts = Counter(blk.macro_name for blk in exp_parser.blocks if blk.macro_name)
    view_counts = Counter(blk.macro_name for blk in vw_parser.blocks if blk.macro_name)

    replacements: list[tuple[int, int, str]] = []
    for blk in exp_parser.blocks:
        if blk.has_content:
            continue
        candidate = None
        if blk.macro_id and blk.macro_id in view_by_id:
            candidate = view_by_id[blk.macro_id]
        elif blk.macro_id and view_ids:
            continue  # the view knows this macro by its id: it is empty there too (or absent)
        elif blk.macro_name and export_counts[blk.macro_name] == view_counts[blk.macro_name]:
            by_name = view_by_name_occ.get((blk.macro_name, blk.occurrence))
            if by_name is not None and not (blk.macro_id and by_name.macro_id and by_name.macro_id != blk.macro_id):
                candidate = by_name
        if candidate is not None:
            replacements.append((blk.start, blk.end, candidate.raw_html))

    if not replacements:
        return exp

    # Keep only outermost non-overlapping replacements and splice back-to-front.
    replacements.sort(key=lambda r: (r[0], -r[1]))
    filtered: list[tuple[int, int, str]] = []
    last_end = -1
    for start, end, chunk in replacements:
        if start >= last_end:
            filtered.append((start, end, chunk))
            last_end = end

    out = exp
    for start, end, chunk in reversed(filtered):
        out = out[:start] + chunk + out[end:]
    if taken_from_view is not None:
        spliced = {(start, end) for start, end, _ in filtered}
        for blk in exp_parser.blocks:
            if (blk.start, blk.end) in spliced:
                taken_from_view.add(blk.macro_id or f"{blk.macro_name}#{blk.occurrence}")
    return out


# ========================================================= Storage XML parsing
@dataclass
class MacroInfo:
    """Summary of one ``<ac:structured-macro>`` or ``<ac:macro>`` in ``body.storage``."""

    name: str
    macro_id: str = ""
    params: dict[str, str] = field(default_factory=dict)
    plain_body: str = ""
    rich_body_text: str = ""
    referenced_attachments: list[str] = field(default_factory=list)
    #: Storage XML of the rich-text body (not saved in space.json: the whole storage XML already is).
    rich_body_storage: str = ""

    def to_dict(self) -> dict[str, Any]:
        out: dict[str, Any] = {"name": self.name}
        if self.macro_id:
            out["id"] = self.macro_id
        if self.params:
            out["params"] = self.params
        if self.plain_body:
            out["plain_body"] = self.plain_body
        if self.referenced_attachments:
            out["referenced_attachments"] = self.referenced_attachments
        return out


class _StorageMacroParser(HTMLParser):
    """Extract ``<ac:structured-macro>`` / ``<ac:macro>`` blocks from Confluence storage XML.

    Uses :class:`HTMLParser` rather than an XML parser because Confluence storage
    fragments omit ``xmlns:ac`` / ``xmlns:ri`` declarations and contain HTML named
    entities (``&nbsp;``, ``&mdash;``...).
    """

    def __init__(self, source: str = "") -> None:
        super().__init__(convert_charrefs=True)
        self.macros: list[MacroInfo] = []
        self._stack: list[MacroInfo] = []
        self._param_stack: list[tuple[int, str, list[str]]] = []
        self._plain_stack: list[tuple[int, list[str]]] = []
        self._rich_stack: list[tuple[int, list[str], int]] = []  # (depth, text chunks, body start offset)
        self._source = source
        self._line_offsets = _MacroBlockParser._compute_line_offsets(source)

    def _offset(self) -> int:
        line, col = self.getpos()
        idx = max(0, min(line - 1, len(self._line_offsets) - 1))
        return self._line_offsets[idx] + col

    def handle_starttag(self, tag: str, attrs: list[tuple[str, str | None]]) -> None:
        attr_map = {k.lower(): (v or "") for k, v in attrs}
        t = tag.lower()
        if t in ("ac:structured-macro", "ac:macro"):
            name = (attr_map.get("ac:name") or attr_map.get("name") or "unknown").strip().lower()
            macro_id = attr_map.get("ac:macro-id") or attr_map.get("ac:id") or ""
            info = MacroInfo(name=name, macro_id=macro_id)
            self.macros.append(info)
            self._stack.append(info)
        elif self._stack:
            depth = len(self._stack)
            if t == "ac:parameter":
                pname = (attr_map.get("ac:name") or attr_map.get("name") or "value").strip()
                self._param_stack.append((depth, pname, []))
            elif t == "ac:plain-text-body":
                self._plain_stack.append((depth, []))
            elif t == "ac:rich-text-body":
                self._rich_stack.append((depth, [], self._offset() + len(self.get_starttag_text() or "")))
            elif t == "ri:attachment":
                fname = (attr_map.get("ri:filename") or "").strip()
                if fname:
                    if fname not in self._stack[-1].referenced_attachments:
                        self._stack[-1].referenced_attachments.append(fname)
                    if self._param_stack and self._param_stack[-1][0] == depth:
                        self._param_stack[-1][2].append(fname)
            elif t == "ri:page":
                ptitle = (attr_map.get("ri:content-title") or "").strip()
                pspace = (attr_map.get("ri:space-key") or "").strip()
                label = f"{pspace}:{ptitle}" if pspace and ptitle else ptitle
                if label and self._param_stack and self._param_stack[-1][0] == depth:
                    self._param_stack[-1][2].append(label)
            elif t == "ri:user":
                ukey = (attr_map.get("ri:username") or attr_map.get("ri:userkey") or "").strip()
                if ukey and self._param_stack and self._param_stack[-1][0] == depth:
                    self._param_stack[-1][2].append(ukey)

    def handle_endtag(self, tag: str) -> None:
        t = tag.lower()
        if t in ("ac:structured-macro", "ac:macro") and self._stack:
            self._stack.pop()
        elif self._stack:
            depth = len(self._stack)
            if t == "ac:parameter" and self._param_stack and self._param_stack[-1][0] == depth:
                _, pname, chunks = self._param_stack.pop()
                value = "".join(chunks).strip()
                if pname and value:
                    self._stack[-1].params[pname] = value
            elif t == "ac:plain-text-body" and self._plain_stack and self._plain_stack[-1][0] == depth:
                _, chunks = self._plain_stack.pop()
                self._stack[-1].plain_body = "".join(chunks).strip()
            elif t == "ac:rich-text-body" and self._rich_stack and self._rich_stack[-1][0] == depth:
                _, chunks, body_start = self._rich_stack.pop()
                self._stack[-1].rich_body_text = " ".join(" ".join(chunks).split())
                if self._source:
                    self._stack[-1].rich_body_storage = self._source[body_start:self._offset()]

    def handle_data(self, data: str) -> None:
        if not self._stack:
            return
        depth = len(self._stack)
        if self._param_stack and self._param_stack[-1][0] == depth:
            self._param_stack[-1][2].append(data)
        elif self._plain_stack and self._plain_stack[-1][0] == depth:
            self._plain_stack[-1][1].append(data)
        elif self._rich_stack and self._rich_stack[-1][0] == depth:
            self._rich_stack[-1][1].append(data)

    def unknown_decl(self, data: str) -> None:
        if not self._stack:
            return
        text = data[6:] if data.startswith("CDATA[") else data
        depth = len(self._stack)
        if self._plain_stack and self._plain_stack[-1][0] == depth:
            self._plain_stack[-1][1].append(text)
        elif self._param_stack and self._param_stack[-1][0] == depth:
            self._param_stack[-1][2].append(text)


def extract_macros(storage_xml: str) -> list[MacroInfo]:
    """Return every macro used in *storage_xml* (including nested macros)."""
    if not storage_xml or ("ac:structured-macro" not in storage_xml and "ac:macro" not in storage_xml):
        return []
    normalized = _CDATA_RE.sub(lambda m: html.escape(m.group(1), quote=False), storage_xml)
    parser = _StorageMacroParser(normalized)
    parser.feed(normalized)
    parser.close()
    return parser.macros


# ================================= Diagram, document & Roadmap macro enhancers
class _VisibleCheckParser(HTMLParser):
    """Inspect rendered HTML to see what text, images/SVGs, links and macro containers exist."""

    def __init__(self) -> None:
        super().__init__(convert_charrefs=True)
        self.has_media = False
        self.text_parts: list[str] = []
        self.image_sources: list[str] = []
        self.link_hrefs: list[str] = []
        self._skip_depth = 0
        self._macro_stack: list[tuple[str, str, list[bool]]] = []
        self.empty_macro_containers: set[str] = set()
        self.non_empty_macro_containers: set[str] = set()

    def handle_starttag(self, tag: str, attrs: list[tuple[str, str | None]]) -> None:
        t = tag.lower()
        if t in ("script", "style", "noscript", "template"):
            self._skip_depth += 1
            return
        if self._skip_depth:
            return
        attr_map = {k.lower(): (v or "") for k, v in attrs}
        mname = (attr_map.get("data-macro-name") or "").strip().lower()
        if mname:
            self._macro_stack.append((t, mname, [False]))
        elif self._macro_stack and t not in _VOID_HTML_TAGS:
            if any(entry[0] == t for entry in self._macro_stack):
                self._macro_stack.append((t, "", [False]))

        if t in ("img", "svg", "table", "video", "audio", "pre"):
            self.has_media = True
            for _, _, flag in self._macro_stack:
                flag[0] = True
        if t == "img":
            for key in ("src", "data-image-src"):
                if attr_map.get(key):
                    self.image_sources.append(attr_map[key])
        elif t == "a" and attr_map.get("href"):
            self.link_hrefs.append(attr_map["href"])

    def handle_endtag(self, tag: str) -> None:
        t = tag.lower()
        if t in ("script", "style", "noscript", "template") and self._skip_depth > 0:
            self._skip_depth -= 1
            return
        if self._skip_depth or not self._macro_stack:
            return
        for idx in range(len(self._macro_stack) - 1, -1, -1):
            if self._macro_stack[idx][0] == t:
                _, mname, flag = self._macro_stack.pop(idx)
                if mname:
                    if flag[0]:
                        self.non_empty_macro_containers.add(mname)
                    else:
                        self.empty_macro_containers.add(mname)
                break

    def handle_data(self, data: str) -> None:
        if self._skip_depth:
            return
        if data.strip():
            self.text_parts.append(data.strip())
            for _, _, flag in self._macro_stack:
                flag[0] = True


def _find_diagram_preview(
    macro: MacroInfo,
    attachments: list[dict[str, Any]],
    extra_attachments: dict[str, list[dict[str, Any]]] | None = None,
) -> tuple[dict[str, Any] | None, dict[str, Any] | None]:
    """Return ``(preview_attachment, source_attachment)`` for a same-page or cross-page diagram macro."""
    candidates: list[str] = []
    for key in ("diagramName", "name", "diagramDisplayName", "attachment", "file", "filename"):
        val = macro.params.get(key)
        if val:
            candidates.append(val.strip())
    candidates.extend(macro.referenced_attachments)
    if not candidates:
        return None, None

    # Search target page attachments first when the macro references another page (Draw.io/Gliffy cross-page).
    pools: list[list[dict[str, Any]]] = []
    target_pid = (macro.params.get("pageId") or macro.params.get("custContentId") or "").strip()
    if target_pid and extra_attachments and target_pid in extra_attachments:
        pools.append(extra_attachments[target_pid])
    pools.append(attachments)

    for pool in pools:
        by_lower: dict[str, dict[str, Any]] = {}
        for att in pool:
            title = str(att.get("title") or att.get("filename") or "").strip()
            if title:
                by_lower[title.lower()] = att

        preview: dict[str, Any] | None = None
        source: dict[str, Any] | None = None
        for base in candidates:
            low = base.lower()
            stem = re.sub(r"\.(drawio|gliffy|xml|json|lucid|vsdx|bmpr)$", "", low)
            att_exact = by_lower.get(low)
            if att_exact:
                mime = str(att_exact.get("mediaType") or "").lower()
                if mime.startswith("image/") and (att_exact.get("archive") or {}).get("status") == "ok":
                    preview = att_exact
                    break
                if not low.endswith((".png", ".svg", ".jpg", ".jpeg", ".gif", ".webp")):
                    source = source or att_exact
            for probe in (
                f"{low}.png",
                f"{low}.svg",
                f"{stem}.png",
                f"{stem}.svg",
                f"{stem}.drawio.png",
                f"{stem}.drawio.svg",
                f"{low}.jpg",
                f"{stem}.jpg",
                low if low.endswith((".png", ".svg", ".jpg", ".jpeg", ".gif", ".webp")) else "",
            ):
                if probe and probe in by_lower:
                    att = by_lower[probe]
                    if (att.get("archive") or {}).get("status") == "ok":
                        preview = att
                        break
            if preview:
                break
        if preview:
            return preview, source
    return None, None


def _fmt_bytes(size: Any) -> str:
    try:
        num = float(size)
    except (TypeError, ValueError):
        return ""
    if num < 0:
        return ""
    units = ("bytes", "KB", "MB", "GB")
    idx = 0
    while num >= 1024 and idx < len(units) - 1:
        num /= 1024
        idx += 1
    return f"{int(num)} {units[idx]}" if idx == 0 else f"{num:.1f} {units[idx]}"


def _find_document_attachment(
    macro: MacroInfo,
    attachments: list[dict[str, Any]],
) -> dict[str, Any] | None:
    """Find the attachment referenced by ``viewpdf`` / ``viewdoc`` / ``viewxls`` / ``viewppt`` / ``view-file``."""
    names: list[str] = []
    for key in ("name", "filename", "file", "attachment"):
        val = macro.params.get(key)
        if val:
            names.append(val.strip().lower())
    names.extend(r.strip().lower() for r in macro.referenced_attachments if r)
    if not names:
        return None
    for att in attachments:
        title = str(att.get("filename") or att.get("title") or "").strip().lower()
        if title in names and (att.get("archive") or {}).get("status") == "ok":
            return att
    return None


def _render_document_card(macro: MacroInfo, att: dict[str, Any]) -> str:
    filename = str(att.get("filename") or att.get("title") or "document")
    path = str((att.get("archive") or {}).get("path") or "")
    ext = filename.rsplit(".", 1)[-1].upper()[:6] if "." in filename else macro.name.upper()[:6]
    size = _fmt_bytes((att.get("archive") or {}).get("size") or att.get("fileSize"))
    meta = f"{ext} document" + (f" &middot; {size}" if size else "")
    return (
        '<div class="cf-doc-embed">'
        f'<span class="cf-doc-badge">{html.escape(ext)}</span>'
        '<div class="cf-doc-info">'
        f'<div class="cf-doc-title">{html.escape(filename)}</div>'
        f'<div class="cf-doc-meta">{meta} (embedded via <code>{html.escape(macro.name)}</code>)</div>'
        "</div>"
        f'<a class="cf-doc-open" href="{html.escape(path)}">Open file</a>'
        "</div>"
    )


def _parse_roadmap_date(value: Any) -> datetime | None:
    if not isinstance(value, str) or not value.strip():
        return None
    raw = value.strip().split(" ", 1)[0]
    for fmt in ("%Y-%m-%d", "%d/%m/%Y", "%Y/%m/%d"):
        try:
            return datetime.strptime(raw, fmt)
        except ValueError:
            continue
    return None


def _render_roadmap_html(macro: MacroInfo) -> str | None:
    """Render Confluence's native ``roadmap`` Planner macro from its URL-encoded JSON ``source`` parameter."""
    raw_source = macro.params.get("source")
    if not raw_source:
        return None
    try:
        data = json.loads(unquote(raw_source))
    except (ValueError, TypeError):
        return None
    if not isinstance(data, dict) or not isinstance(data.get("lanes"), list) or not data["lanes"]:
        return None

    title = str(data.get("title") or macro.params.get("title") or "Roadmap")
    timeline = data.get("timeline") if isinstance(data.get("timeline"), dict) else {}
    t_start = _parse_roadmap_date(timeline.get("startDate"))
    t_end = _parse_roadmap_date(timeline.get("endDate"))
    total_days = max(1, (t_end - t_start).days) if (t_start and t_end and t_end > t_start) else None

    date_header = ""
    if t_start and t_end:
        date_header = (
            f'<div class="cf-roadmap-dates">'
            f'<span>{t_start.strftime("%Y-%m-%d")}</span>'
            f'<span>{t_end.strftime("%Y-%m-%d")}</span>'
            "</div>"
        )

    rows_html: list[str] = []
    for lane in data["lanes"]:
        if not isinstance(lane, dict):
            continue
        lane_title = html.escape(str(lane.get("title") or "Lane"))
        color_obj = lane.get("color") if isinstance(lane.get("color"), dict) else {}
        lane_bg = str(color_obj.get("lane") or "#0052cc")
        bar_bg = str(color_obj.get("bar") or "#deebff")
        bar_fg = str(color_obj.get("text") or "#172b4d")
        if not _SAFE_HEX_COLOR_RE.match(lane_bg):
            lane_bg = "#0052cc"
        if not _SAFE_HEX_COLOR_RE.match(bar_bg):
            bar_bg = "#deebff"
        if not _SAFE_HEX_COLOR_RE.match(bar_fg):
            bar_fg = "#172b4d"

        bars_html: list[str] = []
        for bar in lane.get("bars") or []:
            if not isinstance(bar, dict):
                continue
            b_title = html.escape(str(bar.get("title") or ""))
            b_desc = html.escape(str(bar.get("description") or ""))
            b_start = _parse_roadmap_date(bar.get("startDate"))
            left_pct = 0.0
            width_pct = 30.0
            if total_days and t_start and b_start:
                left_pct = max(0.0, min(92.0, ((b_start - t_start).days / total_days) * 100.0))
                try:
                    dur_months = float(bar.get("duration") or 1)
                except (TypeError, ValueError):
                    dur_months = 1.0
                width_pct = max(8.0, min(100.0 - left_pct, ((dur_months * 30.4) / total_days) * 100.0))
            title_attr = f' title="{b_desc}"' if b_desc else ""
            bars_html.append(
                f'<div class="cf-roadmap-bar" style="margin-left:{left_pct:.1f}%;width:{width_pct:.1f}%;'
                f'background-color:{bar_bg};color:{bar_fg}"{title_attr}>{b_title}</div>'
            )

        rows_html.append(
            '<div class="cf-roadmap-lane">'
            f'<div class="cf-roadmap-lane-title" style="background-color:{lane_bg}">{lane_title}</div>'
            f'<div class="cf-roadmap-lane-bars">{"".join(bars_html)}</div>'
            "</div>"
        )

    markers_html = ""
    markers = [m for m in (data.get("markers") or []) if isinstance(m, dict) and m.get("title")]
    if markers:
        items = "".join(
            f'<li><strong>{html.escape(str(m.get("title")))}</strong>'
            + (f' ({html.escape(str(m.get("markerDate")).split(" ")[0])})' if m.get("markerDate") else "")
            + "</li>"
            for m in markers
        )
        markers_html = f'<ul class="cf-roadmap-markers">{items}</ul>'

    return (
        '<div class="cf-roadmap">'
        f'<div class="cf-roadmap-header"><strong>{html.escape(title)}</strong>{date_header}</div>'
        f'<div class="cf-roadmap-body">{"".join(rows_html)}</div>'
        f"{markers_html}"
        "</div>"
    )


def enhance_rendered_html(
    rendered_html: str,
    macros: list[MacroInfo],
    attachments: list[dict[str, Any]],
    notes: list[str],
    **options: Any,
) -> str:
    """Make every macro of the page displayable offline, in place: see :mod:`confluence_archiver.macros`.

    Recovered diagrams, document cards, roadmaps and fallback cards for client-side-only macros.
    Keyword options: ``extra_attachments``, ``report``, ``view_html``, ``merged_from_view``, ``extra_data``.
    """
    from .macros import render_macros_in_html  # local import: macros.py builds on this module

    return render_macros_in_html(rendered_html, macros, attachments, notes, **options)


# ============================================ Embedded HTML asset harvesting
class _HtmlUrlScanner(HTMLParser):
    """Find image, media, inline ``style="background-image: url(...)"`` and download URLs in HTML."""

    def __init__(self) -> None:
        super().__init__(convert_charrefs=True)
        self.urls: list[tuple[str, bool]] = []  # (url, is_media)

    def handle_starttag(self, tag: str, attrs: list[tuple[str, str | None]]) -> None:
        t = tag.lower()
        attr_map = {k.lower(): (v or "").strip() for k, v in attrs}
        if t == "img":
            for key in ("data-image-src", "src"):
                val = attr_map.get(key)
                if val:
                    self.urls.append((val, True))
        elif t in ("video", "audio", "source"):
            for key in ("src", "poster"):
                val = attr_map.get(key)
                if val:
                    self.urls.append((val, True))
        elif t == "image":  # SVG <image href="..." xlink:href="...">
            for key in ("href", "xlink:href"):
                val = attr_map.get(key)
                if val:
                    self.urls.append((val, True))
        elif t == "object":
            data_url = attr_map.get("data")
            if data_url and "/download/" in data_url:
                self.urls.append((data_url, False))
        elif t == "embed":
            src_url = attr_map.get("src")
            if src_url and "/download/" in src_url:
                self.urls.append((src_url, False))
        elif t == "a":
            href = attr_map.get("href")
            if href and any(p in href for p in ("/download/attachments/", "/download/thumbnails/")):
                self.urls.append((href, False))

        # Inline CSS url(...) inside style="..." (Aura banners/cards, Refined headers, custom icons)
        style_attr = attr_map.get("style")
        if style_attr and "url(" in style_attr.lower():
            for match in _CSS_URL_RE.finditer(style_attr):
                raw_css_url = match.group(1).strip().strip("\"'").strip()
                if raw_css_url:
                    self.urls.append((raw_css_url, True))


def _url_looks_downloadable(path: str, is_media: bool, context_path: str) -> bool:
    clean = path
    if context_path and clean.startswith(context_path + "/"):
        clean = clean[len(context_path):]
    if is_media:
        return True
    if any(clean.startswith(prefix) for prefix in _ASSET_PATH_PREFIXES):
        return True
    ext = clean.rsplit(".", 1)[-1].lower() if "." in clean.rsplit("/", 1)[-1] else ""
    return ext in KNOWN_ASSET_EXTENSIONS


def _asset_filename(url: str, content_type: str) -> str:
    parsed = urlparse(url)
    raw_name = unquote(parsed.path.rstrip("/").rsplit("/", 1)[-1]) or "asset"
    # Keep names short to stay well under Windows Explorer's 260-char MAX_PATH when extracting the ZIP.
    safe = safe_filename(raw_name, max_length=32)
    ext = safe.rsplit(".", 1)[-1].lower() if "." in safe else ""
    guessed = MIME_EXTENSIONS.get(content_type)
    if guessed and ext not in KNOWN_ASSET_EXTENSIONS:
        safe = f"{safe}.{guessed}"
    digest = hashlib.sha256(url.encode("utf-8")).hexdigest()[:12]
    return f"{digest}_{safe}"


class HtmlAssetCollector:
    """Downloads and deduplicates same-origin assets embedded in Confluence HTML across a space."""

    def __init__(
        self,
        client: ConfluenceClient,
        archive_dir: Path,
        cache_file: Path,
        *,
        include_attachments: bool = True,
    ) -> None:
        self.client = client
        self.archive_dir = archive_dir
        self.cache_file = cache_file
        self.include_attachments = include_attachments
        self._cache: dict[str, dict[str, Any]] = (
            read_json(cache_file) if cache_file.is_file() else {}
        )

    def _save_cache(self) -> None:
        atomic_write_json(self.cache_file, self._cache)

    @staticmethod
    def _match_page_attachment(
        full_url: str,
        content_id: str,
        page_attachments: list[dict[str, Any]],
    ) -> str | None:
        """If *full_url* points to an already-downloaded attachment of *content_id*, return its archive path."""
        m = _ATTACHMENT_URL_RE.search(urlparse(full_url).path)
        if not m or m.group(1) != str(content_id):
            return None
        wanted = unquote(m.group(2)).strip().lower()
        for att in page_attachments:
            title = str(att.get("title") or att.get("filename") or "").strip().lower()
            path = (att.get("archive") or {}).get("path")
            if title == wanted and path and (att.get("archive") or {}).get("status") == "ok":
                return str(path)
        return None

    def download_url(self, raw_url: str, *, is_media: bool = True) -> dict[str, Any] | None:
        """Download a single same-origin asset into ``assets/`` (deduplicated across the space)."""
        if not self.include_attachments:
            return None
        full_url = self.client.resolve_url(raw_url)
        if not self.client.is_same_origin(full_url):
            return None

        cached = self._cache.get(full_url)
        if cached:
            rel_path = cached.get("path")
            if rel_path and (self.archive_dir / rel_path).is_file():
                return cached
            if cached.get("status") == "missing":
                return None

        tmp_target = self.archive_dir / "assets" / f"_tmp_{hashlib.sha256(full_url.encode()).hexdigest()[:12]}"
        try:
            size, content_type = self.client.download(full_url, tmp_target, reject_html=is_media)
            filename = _asset_filename(full_url, content_type)
            rel_path = f"assets/{filename}"
            final_target = self.archive_dir / rel_path
            final_target.parent.mkdir(parents=True, exist_ok=True)
            tmp_target.replace(final_target)
            entry = {
                "path": rel_path,
                "status": "ok",
                "size": size,
                "content_type": content_type,
                "sha256": sha256_file(final_target),
            }
            self._cache[full_url] = entry
            self._save_cache()
            return entry
        except ConfluenceError:
            tmp_target.unlink(missing_ok=True)
            raise

    def collect_from_html(
        self,
        html_text: str,
        content_id: str,
        page_attachments: list[dict[str, Any]],
        notes: list[str],
    ) -> dict[str, str]:
        """Scan *html_text*, download any new same-origin assets, and return ``{raw_url: archive_path}``."""
        if not html_text:
            return {}
        scanner = _HtmlUrlScanner()
        scanner.feed(html_text)
        scanner.close()

        mapping: dict[str, str] = {}
        for raw_url, is_media in scanner.urls:
            if not raw_url or raw_url.startswith(("data:", "blob:", "javascript:", "mailto:", "#")):
                continue
            if raw_url.startswith(("attachments/", "assets/")):
                mapping[raw_url] = raw_url
                continue

            full_url = self.client.resolve_url(raw_url)
            if not self.client.is_same_origin(full_url):
                continue

            local_att = self._match_page_attachment(full_url, content_id, page_attachments)
            if local_att:
                mapping[raw_url] = local_att
                continue

            parsed = urlparse(full_url)
            if not _url_looks_downloadable(parsed.path, is_media, self.client.context_path):
                continue
            if not self.include_attachments:
                continue

            try:
                entry = self.download_url(full_url, is_media=is_media)
                if entry and entry.get("path"):
                    mapping[raw_url] = str(entry["path"])
            except ConfluenceError as exc:
                if exc.status_code in (400, 401, 403, 404, 410):
                    self._cache[full_url] = {"path": None, "status": "missing"}
                    self._save_cache()
                    notes.append(f"Embedded resource {parsed.path} could not be downloaded: {exc}")
                    log.debug("[%s] Embedded resource skipped (%s): %s", content_id, parsed.path, exc)
                else:
                    raise
        return mapping


# ==================================== Confluence & Plugin CSS harvesting/scoping
class _StyledViewCssParser(HTMLParser):
    """Extract stylesheet ``<link>`` URLs and inline ``<style>`` blocks from ``body.styled_view``."""

    def __init__(self) -> None:
        super().__init__(convert_charrefs=True)
        self.stylesheet_urls: list[str] = []
        self.inline_styles: list[str] = []
        self._in_style = False
        self._style_chunks: list[str] = []

    def handle_starttag(self, tag: str, attrs: list[tuple[str, str | None]]) -> None:
        t = tag.lower()
        attr_map = {k.lower(): (v or "").strip() for k, v in attrs}
        if t == "link":
            rel_tokens = attr_map.get("rel", "").lower().split()
            href = attr_map.get("href", "")
            media = attr_map.get("media", "").lower()
            if "stylesheet" in rel_tokens and href and media != "print":
                self.stylesheet_urls.append(href)
        elif t == "style":
            self._in_style = True
            self._style_chunks = []

    def handle_endtag(self, tag: str) -> None:
        if tag.lower() == "style" and self._in_style:
            self._in_style = False
            css = "".join(self._style_chunks).strip()
            if css:
                self.inline_styles.append(css)

    def handle_data(self, data: str) -> None:
        if self._in_style:
            self._style_chunks.append(data)


def _split_top_level(text: str, sep: str) -> list[str]:
    """Split *text* on *sep* outside parentheses, brackets and quotes."""
    parts: list[str] = []
    start = 0
    depth_paren = 0
    depth_bracket = 0
    quote_char = ""
    i = 0
    while i < len(text):
        ch = text[i]
        if quote_char:
            if ch == "\\":
                i += 2
                continue
            if ch == quote_char:
                quote_char = ""
        elif ch in ("\"", "'"):
            quote_char = ch
        elif ch == "(":
            depth_paren += 1
        elif ch == ")":
            depth_paren = max(0, depth_paren - 1)
        elif ch == "[":
            depth_bracket += 1
        elif ch == "]":
            depth_bracket = max(0, depth_bracket - 1)
        elif ch == sep and depth_paren == 0 and depth_bracket == 0:
            parts.append(text[start:i])
            start = i + 1
        i += 1
    parts.append(text[start:])
    return parts


def _scope_selector_group(selector_group: str, scope: str = ".wiki-content") -> str:
    scoped: list[str] = []
    for raw_sel in _split_top_level(selector_group, ","):
        sel = " ".join(raw_sel.split())
        if not sel:
            continue
        if sel in ("html", "body", ":root"):
            scoped.append(scope)
            continue
        sel = re.sub(r"^(?:html\s+)?body(?=\s|[.#:\[>~+]|$)", scope, sel)
        sel = re.sub(r"^html(?=\s|[.#:\[>~+]|$)", scope, sel)
        scoped.append(sel if _already_scoped(sel, scope) else f"{scope} {sel}")
    return ", ".join(dict.fromkeys(scoped))


def _already_scoped(sel: str, scope: str) -> bool:
    """True when *sel* only reaches *scope* or elements inside it (``#main .wiki-content p``).

    The scope must appear as a whole class name outside any ``:not(...)`` / ``[...]``, and no sibling
    combinator (``~``, ``+``) may follow it: ``.wiki-content ~ div`` or ``.wiki-content-x p`` would
    style the viewer's own page around the content.
    """
    depth = 0
    last_end = -1
    i = 0
    while i < len(sel):
        ch = sel[i]
        if ch in "([":
            depth += 1
        elif ch in ")]":
            depth = max(0, depth - 1)
        elif depth == 0 and sel.startswith(scope, i):
            end = i + len(scope)
            if end == len(sel) or not (sel[end].isalnum() or sel[end] in "-_\\"):
                last_end = end
            i = end
            continue
        i += 1
    if last_end < 0:
        return False
    depth = 0
    for ch in sel[last_end:]:
        if ch in "([":
            depth += 1
        elif ch in ")]":
            depth = max(0, depth - 1)
        elif depth == 0 and ch in "~+":
            return False
    return True


def _clean_declarations(declarations: str, *, is_root_scope: bool = False) -> str:
    kept: list[str] = []
    for decl in _split_top_level(declarations, ";"):
        d = decl.strip()
        if not d or _UNSAFE_DECL_RE.search(d):
            continue
        if is_root_scope and re.match(r"^(?:overflow|height|min-height|max-height|width|margin|padding)\s*:", d, re.I):
            continue
        kept.append(d)
    return "; ".join(kept)


def scope_css(css_text: str, scope: str = ".wiki-content") -> str:
    """Scope every CSS selector in *css_text* under *scope* so plugin styles cannot break viewer UI."""
    cleaned = _CSS_COMMENT_RE.sub("", css_text or "")
    cleaned = _CSS_IMPORT_RE.sub("", cleaned)

    out: list[str] = []
    n = len(cleaned)
    i = 0

    while i < n:
        while i < n and cleaned[i].isspace():
            i += 1
        if i >= n:
            break

        start = i
        quote_char = ""
        paren = 0
        while i < n:
            ch = cleaned[i]
            if quote_char:
                if ch == "\\":
                    i += 2
                    continue
                if ch == quote_char:
                    quote_char = ""
            elif ch in ("\"", "'"):
                quote_char = ch
            elif ch == "(":
                paren += 1
            elif ch == ")":
                paren = max(0, paren - 1)
            elif paren == 0 and ch in ("{", ";"):
                break
            i += 1

        if i >= n:
            break
        header = cleaned[start:i].strip()

        if cleaned[i] == ";":
            i += 1
            continue

        i += 1
        body_start = i
        depth = 1
        quote_char = ""
        while i < n and depth > 0:
            ch = cleaned[i]
            if quote_char:
                if ch == "\\":
                    i += 2
                    continue
                if ch == quote_char:
                    quote_char = ""
            elif ch in ("\"", "'"):
                quote_char = ch
            elif ch == "{":
                depth += 1
            elif ch == "}":
                depth -= 1
                if depth == 0:
                    break
            i += 1
        body = cleaned[body_start:i]
        if i < n and cleaned[i] == "}":
            i += 1

        if not header:
            continue
        lower_header = header.lower()
        if lower_header.startswith(("@media", "@supports")):
            if lower_header.startswith("@media") and "print" in lower_header:
                continue
            inner = scope_css(body, scope=scope)
            if inner.strip():
                out.append(f"{header} {{\n{inner}\n}}")
        elif lower_header.startswith(("@keyframes", "@-webkit-keyframes", "@font-face")):
            if body.strip():
                out.append(f"{header} {{{body}}}")
        elif lower_header.startswith("@"):
            continue
        else:
            scoped_sel = _scope_selector_group(header, scope=scope)
            if not scoped_sel:
                continue
            decls = _clean_declarations(body, is_root_scope=(scoped_sel == scope))
            if decls:
                out.append(f"{scoped_sel} {{ {decls}; }}")

    return "\n".join(out)


def _rewrite_css_urls(
    css_text: str,
    stylesheet_url: str,
    client: ConfluenceClient,
    archive_dir: Path,
    downloaded_css_assets: dict[str, str],
    *,
    download_assets: bool,
) -> str:
    """Rewrite ``url(...)`` inside *css_text* to local ``../assets/css/...`` files (or strip external URLs)."""

    def replace(match: re.Match[str]) -> str:
        raw = match.group(1).strip().strip("\"'").strip()
        if not raw or raw.startswith("#"):
            return match.group(0)
        if raw.startswith("data:"):
            return f'url("{raw}")'
        if not download_assets:
            return 'url("data:image/gif;base64,R0lGODlhAQABAAAAACw=")'

        resolved = urljoin(stylesheet_url, raw)
        if raw.startswith("/"):
            resolved = client.resolve_url(raw)
        if not client.is_same_origin(resolved):
            return 'url("data:image/gif;base64,R0lGODlhAQABAAAAACw=")'

        if resolved in downloaded_css_assets:
            rel = downloaded_css_assets[resolved]
            return f'url("../{rel}")' if rel else 'url("data:image/gif;base64,R0lGODlhAQABAAAAACw=")'

        tmp = archive_dir / "assets" / "css" / f"_tmp_{hashlib.sha256(resolved.encode()).hexdigest()[:12]}"
        try:
            _, content_type = client.download(resolved, tmp, reject_html=True)
            fname = _asset_filename(resolved, content_type)
            rel = f"assets/css/{fname}"
            final = archive_dir / rel
            final.parent.mkdir(parents=True, exist_ok=True)
            tmp.replace(final)
            downloaded_css_assets[resolved] = rel
            return f'url("../{rel}")'
        except ConfluenceError:
            tmp.unlink(missing_ok=True)
            downloaded_css_assets[resolved] = ""
            return 'url("data:image/gif;base64,R0lGODlhAQABAAAAACw=")'

    return _CSS_URL_RE.sub(replace, css_text)


def extract_webresource_css_urls(body: dict[str, Any]) -> list[str]:
    """Extract plugin CSS URLs from ``body.export_view.webresource`` and ``body.view.webresource``."""
    urls: list[str] = []
    if not isinstance(body, dict):
        return urls
    for rep in ("export_view", "view"):
        block = body.get(rep)
        if not isinstance(block, dict):
            continue
        wr = block.get("webresource")
        if not isinstance(wr, dict):
            continue
        for container in (wr.get("superbatch"), wr):
            if not isinstance(container, dict):
                continue
            css_uris = (container.get("uris") or {}).get("css")
            if isinstance(css_uris, list):
                urls.extend(str(u).strip() for u in css_uris if isinstance(u, str) and u.strip())
            elif isinstance(css_uris, str) and css_uris.strip():
                urls.append(css_uris.strip())
            tags_css = (container.get("tags") or {}).get("css")
            if isinstance(tags_css, str) and tags_css:
                for m in _LINK_HREF_RE.finditer(tags_css):
                    href = (m.group(1) or m.group(2) or "").strip()
                    if href:
                        urls.append(href)
    return list(dict.fromkeys(urls))


class SpaceCssCollector:
    """Incrementally harvests, deduplicates and scopes Confluence & plugin CSS across every page in a space.

    Unlike harvesting ``styled_view`` on a single page, collecting ``webresource.uris.css``
    from every exported page captures CSS bundles for add-ons that appear only on a subset
    of pages (Aura, Navitabs, Code Block, Requirement Yogi, Gliffy, Scroll...).
    """

    MAX_STYLESHEETS = 80

    def __init__(
        self,
        client: ConfluenceClient,
        archive_dir: Path,
        state_dir: Path,
        *,
        download_assets: bool = True,
    ) -> None:
        self.client = client
        self.archive_dir = archive_dir
        self.sheets_dir = state_dir / "css_sheets"
        self.sheets_dir.mkdir(parents=True, exist_ok=True)
        self.index_file = state_dir / "css_index.json"
        self.download_assets = download_assets
        self._state: dict[str, Any] = (
            read_json(self.index_file)
            if self.index_file.is_file()
            else {"urls": {}, "inline_hashes": [], "order": [], "css_assets": {}}
        )

    def _save(self) -> None:
        atomic_write_json(self.index_file, self._state)

    def _add_sheet_url(self, href: str, depth: int = 0) -> None:
        if depth > 1 or len(self._state["urls"]) >= self.MAX_STYLESHEETS:
            return
        full_url = self.client.resolve_url(href)
        if full_url in self._state["urls"] or not self.client.is_same_origin(full_url):
            return
        try:
            raw_css = self.client.get_text(full_url)
        except ConfluenceError as exc:
            self._state["urls"][full_url] = None
            self._save()
            log.debug("Could not download stylesheet %s: %s", full_url, exc)
            return

        # Follow one level of @import statements before scoping
        for imp in _CSS_IMPORT_RE.finditer(raw_css):
            imp_url = (imp.group("u1") or imp.group("u2") or "").strip().strip("\"'").strip()
            if imp_url:
                resolved_imp = (
                    self.client.resolve_url(imp_url) if imp_url.startswith("/") else urljoin(full_url, imp_url)
                )
                self._add_sheet_url(resolved_imp, depth + 1)

        rewritten = _rewrite_css_urls(
            raw_css,
            full_url,
            self.client,
            self.archive_dir,
            self._state["css_assets"],
            download_assets=self.download_assets,
        )
        scoped = scope_css(rewritten).strip()
        sheet_name = None
        if scoped:
            digest = hashlib.sha256(full_url.encode("utf-8")).hexdigest()[:12]
            sheet_name = f"url_{digest}.css"
            atomic_write_bytes(self.sheets_dir / sheet_name, (scoped + "\n").encode("utf-8"))
            self._state["order"].append(sheet_name)
        self._state["urls"][full_url] = sheet_name
        self._save()

    def _add_inline_css(self, inline_css: str) -> None:
        digest = hashlib.sha256(inline_css.encode("utf-8")).hexdigest()[:12]
        if digest in self._state["inline_hashes"]:
            return
        rewritten = _rewrite_css_urls(
            inline_css,
            self.client.base_url + "/",
            self.client,
            self.archive_dir,
            self._state["css_assets"],
            download_assets=self.download_assets,
        )
        scoped = scope_css(rewritten).strip()
        if scoped:
            sheet_name = f"inline_{digest}.css"
            atomic_write_bytes(self.sheets_dir / sheet_name, (scoped + "\n").encode("utf-8"))
            self._state["order"].append(sheet_name)
        self._state["inline_hashes"].append(digest)
        self._save()

    def collect_from_styled_view(self, styled_view_html: str) -> None:
        if not styled_view_html:
            return
        parser = _StyledViewCssParser()
        parser.feed(styled_view_html)
        parser.close()
        for url in parser.stylesheet_urls[:25]:
            self._add_sheet_url(url)
        for inline_css in parser.inline_styles:
            self._add_inline_css(inline_css)

    def collect_from_webresource(self, body: dict[str, Any]) -> None:
        for url in extract_webresource_css_urls(body):
            self._add_sheet_url(url)

    def write_combined_css(self, target: Path | None = None) -> Path:
        out_path = target or (self.archive_dir / "viewer" / "confluence_plugins.css")
        blocks = [
            "/* Confluence Data Center & plugin stylesheets harvested across space pages (scoped to .wiki-content). */"
        ]
        for sheet_name in self._state["order"]:
            sheet_path = self.sheets_dir / sheet_name
            if sheet_path.is_file():
                text = sheet_path.read_text(encoding="utf-8").strip()
                if text:
                    blocks.append(text)
        atomic_write_bytes(out_path, ("\n\n".join(blocks) + "\n").encode("utf-8"))
        return out_path


def harvest_styled_view_css(
    styled_view_html: str,
    client: ConfluenceClient,
    archive_dir: Path,
    *,
    download_assets: bool = True,
) -> Path:
    """Download, rewrite and scope Confluence + plugin CSS into ``viewer/confluence_plugins.css``."""
    collector = SpaceCssCollector(
        client,
        archive_dir,
        archive_dir.parent / "state",
        download_assets=download_assets,
    )
    collector.collect_from_styled_view(styled_view_html)
    return collector.write_combined_css()
