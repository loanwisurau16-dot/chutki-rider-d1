-- Prevent duplicate accounts caused by email case or surrounding whitespace variations.
-- Existing production rows were audited before applying this index.
CREATE UNIQUE INDEX IF NOT EXISTS idx_users_email_normalized ON users(lower(trim(email)));
