-- Recover the submitting token for delayed Agent receipts and timeout audits.
CREATE INDEX IF NOT EXISTS audit_operation_origin ON audit(task_id, id)
WHERE task_id IS NOT NULL AND action IN ('file.change','file.transfer','service.requested','process.signal_requested');
