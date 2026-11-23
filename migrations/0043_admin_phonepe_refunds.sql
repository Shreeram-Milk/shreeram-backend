-- Run this file as shreeram_migrate in pgAdmin before deploying the refund feature.
-- Durable refund reservations: a timeout or a repeated click must never send money twice.
BEGIN;

CREATE TABLE refund_batches (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  source_kind text NOT NULL CHECK (source_kind IN ('adjustment', 'wallet')),
  source_id uuid NOT NULL,
  customer_id uuid NOT NULL REFERENCES customers(id),
  amount_paise bigint NOT NULL CHECK (amount_paise > 0),
  status text NOT NULL DEFAULT 'processing' CHECK (status IN ('processing', 'completed', 'failed')),
  approved_by uuid NOT NULL REFERENCES admin_users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (source_kind, source_id)
);
CREATE TABLE refund_attempts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  batch_id uuid NOT NULL REFERENCES refund_batches(id),
  payment_id uuid NOT NULL REFERENCES payments(id),
  merchant_refund_id text NOT NULL UNIQUE,
  amount_paise bigint NOT NULL CHECK (amount_paise > 0),
  status text NOT NULL DEFAULT 'created' CHECK (status IN ('created', 'unknown', 'pending', 'completed', 'failed')),
  provider_reference text NOT NULL DEFAULT '',
  error_code text NOT NULL DEFAULT '',
  approved_by uuid NOT NULL REFERENCES admin_users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  checked_at timestamptz
);
CREATE INDEX refund_attempts_batch_idx ON refund_attempts(batch_id);
CREATE INDEX refund_attempts_payment_idx ON refund_attempts(payment_id);
CREATE INDEX refund_attempts_unfinished_idx ON refund_attempts(checked_at NULLS FIRST, id)
  WHERE status IN ('created', 'unknown', 'pending');
ALTER TABLE refunds ADD COLUMN refund_attempt_id uuid UNIQUE REFERENCES refund_attempts(id);
GRANT SELECT, INSERT, UPDATE ON refund_batches, refund_attempts TO shreeram_app;
COMMIT;
