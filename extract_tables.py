import sys
import json
import pdfplumber

# Detection strategies tried in order.
# "lines"  — detects tables from visible border lines (bordered invoices)
# "text"   — detects tables from whitespace/word alignment (text-aligned columns)
# Stops at the first strategy that returns at least one table on any page.
TABLE_STRATEGIES = [
    {"vertical_strategy": "lines",  "horizontal_strategy": "lines"},
    {"vertical_strategy": "text",   "horizontal_strategy": "text"},
    {"vertical_strategy": "lines",  "horizontal_strategy": "text"},
    {"vertical_strategy": "text",   "horizontal_strategy": "lines"},
]


def try_extract_all_pages(pdf, settings):
    """Run one strategy across all pages, return combined headers+rows or None."""
    all_rows = []
    headers  = None

    for page in pdf.pages:
        try:
            tables = page.extract_tables(table_settings=settings)
        except Exception:
            continue

        if not tables:
            continue

        for table in tables:
            if not table:
                continue
            if headers is None:
                headers = [str(c or "").strip() for c in table[0]]
                all_rows.extend(
                    [[str(c or "").strip() for c in row] for row in table[1:]]
                )
            else:
                first_row = [str(c or "").strip() for c in table[0]]
                data_rows = table[1:] if first_row == headers else table
                all_rows.extend(
                    [[str(c or "").strip() for c in row] for row in data_rows]
                )

    if headers is not None:
        return {"headers": headers, "rows": all_rows}
    return None


def main():
    if len(sys.argv) < 2:
        print(json.dumps({"headers": [], "rows": [], "error": "no_path_provided"}))
        return

    path = sys.argv[1]
    try:
        with pdfplumber.open(path) as pdf:
            for settings in TABLE_STRATEGIES:
                result = try_extract_all_pages(pdf, settings)
                if result is not None:
                    print(json.dumps(result))
                    return

            # All strategies exhausted — no tables found
            print(json.dumps({"headers": [], "rows": [], "error": "no_table_detected"}))

    except Exception as e:
        print(json.dumps({"headers": [], "rows": [], "error": "pdfplumber_failed", "detail": str(e)}))


main()
