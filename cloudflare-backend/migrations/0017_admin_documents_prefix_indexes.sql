-- Keep fixed-prefix admin_documents reads inside compact per-prefix indexes.
-- Queries use matching GLOB predicates and INDEXED BY to avoid scanning unrelated paths.
CREATE INDEX IF NOT EXISTS idx_admin_docs_store_feedback_updated
ON admin_documents(updated_at DESC)
WHERE path GLOB 'store_feedback/*';

CREATE INDEX IF NOT EXISTS idx_admin_docs_refund_requests_updated
ON admin_documents(updated_at DESC)
WHERE path GLOB 'refund_requests/*';

CREATE INDEX IF NOT EXISTS idx_admin_docs_feedbacks_updated
ON admin_documents(updated_at DESC)
WHERE path GLOB 'feedbacks/*';

CREATE INDEX IF NOT EXISTS idx_admin_docs_wallet_request_meta_updated
ON admin_documents(updated_at DESC)
WHERE path GLOB 'wallet_request_meta/*';

CREATE INDEX IF NOT EXISTS idx_admin_docs_store_profile_settings_updated
ON admin_documents(updated_at DESC)
WHERE path GLOB 'store/*/profile_settings';

CREATE INDEX IF NOT EXISTS idx_admin_docs_order_meta_updated
ON admin_documents(updated_at DESC)
WHERE path GLOB 'order_meta/*';
