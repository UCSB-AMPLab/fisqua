-- How certain it is that a record belongs to a place or a person it is
-- linked to.
--
-- This migration adds `attribution_certainty`, a nullable TEXT column,
-- to `description_places` and to `description_entities`. NULL means the
-- source states the link. `probable` means the source marks it with a
-- question mark ("[Monterey?]"); `possible` means the source's doubt is
-- weaker than that. These are Fisqua's own values, not a federation's
-- vocabulary, and the CHECK holds them as 0125 holds
-- `relation_certainty`.
--
-- `relation_certainty` on `description_entities` is a different fact:
-- how a relation between two people in a description is known. The two
-- columns are independent; this migration leaves that one as it is.
--
-- Every existing row reads NULL. No index: the column is not searched
-- or sorted on. ADD COLUMN with a CHECK on the new column alone is
-- valid in SQLite when the default is NULL, and leaves the tables'
-- rows, foreign keys, unique indexes and the triggers of 0126 as they
-- are, since those triggers name their own columns and not this one.
--
-- Version: v0.11.0
ALTER TABLE description_places ADD COLUMN attribution_certainty TEXT
  CHECK (attribution_certainty IS NULL OR attribution_certainty IN ('probable','possible'));
--> statement-breakpoint
ALTER TABLE description_entities ADD COLUMN attribution_certainty TEXT
  CHECK (attribution_certainty IS NULL OR attribution_certainty IN ('probable','possible'));
