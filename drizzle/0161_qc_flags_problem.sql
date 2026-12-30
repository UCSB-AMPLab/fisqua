-- A page flag's problem in the shared QC vocabulary.
--
-- Page flags and capture QC share one problem vocabulary
-- (`app/lib/qc-problems.ts`): the nine image-quality codes, the
-- sequence-or-content codes (damaged, repeated, out_of_order, missing,
-- blank), and other. `qc_flags.problem_type` keeps its CHECK of six
-- codes. The table is not rebuilt, because `comments.qc_flag_id` is ON
-- DELETE CASCADE and a rebuild would delete every flag's comments. This
-- migration:
--
--   - adds `qc_flags.problem`, the code the reporter chose, with no
--     CHECK; Fisqua validates it against the shared vocabulary. A new
--     flag writes `problem` with any code of it, and `problem_type` with
--     the same code when it is one of the six, otherwise `other`. Reads
--     take `problem`, and `problem_type` where `problem` is NULL;
--   - copies `problem_type` into `problem` for every existing flag.
--
-- No row is deleted and no comment is touched.
--
-- Version: v0.12.0

ALTER TABLE qc_flags ADD COLUMN problem TEXT;
--> statement-breakpoint
UPDATE qc_flags SET problem = problem_type WHERE problem IS NULL;
