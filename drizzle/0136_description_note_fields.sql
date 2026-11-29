-- Three text statements on a description: processing information,
-- publication note, and related materials.
--
-- This migration adds three nullable TEXT columns to `descriptions`:
--
--   `processing_info`    who arranged and described the material, when,
--                        and what they did to it (ISAD(G) 3.7.1
--                        Archivist's note; DACS 7.1.8 Processing
--                        Information).
--   `publication_note`   citations of published works based on or about
--                        the material (ISAD(G) 3.5.4; DACS 6.4).
--   `related_materials`  other archival units related to the one
--                        described, in text (ISAD(G) 3.5.3 Related units
--                        of description; DACS 6.3 Related Archival
--                        Materials). Migration 0036 dropped a column of
--                        this name as empty; this one restores the name.
--                        Links between descriptions are a separate
--                        design; this column is the text form.
--
-- Every existing row reads NULL in all three. No index: none of the
-- three is searched or sorted on. ADD COLUMN leaves the table's rows,
-- foreign keys and the full-text triggers as they are, since the
-- triggers name their own columns and none of these.
--
-- Version: v0.10.0
ALTER TABLE descriptions ADD COLUMN processing_info TEXT;
--> statement-breakpoint
ALTER TABLE descriptions ADD COLUMN publication_note TEXT;
--> statement-breakpoint
ALTER TABLE descriptions ADD COLUMN related_materials TEXT;
