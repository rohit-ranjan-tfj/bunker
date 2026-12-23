import unittest

from paginate import page, page_count, pages


class PaginateTest(unittest.TestCase):
    def test_exact_fit(self):
        self.assertEqual(page_count(20, 10), 2)

    def test_partial_last_page(self):
        self.assertEqual(page_count(21, 10), 3)

    def test_empty(self):
        self.assertEqual(page_count(0, 10), 0)

    def test_page(self):
        self.assertEqual(page(list(range(25)), 3, 10), [20, 21, 22, 23, 24])

    def test_pages_keeps_every_item(self):
        self.assertEqual(pages([1, 2, 3, 4, 5], 2), [[1, 2], [3, 4], [5]])


if __name__ == "__main__":
    unittest.main()
