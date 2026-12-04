"""Unit tests for measure.py's structural metrics, on synthetic PDFs only.

Run: python scripts/qc-regression/test_measure.py -v   (needs pikepdf)
"""
import gc
import os
import sys
import tempfile
import unittest

import pikepdf
from pikepdf import Array, Dictionary, Name, String

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import measure  # noqa: E402


def build_pdf(path):
    """One page, a small structure tree exercising every metric under test."""
    pdf = pikepdf.new()
    pdf.add_blank_page(page_size=(400, 600))
    page = pdf.pages[0]
    font = pdf.make_indirect(Dictionary(Type=Name.Font, Subtype=Name.Type1, BaseFont=Name.Helvetica))
    page.obj.Resources = Dictionary(Font=Dictionary(F1=font))
    content = b"""
/P <</MCID 0>> BDC BT /F1 10 Tf 50 500 Td (Table 1 Sales) Tj ET
  /Figure <</MCID 1>> BDC 0 0 10 10 re f EMC
  /Artifact BMC 0 0 5 5 re f EMC
EMC
/P <</MCID 2>> BDC BT /F1 10 Tf 50 400 Td (cell) Tj ET EMC
"""
    page.obj.Contents = pdf.make_stream(content)
    page.obj.StructParents = 0
    pg = page.obj

    def el(s, kids, **extra):
        d = Dictionary(Type=Name.StructElem, S=Name("/" + s), Pg=pg, K=Array(kids), **extra)
        return pdf.make_indirect(d)

    # Table: one TH with Scope in an /A ARRAY (Ninja's own writer shape), one
    # TH with no Scope; Summary as a legacy direct key, not in /A.
    th_scoped = el("TH", [], A=Array([Dictionary(O=Name.Table, Scope=Name.Column)]))
    th_bare = el("TH", [])
    tr = el("TR", [th_scoped, th_bare])
    table = el("Table", [tr], Summary=String("legacy"))
    # Second table with a proper attribute Summary (single dict /A).
    td = el("TD", [])
    tr2 = el("TR", [td])
    table2 = el("Table", [tr2], A=Dictionary(O=Name.Table, Summary=String("ok")))

    # Lists: LI > [LBody, L] (nested L directly in LI), L > P, Lbl under P.
    inner_li = el("LI", [el("LBody", [])])
    inner_l = el("L", [inner_li])
    li = el("LI", [el("LBody", []), inner_l])
    stray_p = el("P", [])
    lst = el("L", [li, stray_p])
    note = el("P", [el("Lbl", [])])

    # A Figure (MCID 1) whose preceding sibling P (MCID 0) starts "Table 1".
    # MCID 1 is opened inside MCID 0's span, and an Artifact inside that:
    # one nested-MCID and one artifact-inside-tagged occurrence.
    caption = el("P", [0])
    fig = el("Figure", [1])
    body = el("P", [2])

    doc = el("Document", [table, table2, lst, note, caption, fig, body])
    root = pdf.make_indirect(Dictionary(Type=Name.StructTreeRoot, K=Array([doc])))
    root.ParentTree = pdf.make_indirect(Dictionary(Nums=Array([0, Array([caption, fig, body])])))
    pdf.Root.StructTreeRoot = root
    pdf.Root.MarkInfo = Dictionary(Marked=True)
    pdf.trailer.Info = pdf.make_indirect(Dictionary(GTS_PDFXVersion=String("PDF/X-1:2001")))
    pdf.save(path)


class MeasureMetricsTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.tmp = tempfile.TemporaryDirectory()
        path = os.path.join(cls.tmp.name, "synthetic.pdf")
        build_pdf(path)
        cls.m, cls.det, _ = measure.measure(path)

    @classmethod
    def tearDownClass(cls):
        # The measured document can still hold the file open through a
        # reference cycle; Windows can't delete an open file.
        gc.collect()
        cls.tmp.cleanup()

    def test_scope_read_from_attribute_array(self):
        # Only the bare TH lacks Scope; the array-form /A one must count as scoped.
        self.assertEqual(self.m["th_without_scope"], 1)

    def test_table_summary_location(self):
        self.assertEqual(self.m["tables"], 2)
        self.assertEqual(self.m["tables_without_summary"], 1)
        self.assertEqual(self.m["tables_summary_legacy_key"], 1)

    def test_list_legality(self):
        self.assertEqual(self.m["li_not_in_l"], 0)
        self.assertEqual(self.m["li_illegal_children"], 1)   # L directly in LI
        self.assertEqual(self.m["l_illegal_children"], 1)    # P directly in L
        self.assertEqual(self.m["lbl_lbody_not_in_li"], 1)   # Lbl under P

    def test_marked_content_nesting(self):
        self.assertEqual(self.m["nested_mcid_spans"], 1)
        self.assertEqual(self.m["artifact_inside_tagged"], 1)

    def test_figure_labelled_table(self):
        self.assertEqual(self.m["figures_labelled_table"], 1)

    def test_pdfx_claim(self):
        self.assertEqual(self.m["pdfx_claim"], 1)


class ArtifactBodyTextTest(unittest.TestCase):
    """Artifact text between the header/footer bands counts; in the bands it doesn't."""

    def test_counts_artifact_text_in_the_body_only(self):
        with tempfile.TemporaryDirectory() as tmp:
            path = os.path.join(tmp, "artifact.pdf")
            pdf = pikepdf.new()
            pdf.add_blank_page(page_size=(400, 600))
            page = pdf.pages[0]
            font = pdf.make_indirect(Dictionary(Type=Name.Font, Subtype=Name.Type1, BaseFont=Name.Helvetica))
            page.obj.Resources = Dictionary(Font=Dictionary(F1=font))
            # Header at y=580 and footer at y=20 (inside the 10% bands): not counted.
            # Two body lines as artifacts: counted, one placed through Td and one
            # through a cm that moves an origin-drawn line into the body.
            # A tagged body line and a blank artifact show: not counted.
            page.obj.Contents = pdf.make_stream(b"""
/Artifact BMC BT /F1 9 Tf 50 580 Td (Running head) Tj ET EMC
/Artifact BMC BT /F1 9 Tf 200 20 Td (12) Tj ET EMC
/Artifact BMC BT /F1 20 Tf 50 450 Td (Index) Tj ET EMC
q 1 0 0 1 50 300 cm /Artifact BMC BT /F1 10 Tf 0 0 Td (river, 4) Tj ET EMC Q
/P <</MCID 0>> BDC BT /F1 10 Tf 50 280 Td (body text) Tj ET EMC
/Artifact BMC BT /F1 10 Tf 50 260 Td ( ) Tj ET EMC
""")
            pdf.save(path)
            pdf.close()
            m, det, _ = measure.measure(path)
            gc.collect()  # release measure's handle before the directory is deleted (Windows)
        self.assertEqual(m["artifact_body_text_runs"], 2)
        self.assertEqual(m["artifact_body_text_pages"], 1)
        self.assertEqual(det["artifact_body_text_runs_pages"], [{"page": 1, "runs": 2}])


class PdfxClaimAbsentTest(unittest.TestCase):
    def test_no_claim(self):
        with tempfile.TemporaryDirectory() as tmp:
            path = os.path.join(tmp, "plain.pdf")
            pdf = pikepdf.new()
            pdf.add_blank_page()
            pdf.save(path)
            m, _, _ = measure.measure(path)
        self.assertEqual(m["pdfx_claim"], 0)
        self.assertEqual(m["nested_mcid_spans"], 0)
        self.assertEqual(m["artifact_inside_tagged"], 0)


def build_tree_pdf(path, top_roles):
    """A Document whose main flow is one element per entry of top_roles; a
    grouping role gets three P children so it is a real section."""
    pdf = pikepdf.new()
    pdf.add_blank_page()
    pg = pdf.pages[0].obj

    def el(s, kids):
        return pdf.make_indirect(Dictionary(Type=Name.StructElem, S=Name("/" + s), Pg=pg, K=Array(kids)))

    tops = [el(r, [el("P", []) for _ in range(3)] if r in measure.GROUPING_ROLES else []) for r in top_roles]
    doc = el("Document", tops)
    pdf.Root.StructTreeRoot = pdf.make_indirect(Dictionary(Type=Name.StructTreeRoot, K=Array([doc])))
    pdf.save(path)


class TopLevelFloatsFlatTreeTest(unittest.TestCase):
    def measure_roles(self, roles):
        # measure() keeps the file open; Windows can't delete it until GC.
        with tempfile.TemporaryDirectory(ignore_cleanup_errors=True) as tmp:
            path = os.path.join(tmp, "tree.pdf")
            build_tree_pdf(path, roles)
            m, det, _ = measure.measure(path)
        return m, det

    def test_flat_tree_is_skipped_not_counted(self):
        n = measure.FLAT_TREE_MIN_BLOCKS + 10
        m, det = self.measure_roles(["P"] * n)
        self.assertEqual(m["top_level_blocks"], n)
        self.assertIsNone(m["top_level_floats"])
        self.assertEqual(det["top_level_floats"]["skipped"], "flat tree")

    def test_grouped_tree_of_the_same_size_is_counted(self):
        n = measure.FLAT_TREE_MIN_BLOCKS + 10
        m, _ = self.measure_roles(["Sect"] * 20 + ["P"] * (n - 20))
        self.assertIsInstance(m["top_level_floats"], int)

    def test_small_flat_tree_is_counted(self):
        m, _ = self.measure_roles(["P"] * 10)
        self.assertIsInstance(m["top_level_floats"], int)


def build_outline_pdf(path, headings, outline, pages=4, named=False):
    """headings: [(level, page_index)] in tree order. outline: nested
    [(page_index, [children...])] built as real outline items; with named,
    every item points at a named destination instead of the page itself."""
    pdf = pikepdf.new()
    for _ in range(pages):
        pdf.add_blank_page(page_size=(400, 600))
    kids = [pdf.make_indirect(Dictionary(Type=Name.StructElem, S=Name("/H%d" % lv),
                                         Pg=pdf.pages[pi].obj, K=Array([])))
            for lv, pi in headings]
    doc = pdf.make_indirect(Dictionary(Type=Name.StructElem, S=Name.Document, K=Array(kids)))
    pdf.Root.StructTreeRoot = pdf.make_indirect(Dictionary(Type=Name.StructTreeRoot, K=Array([doc])))
    if named:
        pdf.Root.Dests = pdf.make_indirect(Dictionary({
            "/p%d" % i: Array([pdf.pages[i].obj, Name.Fit]) for i in range(pages)}))

    def item(spec):
        pi, children = spec
        dest = Name("/p%d" % pi) if named else pi
        it = pikepdf.OutlineItem("entry", dest)
        it.children.extend(item(c) for c in children)
        return it

    with pdf.open_outline() as ol:
        ol.root.extend(item(spec) for spec in outline)
    pdf.save(path)


class OutlineHeadingTest(unittest.TestCase):
    def measure_outline(self, headings, outline, **kw):
        with tempfile.TemporaryDirectory(ignore_cleanup_errors=True) as tmp:
            path = os.path.join(tmp, "outline.pdf")
            build_outline_pdf(path, headings, outline, **kw)
            m, det, _ = measure.measure(path)
        return m, det

    # Two chapters (H1), each with a section (H2), the second with a subsection.
    HEADINGS = [(1, 0), (2, 1), (1, 2), (2, 2), (3, 3)]
    MIRROR = [(0, [(1, [])]), (2, [(2, [(3, [])])])]

    def test_outline_that_mirrors_the_headings_matches(self):
        m, _ = self.measure_outline(self.HEADINGS, self.MIRROR)
        self.assertEqual(m["bookmarks"], 5)
        self.assertEqual(m["bookmarks_top_level"], 2)
        self.assertEqual(m["outline_heading_mismatch"], 0)

    def test_everything_nested_under_one_root_is_a_mismatch(self):
        # The QC F-02 shape: the second chapter sits under the first.
        m, det = self.measure_outline(self.HEADINGS, [(0, [(1, []), (2, [(2, [(3, [])])])])])
        self.assertEqual(m["bookmarks_top_level"], 1)
        self.assertEqual(m["outline_heading_mismatch"], 4)
        self.assertEqual(len(det["outline_heading_mismatch"]["bookmarks_without_heading"]), 2)

    def test_missing_bookmarks_count_once_each(self):
        m, det = self.measure_outline(self.HEADINGS, [(0, []), (2, [])])
        self.assertEqual(m["outline_heading_mismatch"], 3)
        self.assertEqual(det["outline_heading_mismatch"]["bookmarks_without_heading"], [])

    def test_bookmark_to_the_wrong_page_is_a_mismatch(self):
        m, _ = self.measure_outline(self.HEADINGS, [(0, [(1, [])]), (3, [(2, [(3, [])])])])
        self.assertEqual(m["outline_heading_mismatch"], 2)

    def test_named_destinations_resolve(self):
        m, _ = self.measure_outline(self.HEADINGS, self.MIRROR, named=True)
        self.assertEqual(m["outline_heading_mismatch"], 0)

    def test_heading_skip_nests_under_the_nearest_lower_level(self):
        # H1, H3, H2: both nest directly under the H1.
        self.assertEqual(measure.heading_outline([(1, 1), (3, 1), (2, 2)]), [(0, 1), (1, 1), (1, 2)])

    def test_no_outline_and_no_headings(self):
        m, _ = self.measure_outline([], [])
        self.assertEqual((m["bookmarks"], m["bookmarks_top_level"], m["outline_heading_mismatch"]), (0, 0, 0))

    def test_too_large_to_compare_is_skipped(self):
        old = measure.LCS_MAX_CELLS
        measure.LCS_MAX_CELLS = 1
        try:
            self.assertIsNone(measure.sequence_mismatch([(0, 1), (0, 2)], [(0, 3), (0, 4)]))
        finally:
            measure.LCS_MAX_CELLS = old


if __name__ == "__main__":
    unittest.main()
