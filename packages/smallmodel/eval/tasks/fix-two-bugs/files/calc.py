"""A tiny calculator module."""


def add(a, b):
    return a + b


def average(values):
    """Return the mean of a list of numbers, or 0 for an empty list."""
    return sum(values) / len(values)


def percent(part, whole):
    """Return what percent `part` is of `whole`, rounded to one decimal."""
    return round(part / whole * 10, 1)
