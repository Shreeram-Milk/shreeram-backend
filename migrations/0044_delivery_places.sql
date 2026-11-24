-- Owner-run migration. Run in pgAdmin before deploying the new backend.
-- Additive only: original address text, orders, payments and quantities are preserved.
-- No inferred society names or external data are imported.
BEGIN;
SET LOCAL search_path = public;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';
CREATE TABLE delivery_places (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
 name text NOT NULL CHECK (length(trim(name)) BETWEEN 2 AND 150),
 locality text NOT NULL DEFAULT '' CHECK (length(locality) <= 150),
 pin_code text NOT NULL CHECK (pin_code ~ '^[1-9][0-9]{5}$'),
 kind text NOT NULL CHECK (kind IN ('society','locality')),
 status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','approved','merged')),
 merged_into_id uuid,
 submitted_by uuid REFERENCES customers(id),
 created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now(),
 CHECK ((status = 'merged') = (merged_into_id IS NOT NULL)),
 CHECK (merged_into_id IS NULL OR merged_into_id <> id),
 UNIQUE(id,pin_code,kind),
 FOREIGN KEY(merged_into_id,pin_code,kind) REFERENCES delivery_places(id,pin_code,kind)
);
CREATE INDEX delivery_places_search_idx ON delivery_places(pin_code, kind, status, name);
CREATE INDEX delivery_places_review_idx ON delivery_places(status, created_at, id);
CREATE INDEX delivery_places_submitter_idx ON delivery_places(submitted_by) WHERE submitted_by IS NOT NULL;
CREATE INDEX delivery_places_merge_idx ON delivery_places(merged_into_id) WHERE merged_into_id IS NOT NULL;
CREATE TABLE delivery_place_aliases (
 pin_code text NOT NULL CHECK (pin_code ~ '^[1-9][0-9]{5}$'),
 kind text NOT NULL CHECK (kind IN ('society','locality')),
 normalized_name text NOT NULL CHECK (length(normalized_name) BETWEEN 1 AND 150),
 normalized_locality text NOT NULL DEFAULT '' CHECK (length(normalized_locality) <= 150),
 place_id uuid NOT NULL,
 PRIMARY KEY(pin_code,kind,normalized_name,normalized_locality),
 FOREIGN KEY(place_id,pin_code,kind) REFERENCES delivery_places(id,pin_code,kind)
);
CREATE INDEX delivery_place_aliases_place_idx ON delivery_place_aliases(place_id);
ALTER TABLE customer_addresses ADD COLUMN address_kind text NOT NULL DEFAULT 'unspecified' CHECK(address_kind IN ('society','independent','unspecified')),
 ADD COLUMN delivery_place_id uuid REFERENCES delivery_places(id), ADD COLUMN delivery_place_name text NOT NULL DEFAULT '' CHECK(length(delivery_place_name)<=150), ADD COLUMN locality text NOT NULL DEFAULT '' CHECK(length(locality)<=150);
ALTER TABLE orders ADD COLUMN address_kind text NOT NULL DEFAULT 'unspecified' CHECK(address_kind IN ('society','independent','unspecified')),
 ADD COLUMN delivery_place_id uuid REFERENCES delivery_places(id), ADD COLUMN delivery_place_name text NOT NULL DEFAULT '' CHECK(length(delivery_place_name)<=150), ADD COLUMN locality text NOT NULL DEFAULT '' CHECK(length(locality)<=150);
ALTER TABLE subscriptions ADD COLUMN address_kind text NOT NULL DEFAULT 'unspecified' CHECK(address_kind IN ('society','independent','unspecified')),
 ADD COLUMN delivery_place_id uuid REFERENCES delivery_places(id), ADD COLUMN delivery_place_name text NOT NULL DEFAULT '' CHECK(length(delivery_place_name)<=150), ADD COLUMN locality text NOT NULL DEFAULT '' CHECK(length(locality)<=150);
CREATE INDEX customer_addresses_place_idx ON customer_addresses(delivery_place_id) WHERE delivery_place_id IS NOT NULL;
CREATE INDEX orders_place_idx ON orders(delivery_place_id) WHERE delivery_place_id IS NOT NULL;
CREATE INDEX subscriptions_place_idx ON subscriptions(delivery_place_id) WHERE delivery_place_id IS NOT NULL;
GRANT SELECT, INSERT, UPDATE ON delivery_places, delivery_place_aliases TO shreeram_app;
COMMIT;
