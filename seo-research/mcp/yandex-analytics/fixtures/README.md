# Synthetic provider fixtures

These are synthetic contract examples for mock tests. The domains, queries,
regions in the test catalog, dates and metric values are demonstration data.
They must stay separate from real research and provider response captures.

- Search fixtures exercise the XML parser and a base64-encoded synchronous
  JSON envelope. The websites use reserved example domains.
- Wordstat fixtures exercise numeric and string counts, date buckets, a nested
  region catalog and an explicit documented zero. The empty object tests the
  undefined case where both totalCount and results are absent.
- Webmaster fixtures model a verified host, permission and host errors,
  diagnostic states and confirmed empty analytics. The separate offline
  cycle supplies synthetic numeric analytics for comparisons.
