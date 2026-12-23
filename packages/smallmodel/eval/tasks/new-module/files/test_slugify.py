import unittest

from slugify import slugify


class SlugifyTest(unittest.TestCase):
    def test_simple(self):
        self.assertEqual(slugify("Hello World"), "hello-world")

    def test_punctuation(self):
        self.assertEqual(slugify("  What's new, in 2026?! "), "what-s-new-in-2026")

    def test_runs(self):
        self.assertEqual(slugify("a --- b___c"), "a-b-c")

    def test_empty(self):
        self.assertEqual(slugify("?!"), "untitled")
        self.assertEqual(slugify(""), "untitled")


if __name__ == "__main__":
    unittest.main()
