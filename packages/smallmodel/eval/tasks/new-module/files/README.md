# slugify

`slugify(text)` turns a title into a URL slug:

- lower case
- every run of characters that are not letters or digits becomes one hyphen
- no hyphen at the start or the end
- an empty or all-punctuation title gives `"untitled"`
