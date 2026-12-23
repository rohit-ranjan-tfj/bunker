"""Text reports."""

from pricing import calc_total


def summary(items):
    return f"{len(items)} items, total {calc_total(items):.2f}"
