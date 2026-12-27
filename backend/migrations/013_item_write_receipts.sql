-- A replay must not recreate a result deleted or changed after the first response.
-- Receipts intentionally outlive the result and retain no prompt text or image data.
CREATE TABLE item_write_receipts (
    request_id TEXT PRIMARY KEY,
    payload_hash TEXT NOT NULL,
    result_id TEXT NOT NULL,
    created_at TEXT NOT NULL
);
