"""Describes a table file for Bunker, so a model can write correct code for it on the first try.

Usage: look.py <file> [sheet]

Prints the shape, every column with its type, gaps, distinct values and examples, the first rows, and the exact
line of pandas that reads the file.
"""

import csv
import pathlib
import sys

import pandas as pd

MOST_ROWS = 200_000
MOST_COLUMNS = 60
# Stands in the reading line for the columns that turn out to hold dates.
DATES = "\0"

target = pathlib.Path(sys.argv[1])
sheet = sys.argv[2] if len(sys.argv) > 2 and sys.argv[2] else None
kind = target.suffix.lower().lstrip(".")


def size(count):
    for unit in ("bytes", "KB", "MB", "GB"):
        if count < 1024 or unit == "GB":
            return f"{count:,.0f} {unit}" if unit == "bytes" else f"{count:,.1f} {unit}"
        count /= 1024


def read_text_table():
    encoding = "utf-8"
    try:
        sample = target.open("r", encoding=encoding, newline="").read(64_000)
    except UnicodeDecodeError:
        encoding = "latin-1"
        sample = target.open("r", encoding=encoding, newline="").read(64_000)
    separator = "\t" if kind == "tsv" else ","
    try:
        separator = csv.Sniffer().sniff(sample, delimiters=",;\t|").delimiter
    except csv.Error:
        pass
    frame = pd.read_csv(target, sep=separator, encoding=encoding, nrows=MOST_ROWS, low_memory=False)
    extras = []
    if separator != ",":
        extras.append(f"sep={separator!r}")
    if encoding != "utf-8":
        extras.append(f"encoding={encoding!r}")
    call = f"pd.read_csv({target.name!r}{''.join(', ' + extra for extra in extras)}{DATES})"
    return frame, call


def describe_column(series):
    missing = int(series.isna().sum())
    present = series.dropna()
    distinct = int(present.nunique())
    if pd.api.types.is_bool_dtype(series):
        kind_name, detail = "true/false", ", ".join(f"{key}: {value:,}" for key, value in present.value_counts().items())
    elif pd.api.types.is_numeric_dtype(series):
        kind_name = "whole number" if pd.api.types.is_integer_dtype(series) else "number"
        detail = f"min {present.min():,.6g} · mean {present.mean():,.6g} · max {present.max():,.6g}" if len(present) else ""
    elif pd.api.types.is_datetime64_any_dtype(series):
        kind_name = "date"
        detail = f"{present.min()} to {present.max()}" if len(present) else ""
    else:
        kind_name = "text"
        as_dates = pd.to_datetime(present.head(200), errors="coerce", format="mixed") if len(present) else present
        if len(present) and as_dates.notna().mean() > 0.9 and not present.head(200).astype(str).str.fullmatch(r"-?\d+(\.\d+)?").all():
            kind_name = "date stored as text"
        top = present.astype(str).value_counts().head(4)
        # Said as rows, so the count is not mistaken for a total of some other column.
        detail = ", ".join(
            f"{str(key)[:30]!r}" + (f" in {count:,} rows" if distinct <= 20 else "") for key, count in top.items()
        )
    return kind_name, missing, distinct, detail


def describe(frame, call, note=""):
    rows, columns = frame.shape
    more = f" (only the first {MOST_ROWS:,} rows were read)" if rows >= MOST_ROWS else ""
    print(f"Rows: {rows:,}{more}   Columns: {columns}{note}")
    print("Columns (name | type | missing | distinct | range or most common values):")
    dates = []
    for name in list(frame.columns)[:MOST_COLUMNS]:
        kind_name, missing, distinct, detail = describe_column(frame[name])
        if kind_name == "date stored as text":
            dates.append(name)
        print(f"  {name!r} | {kind_name} | {missing:,} | {distinct:,} | {detail}")
    if columns > MOST_COLUMNS:
        print(f"  ... and {columns - MOST_COLUMNS} more columns")
    print("First rows:")
    with pd.option_context("display.width", 200, "display.max_columns", 14, "display.max_colwidth", 28):
        print(frame.head(5).to_string(index=False))
    # Reading the date columns as dates saves the reader a step, and the mistake of using them as text.
    print(f"Read it with: df = {call.replace(DATES, f', parse_dates={dates!r}' if dates else '')}")


print(f"File: {target.name} ({size(target.stat().st_size)})")
if kind in ("csv", "tsv", "txt"):
    describe(*read_text_table())
elif kind in ("xlsx", "xlsm", "xls"):
    book = pd.ExcelFile(target)
    names = book.sheet_names
    print(f"Sheets: {', '.join(repr(name) for name in names)}")
    chosen = sheet if sheet in names else names[0]
    frame = book.parse(chosen, nrows=MOST_ROWS)
    describe(frame, f"pd.read_excel({target.name!r}, sheet_name={chosen!r}{DATES})", f"   Sheet: {chosen!r}")
elif kind in ("json", "jsonl", "ndjson"):
    lines = kind != "json"
    frame = pd.read_json(target, lines=lines)
    describe(frame, f"pd.read_json({target.name!r}{', lines=True' if lines else ''})")
elif kind == "parquet":
    print("Parquet files cannot be read here. Convert the file to CSV first.")
    sys.exit(1)
else:
    print(f"This is not a table file Bunker can describe (.{kind}). It reads CSV, TSV, Excel and JSON.")
    sys.exit(1)
