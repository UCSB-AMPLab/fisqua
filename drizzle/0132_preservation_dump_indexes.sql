-- Indexes for the scheduled preservation registry dump
--
-- This migration adds three indexes so that each page of the dump reads
-- only its own rows. The dump (`app/lib/preservation/dump.server.ts`)
-- reads each federation's units, bags and events in keyset pages:
-- `WHERE federation_id = ? AND <cursor> ORDER BY <cursor>` with a limit.
-- The indexes from migration
-- 0130 start with `federation_id` but do not carry the cursor columns, so
-- every page read the federation's whole range and sorted it in a
-- temporary B-tree. These three carry the cursor after `federation_id`, so
-- a page seeks to its cursor and reads the next rows in index order.
--
--   - `preservation_units (federation_id, id)` and
--     `preservation_bags (federation_id, id)`: the id cursor.
--   - `preservation_events (federation_id, occurred_at, id)`: the
--     `(occurred_at, id)` cursor.
--
-- Copies need no index of their own: the dump reads them by `bag_id`
-- through `preservation_copies_location_idx`. The index on events by
-- `federation_id` alone from 0130 stays. No row is written.
--
-- Version: v0.10.0

CREATE INDEX preservation_units_federation_id_idx ON preservation_units(federation_id, id);
--> statement-breakpoint
CREATE INDEX preservation_bags_federation_id_idx ON preservation_bags(federation_id, id);
--> statement-breakpoint
CREATE INDEX preservation_events_federation_order_idx ON preservation_events(federation_id, occurred_at, id);
