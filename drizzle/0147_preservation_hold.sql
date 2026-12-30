-- The preservation hold.
--
-- This migration adds `preservation_hold`, a table of at most one row
-- (`id` = 1). While its `held` is 1, Fisqua starts no preservation run
-- and no copy retry, and every preservation callback route writes
-- nothing and answers 503, which the runner retries. `changed_at` (ms
-- since the epoch) and `changed_by` record when the hold was last set
-- or lifted, and by whom. With no row, the hold is off, at generation 0.
--
-- `generation` counts the times the hold has been set. Setting the hold
-- succeeds only while it is off, and adds one; lifting it names the
-- generation it lifts, and succeeds only while that is still the
-- current one. Each preservation operation (a callback request, a tick)
-- reads the generation when it starts, and every write it makes
-- requires the hold off at that same generation, so an operation that
-- spans a whole set-and-lift writes nothing.
--
-- `scripts/deploy.mjs --apply-migrations` sets the hold before it
-- applies the migrations and lifts it once the new Worker is deployed,
-- so no callback or dispatch of the Worker that predates a migration
-- writes a row the migration's columns expect. The script applies this
-- file on its own, before the other pending migrations, so the hold can
-- be set before they are applied: the table is created only if it does
-- not exist, so `wrangler d1 migrations apply` runs the file again
-- without error and records it.
--
-- Version: v0.12.0
CREATE TABLE IF NOT EXISTS preservation_hold (
  id INTEGER PRIMARY KEY NOT NULL CHECK (id = 1),
  held INTEGER NOT NULL CHECK (held IN (0, 1)),
  generation INTEGER NOT NULL DEFAULT 0 CHECK (generation >= 0),
  changed_at INTEGER NOT NULL,
  changed_by TEXT NOT NULL CHECK (length(changed_by) BETWEEN 1 AND 200)
);
