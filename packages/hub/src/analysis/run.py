"""Runs one piece of analysis code for Bunker.

Usage: run.py <code file> <output folder>

The code runs in the data folder (the working directory), with pandas as `pd`, numpy as `np`, matplotlib as `plt`
and the output folder as `OUT`. It behaves like one notebook cell: the value of the last line is printed. Charts
left open at the end are saved into the output folder, and so is anything saved under a plain file name. The
process is confined by the caller: it can read the data folder, write the output folder, and nothing else.
"""

import ast
import os
import pathlib
import re
import sys
import traceback

code_file, out_folder = sys.argv[1], pathlib.Path(sys.argv[2])
OUT = out_folder
NAME = "analysis.py"

import matplotlib

matplotlib.use("Agg")
import matplotlib.figure
import matplotlib.pyplot as plt
import numpy as np
import pandas as pd

pd.set_option("display.width", 160)
pd.set_option("display.max_columns", 30)
pd.set_option("display.max_rows", 60)
pd.set_option("display.max_colwidth", 60)


def _into_out(target):
    """A plain file name means "keep this": it goes to the output folder. Full paths are left alone."""
    if isinstance(target, (str, os.PathLike)):
        target = pathlib.Path(target)
        if not target.is_absolute():
            target = OUT / target
            target.parent.mkdir(parents=True, exist_ok=True)
    return target


_savefig = matplotlib.figure.Figure.savefig


def _figure_savefig(self, fname, *args, **kwargs):
    self._bunker_saved = True
    return _savefig(self, _into_out(fname), *args, **kwargs)


matplotlib.figure.Figure.savefig = _figure_savefig
# There is no screen. Charts are saved when the code ends.
plt.show = lambda *args, **kwargs: None


def _wrap_writer(owner, name, keyword):
    original = getattr(owner, name, None)
    if original is None:
        return

    def writer(self, *args, **kwargs):
        if args:
            args = (_into_out(args[0]), *args[1:])
        elif keyword in kwargs:
            kwargs[keyword] = _into_out(kwargs[keyword])
        return original(self, *args, **kwargs)

    writer.__doc__ = original.__doc__
    setattr(owner, name, writer)


for _owner in (pd.DataFrame, pd.Series):
    _wrap_writer(_owner, "to_csv", "path_or_buf")
    _wrap_writer(_owner, "to_json", "path_or_buf")
    _wrap_writer(_owner, "to_excel", "excel_writer")
    _wrap_writer(_owner, "to_html", "buf")
    _wrap_writer(_owner, "to_markdown", "buf")


def _slug(text, fallback):
    slug = re.sub(r"[^a-z0-9]+", "-", str(text).lower()).strip("-")[:60]
    return slug or fallback


def _save_open_figures():
    taken = set()
    for number in plt.get_fignums():
        figure = plt.figure(number)
        if getattr(figure, "_bunker_saved", False) or not figure.get_axes():
            continue
        title = (figure._suptitle.get_text() if figure._suptitle else "") or figure.get_axes()[0].get_title()
        base = name = _slug(title, f"chart-{number}")
        count = 2
        while name in taken:
            name, count = f"{base}-{count}", count + 1
        taken.add(name)
        _savefig(figure, OUT / f"{name}.png", dpi=144, bbox_inches="tight")


def _explain(error):
    if isinstance(error, PermissionError):
        return "Hint: files can only be saved into OUT, for example df.to_csv(OUT / 'result.csv'). Existing files cannot be changed."
    if isinstance(error, FileNotFoundError):
        here = sorted(item.name for item in pathlib.Path(".").iterdir() if item.is_file() and not item.name.startswith("."))[:40]
        return "Hint: the files in this folder are: " + (", ".join(here) or "(none)")
    if isinstance(error, KeyError):
        return "Hint: check the exact column names with print(df.columns.tolist())."
    if isinstance(error, (ModuleNotFoundError, ImportError)):
        return "Hint: only pandas, numpy, matplotlib, scipy and openpyxl are installed here."
    return ""


def main():
    source = pathlib.Path(code_file).read_text(encoding="utf-8")
    scope = {"__name__": "__main__", "OUT": OUT, "pd": pd, "np": np, "plt": plt}
    try:
        tree = ast.parse(source, NAME)
        last = tree.body[-1] if tree.body and isinstance(tree.body[-1], ast.Expr) else None
        if last is not None:
            tree.body.pop()
        exec(compile(tree, NAME, "exec"), scope)
        if last is not None:
            value = eval(compile(ast.Expression(last.value), NAME, "eval"), scope)
            if value is not None:
                print(value)
        _save_open_figures()
    except SystemExit:
        raise
    except BaseException as error:  # noqa: BLE001 - everything is reported to the model
        sys.stdout.flush()
        if isinstance(error, SyntaxError):
            lines = traceback.format_exception_only(type(error), error)
        else:
            # Only the frames of the code itself: the library's own frames say nothing useful to its author.
            frames = [frame for frame in traceback.extract_tb(error.__traceback__) if frame.filename == NAME]
            lines = ["Traceback (most recent call last):\n", *traceback.format_list(frames)]
            lines += traceback.format_exception_only(type(error), error)
        sys.stderr.write("".join(lines))
        hint = _explain(error)
        if hint:
            sys.stderr.write(hint + "\n")
        sys.exit(1)


main()
