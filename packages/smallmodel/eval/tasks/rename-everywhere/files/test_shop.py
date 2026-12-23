import unittest

from cart import Cart
from report import summary


class ShopTest(unittest.TestCase):
    def test_cart_total(self):
        cart = Cart()
        cart.add("pen", 2.0, 3)
        cart.add("book", 10.0)
        self.assertEqual(cart.total(), 19.2)

    def test_summary(self):
        self.assertEqual(summary([("pen", 1.0, 1)]), "1 items, total 1.20")


if __name__ == "__main__":
    unittest.main()
