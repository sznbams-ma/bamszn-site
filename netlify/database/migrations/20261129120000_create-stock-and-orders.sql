-- Stock count per product + size. A size with no row here is "not tracked"
-- (the shop treats it as available); a row with quantity 0 is Sold Out.
CREATE TABLE stock (
  product_id INTEGER NOT NULL,
  size TEXT NOT NULL,
  quantity INTEGER NOT NULL DEFAULT 0 CHECK (quantity >= 0),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (product_id, size)
);

-- One row per paid Paystack order. The reference is unique, so a webhook
-- that Paystack sends twice is only processed (and alerted) once.
CREATE TABLE orders (
  reference TEXT PRIMARY KEY,
  amount_ngn INTEGER NOT NULL,
  customer_name TEXT,
  email TEXT,
  phone TEXT,
  delivery_state TEXT,
  address TEXT,
  items JSONB NOT NULL DEFAULT '[]'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX orders_created_at_idx ON orders (created_at DESC);
