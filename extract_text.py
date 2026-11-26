import sys
import json
import pdfplumber


TABLE_STRATEGIES = [
    {"vertical_strategy": "lines",  "horizontal_strategy": "lines"},
    {"vertical_strategy": "lines",  "horizontal_strategy": "text"},
    {"vertical_strategy": "text",   "horizontal_strategy": "lines"},
    {"vertical_strategy": "text",   "horizontal_strategy": "text"},
]

MIN_PHANTOM_COL_WIDTH = 12  # points — stray PDF lines create ~0-3pt columns; real cols are ≥20pt


def get_phantom_col_indices(table):
    """
    Detect columns too narrow to be real data columns.
    Stray vertical grid lines in PDFs create near-zero-width phantom columns.
    Uses first row's cell bboxes (x0, top, x1, bottom) from the Table geometry object.
    Returns set of 0-based column indices to drop.
    """
    try:
        if not table.rows:
            return set()
        first_row = table.rows[0]
        phantom = set()
        for col_idx, cell_bbox in enumerate(first_row.cells):
            if cell_bbox is not None:
                width = cell_bbox[2] - cell_bbox[0]  # x1 - x0
                if width < MIN_PHANTOM_COL_WIDTH:
                    phantom.add(col_idx)
        return phantom
    except Exception:
        return set()  # safe fallback — never crash, just skip filter


def rows_to_tsv(rows):
    """Convert pdfplumber table rows (list of lists) to tab-separated lines.
    Newlines inside cells (multi-line headers like 'Disc\\n%') are replaced
    with a space so each row stays on exactly one line."""
    lines = []
    for row in rows:
        cells = [str(cell or "").strip().replace("\n", " ").replace("\r", " ") for cell in row]
        lines.append("\t".join(cells))
    return "\n".join(lines)


def extract_words_with_gaps(words):
    """
    Fallback when no tables found.
    Group words by line, insert TABs where horizontal gaps exceed threshold.
    """
    lines = {}
    for word in words:
        key = round(word["top"] / 5) * 5
        lines.setdefault(key, []).append(word)

    result_lines = []
    for key in sorted(lines.keys()):
        line_words = sorted(lines[key], key=lambda w: w["x0"])
        gaps = [line_words[i]["x0"] - line_words[i - 1]["x1"]
                for i in range(1, len(line_words))]
        threshold = max(4, min(20, sorted(gaps)[len(gaps) // 2])) if gaps else 4

        parts, current = [], [line_words[0]["text"]]
        for i in range(1, len(line_words)):
            gap = line_words[i]["x0"] - line_words[i - 1]["x1"]
            if gap > threshold:
                parts.append(" ".join(current))
                current = []
            current.append(line_words[i]["text"])
        if current:
            parts.append(" ".join(current))
        result_lines.append("\t".join(parts))

    return "\n".join(result_lines)


def has_merged_rows(rows):
    """
    Detect when pdfplumber collapsed multiple PDF rows into one table row.
    This happens when a cell in the first column contains multiple integers
    separated by spaces or newlines — e.g. "29 30 31 32" or "29\n30\n31\n32".
    Both forms mean the table strategy mis-detected the row boundaries.
    """
    for row in rows[1:]:  # skip header
        first_cell = str(row[0] or "").strip()
        parts = first_cell.split()
        if len(parts) >= 3 and all(p.isdigit() for p in parts):
            return True
    return False


def has_invoice_rows(rows):
    """
    Return True if rows appear to contain invoice line items.

    Fast path: 2+ consecutive rows with sequential integer first cells.
    Single-item path: any 1 row with a single-integer first cell in a wide
    table (>=5 cols). House-number false positives come from narrow address
    tables (1-3 cols), not wide invoice tables (8-15 cols).
    """
    if not rows:
        return False

    col_count = max((len(row) for row in rows), default=0)
    prev = -1
    consecutive = 0
    found_single = False

    for row in rows:
        first = str(row[0] or "").strip()
        if first.isdigit():
            n = int(first)
            if 1 <= n <= 9999:
                if n == prev + 1:
                    consecutive += 1
                    if consecutive >= 1:  # 2nd consecutive integer found
                        return True
                else:
                    consecutive = 0
                prev = n
                found_single = True
            else:
                prev = -1
        else:
            prev = -1

    # Single serial number on a wide table (last-page, 1-item edge case)
    return found_single and col_count >= 5


def extract_page(page):
    """
    Extract one page:
    1. Try each pdfplumber table strategy in order.
    2. Per strategy, skip tables where rows are merged (has_merged_rows).
    3. If the collected rows contain serial-numbered invoice data (has_invoice_rows),
       use that strategy immediately — it found the line-items table.
    4. If no strategy yields serial-numbered data, use the first strategy that
       returned any non-merged rows (e.g. a metadata/address block); invoice rows
       will then come through page.extract_text() as meta_text above the table.
    5. If no tables found at all, fall back to word-gap extraction.
    """
    output_parts = []

    # ── Try structured table extraction ───────────────────────────────────────
    good_rows = []      # best non-merged rows found so far (fallback if no invoice data)
    good_table = None   # table object corresponding to good_rows (needed for row y-positions)
    had_any_tables = False

    for settings in TABLE_STRATEGIES:
        try:
            tables = page.find_tables(table_settings=settings)
        except Exception:
            continue
        if not tables:
            continue

        had_any_tables = True
        strategy_rows = []
        strategy_invoice_table = None
        for table in tables:
            rows = table.extract()
            if not rows:
                continue
            phantom_cols = get_phantom_col_indices(table)
            if phantom_cols:
                rows = [
                    [cell for i, cell in enumerate(row) if i not in phantom_cols]
                    for row in rows
                ]
            if has_merged_rows(rows):
                continue  # skip collapsed tables; try next table or next strategy
            if strategy_invoice_table is None:
                strategy_invoice_table = table  # fallback: first non-merged table
            strategy_rows.extend(rows)
            if has_invoice_rows(rows):
                strategy_invoice_table = table  # prefer the table that has invoice rows

        if strategy_rows:
            if not good_rows:
                good_rows = strategy_rows  # save as fallback candidate
                good_table = strategy_invoice_table
            if has_invoice_rows(strategy_rows):
                good_rows = strategy_rows
                good_table = strategy_invoice_table
                break  # found serial-numbered line items — use this strategy

    # ── Rightmost-column recovery ─────────────────────────────────────────────
    # Some PDFs (e.g. Tally invoices) have an Amount column whose right border
    # is not detected by any table strategy, so it gets dropped entirely.
    # extract_text() line-parsing misses rows 1-9 when pdfplumber merges the
    # serial number with the adjacent description character (gap < x_tolerance).
    # Instead: find amount words via extract_words() and match to table rows by
    # y-position using the table object's row geometry.
    if good_rows and good_table and len(good_rows) > 1:
        page_words = page.extract_words(x_tolerance=3, y_tolerance=3)
        page_width = page.width

        # Amount words: rightmost 160pt of page, decimal numbers only
        amount_candidates = sorted([
            w for w in page_words
            if w["x0"] > page_width - 160
            and "." in w["text"].replace(",", "")
            and w["text"].replace(",", "").replace(".", "").isdigit()
        ], key=lambda w: w["top"])

        if amount_candidates:
            # Get y-center of each table row from its cell bboxes
            row_y = {}  # table_row_index → y_center
            try:
                for i, trow in enumerate(good_table.rows):
                    cells = [c for c in trow.cells if c is not None]
                    if cells:
                        row_y[i] = (min(c[1] for c in cells) + max(c[3] for c in cells)) / 2
            except Exception:
                pass

            # Match each amount candidate to nearest table row (within 8pt)
            row_amounts = {}  # table_row_index → amount_str
            for aw in amount_candidates:
                best_i, best_d = None, float("inf")
                for i, y in row_y.items():
                    d = abs(aw["top"] - y)
                    if d < best_d and d < 8:
                        best_d, best_i = d, i
                if best_i is not None and best_i not in row_amounts:
                    row_amounts[best_i] = aw["text"]

            # Invoice row indices (rows with a digit serial in the first cell)
            invoice_idxs = [
                i for i, r in enumerate(good_rows)
                if i > 0 and str(r[0] or "").strip().isdigit()
            ]

            needs_amount = any(
                row_amounts.get(i, "") != str(good_rows[i][-1] or "").strip()
                for i in invoice_idxs
                if i in row_amounts
            )

            if needs_amount:
                DISC_LABELS = {"disc. %", "disc %", "disc%", "discount %", "discount"}
                new_rows = []
                for i, row in enumerate(good_rows):
                    last = str(row[-1] or "").strip().lower()
                    if i in row_amounts:
                        new_rows.append(row + [row_amounts[i]])
                    elif last in DISC_LABELS:
                        new_rows.append(row + ["Amount"])
                    else:
                        new_rows.append(row + [""])
                good_rows = new_rows

    if good_rows:
        # Extract full-page text to get metadata lines above the table
        meta_text = page.extract_text() or ""
        if meta_text:
            first_cell = str(good_rows[0][0] or "").strip().lower()
            meta_lines = []
            for line in meta_text.split("\n"):
                if first_cell and first_cell in line.lower():
                    break
                if line.strip():
                    meta_lines.append(line.strip())
            if meta_lines:
                output_parts.append("\n".join(meta_lines))

        # Table rows as clean TSV — each pdfplumber cell = one tab-delimited value
        output_parts.append(rows_to_tsv(good_rows))

    elif not good_rows:
        # No usable table rows found — either no tables at all, or every table was
        # merged/collapsed. Fall back to word-gap extraction so items are never lost.
        words = page.extract_words(x_tolerance=3, y_tolerance=3, keep_blank_chars=False)
        if words:
            output_parts.append(extract_words_with_gaps(words))

    return "\n\n".join(output_parts)


def main():
    if len(sys.argv) < 2:
        print(json.dumps({"text": "", "error": "no_path_provided"}))
        return

    path = sys.argv[1]
    try:
        with pdfplumber.open(path) as pdf:
            pages = []
            for page in pdf.pages:
                t = extract_page(page)
                if t and t.strip():
                    pages.append(t.strip())
            full_text = "\n\n".join(pages)
            if full_text.strip():
                print(json.dumps({"text": full_text, "pageCount": len(pdf.pages)}))
            else:
                print(json.dumps({"text": "", "error": "no_text_detected"}))
    except Exception as e:
        print(json.dumps({"text": "", "error": "pdfplumber_failed", "detail": str(e)}))


main()
