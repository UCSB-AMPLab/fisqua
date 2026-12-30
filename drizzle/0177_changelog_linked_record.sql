-- The links of a person or place, found from their side.
--
-- A link between a description and a person or place is journaled on the
-- description: `changelog.record_id` is the description, and the other
-- record's id is inside `diff`. The history of the person or place could
-- therefore not list the link without reading the whole journal.
--
-- This index holds that id, for the `link` and `unlink` rows alone, with
-- the time of the row. It is an index on an expression: no column is
-- added, no row is written, and it covers the rows that exist as well as
-- those to come, whatever writes them. `changelog` stays append-only. A
-- read uses it only when it repeats the expression and the condition as
-- they are here (`linkedRecordSql`, `app/lib/record-history.server.ts`).
--
-- Additive: the former code runs under it.
--
-- Version: v0.12.0

CREATE INDEX changelog_linked_record_idx ON changelog(
  CASE WHEN json_valid(diff) THEN COALESCE(json_extract(diff, '$.entityId'), json_extract(diff, '$.placeId')) END,
  created_at
) WHERE kind IN ('link', 'unlink');
