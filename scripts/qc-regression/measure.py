#!/usr/bin/env python3
"""
Ninja QC measurer: independent structural metrics for a remediated PDF.

Reads only the PDF files (no Ninja code, no database, no network) and reports
counts that track the QC findings: alt text coverage and quality signals,
figure content, tables, lists, headings, running heads, reading order and
document-level settings.

Usage:
  python measure.py --output remediated.pdf [--source source.pdf] --json out.json
                    [--metrics-only]

JSON layout:
  "metrics"         flat numeric counts for the output PDF (safe to commit:
                    no extracted text)
  "source_metrics"  the same counts for the source PDF, when --source is given
  "delta"           output minus source for selected metrics
  "details"         page numbers and alt-text samples (contains document
                    content: keep outside git; omitted with --metrics-only)

Exit code 0 on success, 2 on bad arguments, 1 on a file that cannot be read.
"""
import argparse
import hashlib
import json
import re
import sys
from collections import Counter, defaultdict

import pikepdf

VERSION = "0.7"

STANDARD_TYPES = {
    "Document", "Part", "Art", "Sect", "Div", "BlockQuote", "Caption", "TOC", "TOCI",
    "Index", "NonStruct", "Private", "P", "H", "H1", "H2", "H3", "H4", "H5", "H6",
    "L", "LI", "Lbl", "LBody", "Table", "TR", "TH", "TD", "THead", "TBody", "TFoot",
    "Span", "Quote", "Note", "Reference", "BibEntry", "Code", "Link", "Annot",
    "Ruby", "RB", "RT", "RP", "Warichu", "WT", "WP", "Figure", "Formula", "Form",
    "Artifact",
}

# Words that describe image damage or decoding noise rather than content.
NOISE_PATTERNS = [
    r"scan ?lines?", r"\bnoise\b", r"\bnoisy\b", r"\bstatic\b", r"pixelat", r"glitch",
    r"corrupt", r"distorted", r"\bstripe[sd]?\b", r"\bstriped\b",
    r"horizontal (?:lines|bands|stripes)", r"vertical (?:lines|bands|stripes)",
    r"random (?:pattern|lines|dots)", r"abstract pattern", r"blank image",
    r"\bblurry\b", r"\bgarbled\b",
]
NOISE_RE = re.compile("|".join(NOISE_PATTERNS), re.I)
GENERIC_RE = re.compile(
    r"^\s*(?:an?\s+)?(?:image|figure|picture|graphic|photo|photograph|diagram|chart|"
    r"illustration|icon|logo|img)(?:\s*[\d.]+)?\s*\.?\s*$", re.I)
FILENAME_RE = re.compile(r"\.(?:png|jpe?g|gif|tiff?|bmp|eps|ai|psd)\b", re.I)

MARGIN_BAND = 0.10          # top/bottom fraction of the page treated as header/footer
RUNNING_HEAD_MIN_PAGES = 4  # a margin string repeated on this many pages is a running head
FLOAT_SHARE = 0.05          # top-level block smaller than this share of the tree is a float
# top_level_floats is meaningless on a flat main flow (every block is "small"):
# skipped when the flow has more than this many top-level blocks and none of
# them is a grouping element.
FLAT_TREE_MIN_BLOCKS = 50
GROUPING_ROLES = {"Part", "Art", "Sect", "Div"}
TABLE_LABEL_IN_RE = re.compile(rb"\bTable\s+\d+(?:\.\d+)?\b")
TABLE_LABEL_START_RE = re.compile(rb"\s*Table\s+\d+(?:\.\d+)?\b")
PAGE_NUM_RE = re.compile(rb"^\s*(?:\d{1,4}|[ivxlcdm]{1,7})\s*$", re.I)


def sha256(path):
    h = hashlib.sha256()
    with open(path, "rb") as f:
        for chunk in iter(lambda: f.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()


def mat_mul(a, b):
    return [
        a[0] * b[0] + a[1] * b[2], a[0] * b[1] + a[1] * b[3],
        a[2] * b[0] + a[3] * b[2], a[2] * b[1] + a[3] * b[3],
        a[4] * b[0] + a[5] * b[2] + b[4], a[4] * b[1] + a[5] * b[3] + b[5],
    ]


def nums(ops):
    return [float(x) for x in ops]


def norm_margin(b):
    """Normalise header/footer text for repetition matching: drop digits and spaces."""
    return re.sub(rb"[\d\s]+", b"", b.lower())


def attribute_dicts(n):
    """The attribute dictionaries of a structure element.

    /A may be a single dictionary, an array of dictionaries (optionally each
    followed by a revision number), or references to either. Ninja's own
    writer always emits the array form, so a reader that only accepts a bare
    dictionary misses every attribute Ninja writes.
    """
    a = n.get("/A")
    if a is None:
        return []
    items = list(a) if isinstance(a, pikepdf.Array) else [a]
    return [x for x in items if isinstance(x, pikepdf.Dictionary)]


def table_attribute(n, key):
    """Value of a /Table-owner attribute (e.g. /Scope, /Summary), or None."""
    for d in attribute_dicts(n):
        if str(d.get("/O", "")) == "/Table" and key in d:
            return d[key]
    return None


def string_bytes(operands):
    out = b""
    for a in operands:
        if isinstance(a, pikepdf.String):
            out += bytes(a)
        elif isinstance(a, pikepdf.Array):
            for x in a:
                if isinstance(x, pikepdf.String):
                    out += bytes(x)
                else:
                    try:
                        if float(x) < -200:
                            out += b" "
                    except (TypeError, ValueError):
                        pass
    return out


class PageScan:
    """One pass over a page content stream: marked content, text, images, paths."""

    def __init__(self, page, pageno):
        self.pageno = pageno
        self.mcid = defaultdict(lambda: {"text": b"", "image": 0, "vector": 0, "form": 0})
        self.text_ops = Counter()        # tagged / artifact / untagged
        self.image_draws = 0
        # Marked-content nesting defects in the page content stream itself
        # (Form XObject contents are not descended into):
        #   nested_mcid: an MCID-bearing BDC opened inside another one --
        #     the inner content then belongs to two structure elements.
        #   artifact_in_tagged: an /Artifact sequence opened inside an
        #     MCID-bearing one (PDF/UA, Matterhorn 01-003).
        self.nested_mcid = 0
        self.artifact_in_tagged = 0
        # Non-blank text shows inside /Artifact whose baseline lies between
        # the header and footer bands (MARGIN_BAND): body text hidden from
        # assistive technology as decoration (QC T5 page 148).
        self.artifact_body_runs = 0
        self._margin_raw = []            # (y, state, bytes) per text show in the margin bands
        self.margin = []                 # (state, line bytes) per header/footer line
        box = page.obj.get("/CropBox", page.obj.get("/MediaBox", [0, 0, 612, 792]))
        try:
            x0, y0, x1, y1 = [float(v) for v in box]
        except Exception:
            x0, y0, x1, y1 = 0, 0, 612, 792
        self.y0, self.h = min(y0, y1), abs(y1 - y0) or 792
        self._scan(page)
        lines = {}
        for y, state, b in self._margin_raw:
            key = next((k for k in lines if abs(k - y) <= 2), y)
            st, txt = lines.get(key, (None, b""))
            # a line counts as tagged if any of its pieces is tagged content
            if st != "tagged":
                st = state if st in (None, "artifact") or state == "tagged" else st
            lines[key] = (st, txt + b)
        self.margin = [lines[k] for k in sorted(lines)]

    def _state(self, stack):
        if any(s == "artifact" for s in stack):
            return "artifact", None
        for s in reversed(stack):
            if isinstance(s, int):
                return "tagged", s
        return "untagged", None

    def _scan(self, page):
        try:
            ops = pikepdf.parse_content_stream(page)
        except Exception:
            return
        resources = page.obj.get("/Resources", pikepdf.Dictionary())
        xobjs = resources.get("/XObject", pikepdf.Dictionary())
        props = resources.get("/Properties", pikepdf.Dictionary())
        stack = []
        ctm = [1, 0, 0, 1, 0, 0]
        gs = []
        tm = tlm = [1, 0, 0, 1, 0, 0]
        leading = 0.0
        for operands, op in ops:
            o = str(op)
            if o == "BDC":
                tag = str(operands[0]) if operands else ""
                p = operands[1] if len(operands) > 1 else None
                if isinstance(p, pikepdf.Name):
                    p = props.get(p)
                m = None
                if isinstance(p, pikepdf.Dictionary) and "/MCID" in p:
                    try:
                        m = int(p.MCID)
                    except Exception:
                        m = None
                inside_mcid = any(isinstance(s, int) for s in stack)
                if tag == "/Artifact":
                    self.artifact_in_tagged += inside_mcid
                    stack.append("artifact")
                else:
                    self.nested_mcid += inside_mcid and m is not None
                    stack.append(m if m is not None else "other")
            elif o == "BMC":
                is_artifact = bool(operands) and str(operands[0]) == "/Artifact"
                if is_artifact:
                    self.artifact_in_tagged += any(isinstance(s, int) for s in stack)
                stack.append("artifact" if is_artifact else "other")
            elif o == "EMC":
                if stack:
                    stack.pop()
            elif o == "q":
                gs.append(list(ctm))
            elif o == "Q":
                if gs:
                    ctm = gs.pop()
            elif o == "cm":
                try:
                    ctm = mat_mul(nums(operands), ctm)
                except Exception:
                    pass
            elif o == "BT":
                tm = tlm = [1, 0, 0, 1, 0, 0]
            elif o == "Tm":
                try:
                    tm = tlm = nums(operands)
                except Exception:
                    pass
            elif o in ("Td", "TD"):
                try:
                    tx, ty = nums(operands)
                    if o == "TD":
                        leading = -ty
                    tm = tlm = mat_mul([1, 0, 0, 1, tx, ty], tlm)
                except Exception:
                    pass
            elif o == "TL":
                try:
                    leading = float(operands[0])
                except Exception:
                    pass
            elif o in ("T*", "'", '"'):
                tm = tlm = mat_mul([1, 0, 0, 1, 0, -leading], tlm)
            if o in ("Tj", "TJ", "'", '"'):
                state, m = self._state(stack)
                self.text_ops[state] += 1
                s = string_bytes(operands)
                if m is not None:
                    self.mcid[m]["text"] += s
                y = mat_mul(tm, ctm)[5]
                rel = (y - self.y0) / self.h
                in_margin = rel < MARGIN_BAND or rel > 1 - MARGIN_BAND
                if in_margin and s.strip():
                    self._margin_raw.append((round(y), state, s))
                elif state == "artifact" and s.strip():
                    self.artifact_body_runs += 1
            elif o == "Do":
                state, m = self._state(stack)
                xo = xobjs.get(operands[0]) if operands else None
                sub = str(xo.get("/Subtype")) if xo is not None else ""
                if sub == "/Image":
                    self.image_draws += 1
                    if m is not None:
                        self.mcid[m]["image"] += 1
                elif sub == "/Form" and m is not None:
                    self.mcid[m]["form"] += 1
            elif o == "INLINE IMAGE":
                self.image_draws += 1
                state, m = self._state(stack)
                if m is not None:
                    self.mcid[m]["image"] += 1
            elif o in ("f", "F", "f*", "B", "B*", "b", "b*", "S", "s", "sh"):
                state, m = self._state(stack)
                if m is not None:
                    self.mcid[m]["vector"] += 1


class Doc:
    def __init__(self, path):
        self.path = path
        self.pdf = pikepdf.open(path)
        self.pages = list(self.pdf.pages)
        self.pg = {p.obj.objgen: i + 1 for i, p in enumerate(self.pages)}
        self._scans = {}
        root = self.pdf.Root
        self.str_root = root.get("/StructTreeRoot")
        self.rolemap = {}
        if self.str_root is not None:
            rm = self.str_root.get("/RoleMap", pikepdf.Dictionary())
            self.rolemap = {str(k)[1:]: str(v)[1:] for k, v in rm.items()}
        self.mcid_page = self._parent_tree_pages()

    def _parent_tree_pages(self):
        """Map (element objgen, mcid) -> page number via the ParentTree, so content
        under elements with no /Pg anywhere in their ancestry can still be found."""
        res = {}
        if self.str_root is None or "/ParentTree" not in self.str_root:
            return res
        nums = {}

        def collect(node, depth=0):
            if depth > 30 or not isinstance(node, pikepdf.Dictionary):
                return
            if "/Nums" in node:
                arr = node.Nums
                for i in range(0, len(arr) - 1, 2):
                    try:
                        nums[int(arr[i])] = arr[i + 1]
                    except Exception:
                        pass
            for k in node.get("/Kids", []) or []:
                collect(k, depth + 1)

        collect(self.str_root.ParentTree)
        for i, p in enumerate(self.pages):
            sp = p.obj.get("/StructParents")
            if sp is None:
                continue
            arr = nums.get(int(sp))
            if not isinstance(arr, pikepdf.Array):
                continue
            for mcid, el in enumerate(arr):
                if isinstance(el, pikepdf.Dictionary) and el.objgen != (0, 0):
                    res[(el.objgen, mcid)] = i + 1
        return res

    def scan(self, pageno):
        if pageno not in self._scans:
            self._scans[pageno] = PageScan(self.pages[pageno - 1], pageno)
        return self._scans[pageno]

    def role(self, s):
        seen = set()
        while s in self.rolemap and s not in seen and s not in STANDARD_TYPES:
            seen.add(s)
            s = self.rolemap[s]
        return s

    # ---- structure tree walk -------------------------------------------------
    def walk(self):
        """Yield element records in document (tree) order."""
        out = []
        self.unresolved_pg = 0
        self.pg_from_parent_tree = 0
        if self.str_root is None:
            self.elements = out
            return out
        visited = set()

        def kids_of(n):
            k = n.get("/K")
            if k is None:
                return []
            return list(k) if isinstance(k, pikepdf.Array) else [k]

        def rec(n, parent_role, inherited_pg, depth):
            if not isinstance(n, pikepdf.Dictionary) or "/S" not in n:
                return None
            og = n.objgen
            if og != (0, 0):
                if og in visited:
                    return None
                visited.add(og)
            raw = str(n.S)[1:]
            r = self.role(raw)
            pgref = n.get("/Pg")
            pg = self.pg.get(pgref.objgen) if pgref is not None else inherited_pg
            scope = table_attribute(n, "/Scope")
            scope_value = str(scope) if scope is not None else None
            summary = table_attribute(n, "/Summary")
            summary_value = str(summary) if summary is not None and str(summary).strip() else None
            e = {"raw": raw, "role": r, "parent": parent_role, "page": pg, "depth": depth,
                 "alt": str(n.Alt) if "/Alt" in n else None,
                 "actual": str(n.ActualText) if "/ActualText" in n else None,
                 "scope": scope_value,
                 "summary": summary_value,
                 "summary_legacy_key": "/Summary" in n,
                 "mcrs": [], "objr": 0, "children": [], "size": 1, "index": len(out)}
            out.append(e)
            for k in kids_of(n):
                if isinstance(k, pikepdf.Dictionary):
                    if "/S" in k:
                        c = rec(k, r, pg, depth + 1)
                        if c is not None:
                            e["children"].append(c)
                            e["size"] += c["size"]
                    elif "/MCID" in k:
                        kp = k.get("/Pg")
                        kpg = self.pg.get(kp.objgen) if kp is not None else pg
                        mc = int(k.MCID)
                        if kpg is None:
                            kpg = self.mcid_page.get((og, mc))
                            self.unresolved_pg += kpg is None
                            self.pg_from_parent_tree += kpg is not None
                        e["mcrs"].append((kpg, mc))
                    elif str(k.get("/Type", "")) == "/OBJR":
                        e["objr"] += 1
                else:
                    try:
                        mc = int(k)
                    except Exception:
                        continue
                    kpg = pg
                    if kpg is None:
                        kpg = self.mcid_page.get((og, mc))
                        self.unresolved_pg += kpg is None
                        self.pg_from_parent_tree += kpg is not None
                    e["mcrs"].append((kpg, mc))
            return e

        for k in kids_of(self.str_root):
            rec(k, None, None, 0)
        self.elements = out
        return out

    def mcids_under(self, e):
        res = list(e["mcrs"])
        for c in e["children"]:
            res += self.mcids_under(c)
        return res

    def first_page(self, e):
        for p, _ in self.mcids_under(e):
            if p:
                return p
        return e["page"]


def resolve_dest_page(d, dest, depth=0):
    """Page number (1-based) a destination or GoTo action points at, else None."""
    if dest is None or depth > 5:
        return None
    if isinstance(dest, pikepdf.Dictionary):
        if "/D" in dest:
            return resolve_dest_page(d, dest.D, depth + 1)
        return None
    if isinstance(dest, pikepdf.Array):
        if len(dest) == 0:
            return None
        target = dest[0]
        if isinstance(target, pikepdf.Dictionary):
            return d.pg.get(target.objgen)
        return None
    if isinstance(dest, (pikepdf.Name, pikepdf.String, str)):
        key = str(dest)
        root = d.pdf.Root
        try:
            if "/Names" in root and "/Dests" in root.Names:
                tree = pikepdf.NameTree(root.Names.Dests)
                if key in tree:
                    return resolve_dest_page(d, tree[key], depth + 1)
            if "/Dests" in root:
                name_key = key if key.startswith("/") else "/" + key
                if name_key in root.Dests:
                    return resolve_dest_page(d, root.Dests[name_key], depth + 1)
        except Exception:
            return None
    return None


def outline_entries(d):
    """(depth, page) for every outline item, in reading (pre-)order."""
    out = []
    try:
        # Iterative, not a recursive closure: a self-referencing closure
        # keeps the Doc alive until GC, and Windows can't delete the file.
        with d.pdf.open_outline() as ol:
            stack = [(it, 0) for it in reversed(list(ol.root))]
            while stack:
                it, depth = stack.pop()
                page = resolve_dest_page(d, it.destination)
                if page is None and it.action is not None:
                    page = resolve_dest_page(d, it.action)
                out.append((depth, page))
                stack.extend((c, depth + 1) for c in reversed(list(it.children)))
    except Exception:
        pass
    return out


def heading_outline(levels):
    """The outline the headings imply: each heading nested under the nearest
    earlier heading of a lower level. levels: [(level, page)] in tree order."""
    out = []
    stack = []
    for lv, page in levels:
        while stack and stack[-1] >= lv:
            stack.pop()
        out.append((len(stack), page))
        stack.append(lv)
    return out


LCS_MAX_CELLS = 4_000_000  # beyond this the outline comparison is skipped (memory)


def sequence_mismatch(a, b):
    """Items of a and of b left out of their longest common subsequence, or
    None when the two are too long to compare after trimming the common
    prefix and suffix."""
    lo = 0
    while lo < len(a) and lo < len(b) and a[lo] == b[lo]:
        lo += 1
    hi_a, hi_b = len(a), len(b)
    while hi_a > lo and hi_b > lo and a[hi_a - 1] == b[hi_b - 1]:
        hi_a -= 1
        hi_b -= 1
    a, b = a[lo:hi_a], b[lo:hi_b]
    n, k = len(a), len(b)
    if n * k > LCS_MAX_CELLS:
        return None
    dp = [[0] * (k + 1) for _ in range(n + 1)]
    for i in range(n - 1, -1, -1):
        for j in range(k - 1, -1, -1):
            dp[i][j] = dp[i + 1][j + 1] + 1 if a[i] == b[j] else max(dp[i + 1][j], dp[i][j + 1])
    ua, ub = [], []
    i = j = 0
    while i < n and j < k:
        if a[i] == b[j]:
            i += 1
            j += 1
        elif dp[i + 1][j] >= dp[i][j + 1]:
            ua.append(a[i])
            i += 1
        else:
            ub.append(b[j])
            j += 1
    return ua + list(a[i:]), ub + list(b[j:])


def measure(path, source_doc=None):
    d = Doc(path)
    els = d.walk()
    m = {}
    det = {}
    root = d.pdf.Root

    # ---- document level ------------------------------------------------------
    m["pages"] = len(d.pages)
    m["has_struct_tree"] = int(d.str_root is not None)
    m["struct_elements"] = len(els)
    m["mcrs_page_from_parent_tree_only"] = d.pg_from_parent_tree
    m["mcrs_page_unresolved"] = d.unresolved_pg
    m["nonstandard_roles_unmapped"] = sum(1 for e in els if e["role"] not in STANDARD_TYPES)
    info_title = ""
    try:
        meta = d.pdf.open_metadata()
        info_title = str(meta.get("dc:title", "") or "")
        xmp = str(meta)
    except Exception:
        xmp = ""
    if not info_title and "/Info" in d.pdf.trailer and "/Title" in d.pdf.trailer.Info:
        info_title = str(d.pdf.trailer.Info.Title)
    m["has_title"] = int(bool(info_title.strip()))
    m["title_looks_like_filename"] = int(bool(re.search(r"\.(?:pdf|indd|docx?)\b|_\d{5,}", info_title, re.I)))
    vp = root.get("/ViewerPreferences", pikepdf.Dictionary())
    m["display_doc_title"] = int(bool(vp.get("/DisplayDocTitle", False)))
    m["has_lang"] = int(bool(str(root.get("/Lang", "")).strip()))
    mi = root.get("/MarkInfo", pikepdf.Dictionary())
    m["marked"] = int(bool(mi.get("/Marked", False)))
    m["pdfua_identifier"] = int("pdfuaid" in xmp)
    # A PDF/X conformance claim (Info GTS_PDFX* keys, or the XMP pdfx/pdfxid
    # properties) carried over from a print source. Ninja rewrites the file
    # as PDF 1.7 with a structure tree, so the claim is no longer true.
    info = d.pdf.trailer.get("/Info", pikepdf.Dictionary())
    info_pdfx = any(k in info for k in ("/GTS_PDFXVersion", "/GTS_PDFXConformance"))
    m["pdfx_claim"] = int(info_pdfx or bool(re.search(r"GTS_PDFX|pdfxid:", xmp)))
    m["pages_without_tabs_s"] = sum(1 for p in d.pages if str(p.obj.get("/Tabs", "")) != "/S")
    m["has_page_labels"] = int("/PageLabels" in root)
    outline = outline_entries(d)
    m["bookmarks"] = len(outline)
    m["bookmarks_top_level"] = sum(1 for depth, _ in outline if depth == 0)

    # ---- content tagging (page scans) ----------------------------------------
    text_ops = Counter()
    image_draws = 0
    margin_by_page = {}
    nested_mcid = Counter()
    artifact_in_tagged = Counter()
    artifact_body = Counter()
    for i in range(1, len(d.pages) + 1):
        sc = d.scan(i)
        text_ops.update(sc.text_ops)
        image_draws += sc.image_draws
        margin_by_page[i] = sc.margin
        if sc.nested_mcid:
            nested_mcid[i] = sc.nested_mcid
        if sc.artifact_in_tagged:
            artifact_in_tagged[i] = sc.artifact_in_tagged
        if sc.artifact_body_runs:
            artifact_body[i] = sc.artifact_body_runs
    m["nested_mcid_spans"] = sum(nested_mcid.values())
    m["artifact_inside_tagged"] = sum(artifact_in_tagged.values())
    det["nested_mcid_spans_pages"] = sorted(nested_mcid)
    det["artifact_inside_tagged_pages"] = sorted(artifact_in_tagged)
    m["artifact_body_text_runs"] = sum(artifact_body.values())
    m["artifact_body_text_pages"] = len(artifact_body)
    det["artifact_body_text_runs_pages"] = [{"page": p, "runs": n} for p, n in artifact_body.most_common()]
    m["text_ops_tagged"] = text_ops["tagged"]
    m["text_ops_artifact"] = text_ops["artifact"]
    m["text_ops_untagged"] = text_ops["untagged"]
    m["image_draws"] = image_draws
    annots = 0
    annots_untagged = 0
    links_without_contents = 0
    for p in d.pages:
        for a in p.obj.get("/Annots", []) or []:
            try:
                if str(a.get("/Subtype")) in ("/Popup",):
                    continue
                annots += 1
                if "/StructParent" not in a:
                    annots_untagged += 1
                # Real gap, found live (T1's corpus run, 2026-11-28): every
                # Link annotation Ninja's own link-creation fixes built had
                # no /Contents accessible description at all. Only checks
                # /Contents, not the enclosing struct element's own /Alt
                # (the full MATTERHORN-28-004 "neither" condition) --
                # deliberately narrower, matching exactly what "each
                # auto-created link gets a meaningful /Contents" asks for.
                if str(a.get("/Subtype")) == "/Link":
                    contents = a.get("/Contents")
                    if contents is None or str(contents) == "":
                        links_without_contents += 1
            except Exception:
                pass
    m["annotations"] = annots
    m["annotations_without_struct_parent"] = annots_untagged
    m["links_without_contents"] = links_without_contents

    # ---- running heads and page numbers --------------------------------------
    pages_for = defaultdict(set)
    for pno, items in margin_by_page.items():
        for state, s in items:
            key = norm_margin(s)
            if len(key) >= 3:
                pages_for[key].add(pno)
    heads = {k for k, v in pages_for.items() if len(v) >= RUNNING_HEAD_MIN_PAGES}
    rh_tagged_pages, pn_tagged_pages, rh_untagged_pages = set(), set(), set()
    for pno, items in margin_by_page.items():
        for state, s in items:
            if state == "artifact":
                continue
            if norm_margin(s) in heads:
                (rh_tagged_pages if state == "tagged" else rh_untagged_pages).add(pno)
            elif PAGE_NUM_RE.match(s):
                if state == "tagged":
                    pn_tagged_pages.add(pno)
    m["running_head_strings"] = len(heads)
    m["pages_running_head_tagged_as_content"] = len(rh_tagged_pages)
    m["pages_running_head_untagged"] = len(rh_untagged_pages)
    m["pages_page_number_tagged_as_content"] = len(pn_tagged_pages)
    det["pages_running_head_tagged_as_content"] = sorted(rh_tagged_pages)
    det["pages_page_number_tagged_as_content"] = sorted(pn_tagged_pages)

    # ---- figures -------------------------------------------------------------
    figs = [e for e in els if e["role"] == "Figure"]
    m["figures"] = len(figs)
    fig_rows = []
    parent_of = {c["index"]: e for e in els for c in e["children"]}

    def own_text(e):
        out = b""
        for p, mcid in d.mcids_under(e):
            r = d.scan(p).mcid.get(mcid) if p else None
            if r:
                out += r["text"]
        return out

    labelled_table = []
    content_kinds = Counter()
    alt_norm = Counter()
    for e in figs:
        mc = d.mcids_under(e)
        img = vec = frm = 0
        txt = b""
        for p, mcid in mc:
            if not p:
                continue
            r = d.scan(p).mcid.get(mcid)
            if r:
                img += r["image"]
                vec += r["vector"]
                frm += r["form"]
                txt += r["text"]
        if img:
            kind = "image"
        elif frm:
            kind = "form"
        elif vec:
            kind = "vector"
        elif txt.strip():
            kind = "text_only"
        elif e["objr"]:
            kind = "annotation"
        else:
            kind = "empty"
        content_kinds[kind] += 1
        # A Figure that is really a table: a "Table N" label either inside
        # its own tagged content (a caption swallowed into the Figure, as on
        # T1's Table 9.1) or starting an adjacent sibling element.
        # Known limitation: matched against raw content-stream string bytes,
        # not ToUnicode-decoded text, so a label set in a CID or custom-
        # encoded font is missed. Undercounts, never overcounts.
        sibs = parent_of[e["index"]]["children"] if e["index"] in parent_of else []
        pos = next((j for j, c in enumerate(sibs) if c is e), -1)
        neighbours = [sibs[j] for j in (pos - 1, pos + 1) if pos >= 0 and 0 <= j < len(sibs)]
        if TABLE_LABEL_IN_RE.search(txt) or any(TABLE_LABEL_START_RE.match(own_text(c)) for c in neighbours):
            labelled_table.append(d.first_page(e))
        alt = (e["alt"] or "").strip()
        if alt:
            alt_norm[re.sub(r"\W+", " ", alt.lower()).strip()] += 1
        fig_rows.append({"page": d.first_page(e), "kind": kind, "alt": alt,
                         "alt_len": len(alt), "has_actual_text": e["actual"] is not None})
    m["figures_labelled_table"] = len(labelled_table)
    det["figures_labelled_table_pages"] = sorted(p or 0 for p in labelled_table)
    with_alt = [r for r in fig_rows if r["alt"]]
    m["figures_with_alt"] = len(with_alt)
    m["figures_without_alt"] = len(fig_rows) - len(with_alt)
    for k in ("image", "form", "vector", "text_only", "annotation", "empty"):
        m[f"figures_content_{k}"] = content_kinds[k]
    noise = [r for r in with_alt if NOISE_RE.search(r["alt"])]
    generic = [r for r in with_alt if GENERIC_RE.match(r["alt"]) or FILENAME_RE.search(r["alt"]) or len(r["alt"]) < 5]
    dups = [r for r in with_alt if alt_norm[re.sub(r"\W+", " ", r["alt"].lower()).strip()] > 1]
    m["alt_noise_words"] = len(noise)
    m["alt_generic"] = len(generic)
    m["alt_duplicate"] = len(dups)
    m["alt_over_250_chars"] = sum(1 for r in with_alt if r["alt_len"] > 250)
    lens = sorted(r["alt_len"] for r in with_alt)
    m["alt_median_chars"] = lens[len(lens) // 2] if lens else 0
    det["figures"] = fig_rows
    det["alt_noise_words"] = [{"page": r["page"], "alt": r["alt"][:200]} for r in noise]
    det["alt_generic"] = [{"page": r["page"], "alt": r["alt"][:200]} for r in generic]
    det["alt_duplicate"] = [{"page": r["page"], "alt": r["alt"][:200]} for r in dups]
    det["figures_without_alt"] = [{"page": r["page"], "kind": r["kind"]} for r in fig_rows if not r["alt"]]
    det["figures_empty_or_text_only"] = [{"page": r["page"], "kind": r["kind"], "alt": r["alt"][:120]}
                                         for r in fig_rows if r["kind"] in ("empty", "text_only")]
    figs_per_page = Counter(r["page"] for r in fig_rows)
    imgs_per_page = {i: d.scan(i).image_draws for i in range(1, len(d.pages) + 1)}

    # ---- formulas ------------------------------------------------------------
    forms = [e for e in els if e["role"] == "Formula"]
    m["formulas"] = len(forms)
    m["formulas_without_alt"] = sum(1 for e in forms if not (e["alt"] or "").strip() and not e["actual"])

    # ---- tables --------------------------------------------------------------
    def has_desc(e, role):
        return any(c["role"] == role or has_desc(c, role) for c in e["children"])

    tables = [e for e in els if e["role"] == "Table"]
    m["tables"] = len(tables)
    m["tables_without_th"] = sum(1 for t in tables if not has_desc(t, "TH"))
    m["tables_without_tr"] = sum(1 for t in tables if not has_desc(t, "TR"))
    ths = [e for e in els if e["role"] == "TH"]
    m["th_without_scope"] = sum(1 for e in ths if not e["scope"])
    det["tables_without_th"] = [d.first_page(t) for t in tables if not has_desc(t, "TH")]
    # Acrobat's "Table summary" rule reads /Summary from the /Table-owner
    # attribute dictionary (/A << /O /Table /Summary (...) >>). A /Summary key
    # set directly on the element is not part of the format and is ignored
    # by checkers; it is counted separately so a fix can be seen moving
    # tables from one bucket to the other.
    m["tables_without_summary"] = sum(1 for t in tables if not t["summary"])
    m["tables_summary_legacy_key"] = sum(1 for t in tables if t["summary_legacy_key"])
    det["tables_without_summary"] = [d.first_page(t) for t in tables if not t["summary"]]

    # ---- lists ---------------------------------------------------------------
    lis = [e for e in els if e["role"] == "LI"]
    m["lists"] = sum(1 for e in els if e["role"] == "L")
    m["list_items"] = len(lis)
    m["li_not_in_l"] = sum(1 for e in lis if e["parent"] != "L")
    m["lists_without_li"] = sum(1 for e in els if e["role"] == "L" and not any(c["role"] in ("LI", "L") for c in e["children"]))
    det["li_not_in_l_pages"] = sorted({e["page"] or d.first_page(e) or 0 for e in lis if e["parent"] != "L"})
    # List legality beyond LI-in-L (ISO 32000-1 14.8.4.3.3, Acrobat's
    # "List items" rule): Lbl/LBody belong in an LI; an L holds only LI, L
    # or Caption; an LI holds only Lbl or LBody (a nested list goes inside
    # the LBody, not directly in the LI).
    lbl_lbody_bad = [e for e in els if e["role"] in ("Lbl", "LBody") and e["parent"] != "LI"]
    l_bad = [(e, c) for e in els if e["role"] == "L" for c in e["children"]
             if c["role"] not in ("LI", "L", "Caption")]
    li_bad = [(e, c) for e in lis for c in e["children"] if c["role"] not in ("Lbl", "LBody")]
    m["lbl_lbody_not_in_li"] = len(lbl_lbody_bad)
    m["l_illegal_children"] = len(l_bad)
    m["li_illegal_children"] = len(li_bad)
    det["lbl_lbody_not_in_li_pages"] = sorted({d.first_page(e) or 0 for e in lbl_lbody_bad})
    det["l_illegal_children"] = sorted({(d.first_page(e) or 0, c["role"]) for e, c in l_bad})
    det["li_illegal_children"] = sorted({(d.first_page(e) or 0, c["role"]) for e, c in li_bad})

    # ---- headings ------------------------------------------------------------
    levels = []
    for e in els:
        r = e["role"]
        if re.fullmatch(r"H[1-6]", r):
            levels.append((int(r[1]), d.first_page(e)))
    for i in range(1, 7):
        m[f"h{i}"] = sum(1 for lv, _ in levels if lv == i)
    m["h_generic"] = sum(1 for e in els if e["role"] == "H")
    skips = []
    prev = 0
    for lv, p in levels:
        if lv > prev + 1:
            skips.append({"page": p, "from": prev, "to": lv})
        prev = lv
    m["heading_level_skips"] = len(skips)
    det["heading_level_skips"] = skips[:50]
    # Outline vs headings: a bookmark per heading, nested the way the
    # headings nest, pointing at the heading's page. Entries on either side
    # with no counterpart in the other (longest common subsequence of
    # (depth, page) pairs) are mismatches. Ignores bookmark titles: heading
    # text is font-encoded bytes here, not reliably comparable.
    expected = heading_outline(levels)
    diff = sequence_mismatch(outline, expected)
    if diff is None:
        m["outline_heading_mismatch"] = None
        det["outline_heading_mismatch"] = {"skipped": "too large to compare",
                                           "bookmarks": len(outline), "headings": len(expected)}
    else:
        unmatched_outline, unmatched_headings = diff
        m["outline_heading_mismatch"] = len(unmatched_outline) + len(unmatched_headings)
        det["outline_heading_mismatch"] = {
            "bookmarks_without_heading": [{"depth": dp, "page": pg} for dp, pg in unmatched_outline[:50]],
            "headings_without_bookmark": [{"depth": dp, "page": pg} for dp, pg in unmatched_headings[:50]],
        }

    # ---- reading order -------------------------------------------------------
    # Main-flow level: descend from the root while there is a single wrapper element.
    tops = [e for e in els if e["depth"] == 0]
    while len(tops) == 1 and tops[0]["children"]:
        tops = tops[0]["children"]
    total = sum(t["size"] for t in tops) or 1
    m["top_level_blocks"] = len(tops)
    if len(tops) > FLAT_TREE_MIN_BLOCKS and not any(t["role"] in GROUPING_ROLES for t in tops):
        # Flat tree (e.g. an untagged source tagged block by block): the
        # share heuristic would call nearly every block a float. Reported as
        # skipped -- null, not a number -- so it can't gate anything.
        m["top_level_floats"] = None
        det["top_level_floats"] = {"skipped": "flat tree",
                                   "top_level_blocks": len(tops),
                                   "reason": f"more than {FLAT_TREE_MIN_BLOCKS} top-level blocks and none is "
                                             f"{'/'.join(sorted(GROUPING_ROLES))}"}
    else:
        floats = [t for t in tops if t["size"] < FLOAT_SHARE * total]
        m["top_level_floats"] = len(floats)
        det["top_level_floats"] = [{"role": t["raw"], "page": d.first_page(t), "elements": t["size"]} for t in floats]
    seq = []
    for e in els:
        for p, _ in e["mcrs"]:
            if p:
                seq.append(p)
                break
    back = 0
    back_pages = []
    hi = 0
    for p in seq:
        if p < hi - 1:          # allow page-boundary spill of one page
            back += 1
            if len(back_pages) < 50:
                back_pages.append({"page": p, "after_page": hi})
        hi = max(hi, p)
    m["reading_order_backward_jumps"] = back
    det["reading_order_backward_jumps"] = back_pages

    # ---- comparison with source ----------------------------------------------
    if source_doc is not None:
        src_figs = source_doc["_figs_per_page"]
        src_imgs = source_doc["_imgs_per_page"]
        src_tagged = source_doc["_has_tree"]
        extra = []
        for p, n in figs_per_page.items():
            ref = src_figs.get(p, 0) if src_tagged else src_imgs.get(p, 0)
            if p and n > max(ref, 1 if not src_tagged and src_imgs.get(p, 0) else ref):
                extra.append({"page": p, "output_figures": n, "source_reference": ref})
        m["pages_more_figures_than_source"] = len(extra)
        # Existing (e.g. publisher-written) alt text: did the output keep it?
        def nz(t):
            return re.sub(r"\W+", " ", t.lower()).strip()
        src_alts = source_doc["_alts"]
        out_alts = {nz(r["alt"]) for r in with_alt}
        lost = [a for a in src_alts if a not in out_alts]
        m["source_alt_texts"] = len(src_alts)
        m["source_alt_lost"] = len(lost)
        det["source_alt_lost"] = [a[:200] for a in lost[:100]]
        # Noise words only in alt text the source did not already have
        new_noise = [r for r in noise if nz(r["alt"]) not in src_alts]
        m["alt_noise_words_new"] = len(new_noise)
        det["alt_noise_words_new"] = [{"page": r["page"], "alt": r["alt"][:200]} for r in new_noise]
        det["pages_more_figures_than_source"] = sorted(extra, key=lambda x: x["page"])

    internal = {"_figs_per_page": dict(figs_per_page), "_imgs_per_page": imgs_per_page,
                "_has_tree": d.str_root is not None,
                "_alts": {re.sub(r"\W+", " ", r["alt"].lower()).strip() for r in with_alt}}
    return m, det, internal


DELTA_KEYS = ["figures", "figures_with_alt", "figures_without_alt", "tables_without_th", "li_not_in_l",
              "top_level_floats", "reading_order_backward_jumps", "pages_running_head_tagged_as_content",
              "text_ops_untagged", "bookmarks", "bookmarks_top_level", "outline_heading_mismatch", "heading_level_skips", "alt_noise_words",
              "th_without_scope", "tables_without_summary", "lbl_lbody_not_in_li", "l_illegal_children",
              "li_illegal_children", "nested_mcid_spans", "artifact_inside_tagged", "artifact_body_text_runs", "figures_labelled_table",
              "pdfx_claim"]


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--output", required=True, help="remediated PDF to measure")
    ap.add_argument("--source", help="source PDF (optional, enables comparisons)")
    ap.add_argument("--json", required=True, help="where to write the JSON result")
    ap.add_argument("--metrics-only", action="store_true", help="omit the details object")
    a = ap.parse_args()
    try:
        result = {"tool": "ninja-qc-measure", "version": VERSION}
        src_internal = None
        if a.source:
            sm, sdet, src_internal = measure(a.source)
            result["source"] = {"sha256": sha256(a.source), "pages": sm["pages"]}
            result["source_metrics"] = sm
        om, odet, _ = measure(a.output, src_internal)
        result["output"] = {"sha256": sha256(a.output), "pages": om["pages"]}
        result["metrics"] = om
        if a.source:
            result["delta"] = {k: om[k] - sm[k] for k in DELTA_KEYS
                               if om.get(k) is not None and sm.get(k) is not None}
        if not a.metrics_only:
            result["details"] = odet
    except (pikepdf.PdfError, OSError) as ex:
        print(f"cannot read PDF: {ex}", file=sys.stderr)
        return 1
    with open(a.json, "w", encoding="utf-8") as f:
        json.dump(result, f, indent=2, ensure_ascii=False)
    return 0


if __name__ == "__main__":
    sys.exit(main())
