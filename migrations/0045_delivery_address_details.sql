-- 0045: structured, customer-confirmed delivery details. Run once in pgAdmin.
-- Migration 0044 must already be applied. This migration does NOT modify 0044.
-- Additive only. Existing addresses, order/subscription text and all financial data remain intact.
-- No guesses, inferred details or data backfill. Old rows start unconfirmed with no structured details.
BEGIN;
SET LOCAL search_path = public;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';
ALTER TABLE customer_addresses
  ADD COLUMN delivery_details jsonb NOT NULL DEFAULT '{}'::jsonb,
  ADD COLUMN delivery_details_confirmed boolean NOT NULL DEFAULT false,
  ADD CONSTRAINT customer_addresses_delivery_details_shape CHECK (
    jsonb_typeof(delivery_details) = 'object'
    AND delivery_details - ARRAY['building','towerWing','floor','unit','lane']::text[] = '{}'::jsonb
    AND octet_length(delivery_details::text) <= 3500
    AND (NOT (delivery_details ? 'building') OR (jsonb_typeof(delivery_details->'building') = 'string' AND length(delivery_details->>'building') <= 100))
    AND (NOT (delivery_details ? 'towerWing') OR (jsonb_typeof(delivery_details->'towerWing') = 'string' AND length(delivery_details->>'towerWing') <= 100))
    AND (NOT (delivery_details ? 'floor') OR (jsonb_typeof(delivery_details->'floor') = 'string' AND length(delivery_details->>'floor') <= 100))
    AND (NOT (delivery_details ? 'unit') OR (jsonb_typeof(delivery_details->'unit') = 'string' AND length(delivery_details->>'unit') <= 100))
    AND (NOT (delivery_details ? 'lane') OR (jsonb_typeof(delivery_details->'lane') = 'string' AND length(delivery_details->>'lane') <= 100))
  );
ALTER TABLE orders
  ADD COLUMN delivery_details jsonb NOT NULL DEFAULT '{}'::jsonb,
  ADD COLUMN delivery_details_confirmed boolean NOT NULL DEFAULT false,
  ADD CONSTRAINT orders_delivery_details_shape CHECK (
    jsonb_typeof(delivery_details) = 'object'
    AND delivery_details - ARRAY['building','towerWing','floor','unit','lane']::text[] = '{}'::jsonb
    AND octet_length(delivery_details::text) <= 3500
    AND (NOT (delivery_details ? 'building') OR (jsonb_typeof(delivery_details->'building') = 'string' AND length(delivery_details->>'building') <= 100))
    AND (NOT (delivery_details ? 'towerWing') OR (jsonb_typeof(delivery_details->'towerWing') = 'string' AND length(delivery_details->>'towerWing') <= 100))
    AND (NOT (delivery_details ? 'floor') OR (jsonb_typeof(delivery_details->'floor') = 'string' AND length(delivery_details->>'floor') <= 100))
    AND (NOT (delivery_details ? 'unit') OR (jsonb_typeof(delivery_details->'unit') = 'string' AND length(delivery_details->>'unit') <= 100))
    AND (NOT (delivery_details ? 'lane') OR (jsonb_typeof(delivery_details->'lane') = 'string' AND length(delivery_details->>'lane') <= 100))
  );
ALTER TABLE subscriptions
  ADD COLUMN delivery_details jsonb NOT NULL DEFAULT '{}'::jsonb,
  ADD COLUMN delivery_details_confirmed boolean NOT NULL DEFAULT false,
  ADD CONSTRAINT subscriptions_delivery_details_shape CHECK (
    jsonb_typeof(delivery_details) = 'object'
    AND delivery_details - ARRAY['building','towerWing','floor','unit','lane']::text[] = '{}'::jsonb
    AND octet_length(delivery_details::text) <= 3500
    AND (NOT (delivery_details ? 'building') OR (jsonb_typeof(delivery_details->'building') = 'string' AND length(delivery_details->>'building') <= 100))
    AND (NOT (delivery_details ? 'towerWing') OR (jsonb_typeof(delivery_details->'towerWing') = 'string' AND length(delivery_details->>'towerWing') <= 100))
    AND (NOT (delivery_details ? 'floor') OR (jsonb_typeof(delivery_details->'floor') = 'string' AND length(delivery_details->>'floor') <= 100))
    AND (NOT (delivery_details ? 'unit') OR (jsonb_typeof(delivery_details->'unit') = 'string' AND length(delivery_details->>'unit') <= 100))
    AND (NOT (delivery_details ? 'lane') OR (jsonb_typeof(delivery_details->'lane') = 'string' AND length(delivery_details->>'lane') <= 100))
  );
-- Optional AI proposals are cached per saved address; they never overwrite the address.
CREATE TABLE delivery_address_refinements (
  address_id uuid PRIMARY KEY REFERENCES customer_addresses(id) ON DELETE CASCADE,
  input_hash text NOT NULL CHECK (input_hash ~ '^[0-9a-f]{64}$'),
  model text NOT NULL CHECK (length(model) <= 150),
  suggestion jsonb NOT NULL CHECK (jsonb_typeof(suggestion) = 'object' AND octet_length(suggestion::text) <= 12000),
  updated_at timestamptz NOT NULL DEFAULT now()
);
GRANT SELECT, INSERT, UPDATE ON delivery_address_refinements TO shreeram_app;
COMMIT;
