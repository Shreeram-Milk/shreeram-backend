-- Automatic rider grouping cache. No society list needs to be maintained by the admin.
-- Run the complete file once in the LIVE application database (currently shreeram_dev).
BEGIN;
SET LOCAL search_path = public;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';
CREATE TABLE delivery_routing_cache (
  input_hash text PRIMARY KEY CHECK (input_hash ~ '^[0-9a-f]{64}$'),
  model text NOT NULL CHECK (length(model) <= 150),
  result jsonb NOT NULL CHECK (jsonb_typeof(result) = 'object' AND octet_length(result::text) <= 150000),
  expires_at timestamptz NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX delivery_routing_cache_expiry_idx ON delivery_routing_cache(expires_at);
CREATE TABLE delivery_routing_usage (
  business_date date PRIMARY KEY,
  runs integer NOT NULL CHECK (runs BETWEEN 1 AND 2),
  updated_at timestamptz NOT NULL DEFAULT now()
);
GRANT SELECT, INSERT, UPDATE, DELETE ON delivery_routing_cache TO shreeram_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON delivery_routing_usage TO shreeram_app;
-- Public directory results only; no customer identity or complete saved addresses.
CREATE TABLE delivery_place_search_cache (
  input_hash text PRIMARY KEY CHECK (input_hash ~ '^[0-9a-f]{64}$'),
  result jsonb NOT NULL CHECK (octet_length(result::text) <= 100000),
  expires_at timestamptz NOT NULL
);
CREATE INDEX delivery_place_search_cache_expiry_idx ON delivery_place_search_cache(expires_at);
CREATE TABLE delivery_place_search_usage (
  day date PRIMARY KEY,
  requests integer NOT NULL CHECK (requests BETWEEN 1 AND 2500),
  second_bucket timestamptz NOT NULL,
  second_requests integer NOT NULL CHECK (second_requests BETWEEN 1 AND 4)
);
GRANT SELECT, INSERT, UPDATE, DELETE ON delivery_place_search_cache TO shreeram_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON delivery_place_search_usage TO shreeram_app;
COMMIT;
