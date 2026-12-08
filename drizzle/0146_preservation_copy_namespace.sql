-- The Dropbox root namespace of each copy.
--
-- A Dropbox copy is at a destination of three parts: the second copy's
-- root, the object's path under it (both in `locator`, as
-- `<root>/<object id>/`), and the Dropbox namespace the root lies in.
-- The namespace is the id of a team's root namespace for a root inside a
-- team folder, or none for the personal space of the account whose
-- token rclone holds. The same path in two namespaces is two folders.
--
-- This migration adds `root_namespace`, a nullable TEXT column, to
-- `preservation_copies`: the namespace a Dropbox copy lies in, NULL for
-- the personal space and for every copy not on Dropbox. The CHECK holds
-- it to a Dropbox copy and to the form a federation's
-- `preservation_second_copy_root_namespace` takes (1 to 20 digits).
--
-- Each existing Dropbox copy takes its federation's recorded namespace
-- (migration 0144), NULL when the federation records none or its second
-- copy is no longer on Dropbox. Every Dropbox copy was registered in that
-- namespace: the operator's `set-federation-preservation` sets, changes
-- or clears the namespace only while the federation has no Dropbox copy
-- registered; `preservation register` refuses a Dropbox store whose
-- namespace is not the federation's; and intake writes a second copy in
-- the namespace the federation records when the run starts.
--
-- The location index is unique on the object, the location type, the
-- locator and the namespace, the personal space counted as one
-- namespace (`COALESCE(root_namespace, '')`), so a path in a team
-- namespace and the same path in the personal space are two copies, and
-- one path cannot be registered twice in one namespace. The index keeps
-- its name; it is dropped and made again in the same migration.
--
-- Version: v0.11.1
ALTER TABLE preservation_copies ADD COLUMN root_namespace TEXT
  CHECK (root_namespace IS NULL OR (location_type = 'dropbox' AND length(root_namespace) BETWEEN 1 AND 20
    AND root_namespace NOT GLOB '*[^0-9]*'));
--> statement-breakpoint
UPDATE preservation_copies SET root_namespace = (
    SELECT f.preservation_second_copy_root_namespace FROM preservation_objects o JOIN federations f ON f.id = o.federation_id
    WHERE o.id = preservation_copies.object_id AND f.preservation_second_copy_type = 'dropbox')
  WHERE location_type = 'dropbox';
--> statement-breakpoint
DROP INDEX preservation_copies_location_idx;
--> statement-breakpoint
CREATE UNIQUE INDEX preservation_copies_location_idx
  ON preservation_copies(object_id, location_type, locator, COALESCE(root_namespace, ''));
