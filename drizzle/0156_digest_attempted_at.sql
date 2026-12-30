-- When the notification sweep last started on each person's digest.
--
-- The sweep mails each person due a digest of their pending
-- notifications, within a budget of queries per run. `last_digest_at`
-- is put back when the provider refuses a digest and does not move when
-- a digest is passed over for want of queries, so an order by it alone
-- would keep a refused or passed-over person first on every run, and
-- the people behind them would wait while the budget ran out.
--
-- `digest_attempted_at` is set to the run's time whenever the sweep
-- starts on a person with notifications pending, whatever happens to
-- their digest, and the sweep takes the due least recently started
-- first, then by `last_digest_at`. Existing users read NULL, which is
-- taken first.
--
-- Version: v0.12.0

ALTER TABLE users ADD COLUMN digest_attempted_at INTEGER;
