"""Price calculations for the shop."""

TAX_RATE = 0.2


def calc_total(items):
    """Return the total price of (name, price, quantity) items, tax included."""
    subtotal = sum(price * quantity for _, price, quantity in items)
    return round(subtotal * (1 + TAX_RATE), 2)
