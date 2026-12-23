"""Split a list into pages."""


def page_count(total_items, page_size):
    """Return how many pages are needed to show `total_items`."""
    if page_size <= 0:
        raise ValueError("page_size must be positive")
    return total_items // page_size


def page(items, number, page_size):
    """Return the items on page `number`, counting pages from 1."""
    if number < 1:
        raise ValueError("pages are numbered from 1")
    start = (number - 1) * page_size
    return items[start : start + page_size]


def pages(items, page_size):
    """Return every page of `items` as a list of lists."""
    return [page(items, number, page_size) for number in range(1, page_count(len(items), page_size) + 1)]
