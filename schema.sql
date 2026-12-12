CREATE TABLE IF NOT EXISTS pos_state (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  state JSONB NOT NULL,
  revision BIGINT NOT NULL DEFAULT 1,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE TABLE IF NOT EXISTS mpesa_payments (
  id UUID PRIMARY KEY,
  phone TEXT NOT NULL,
  amount INTEGER NOT NULL,
  account_reference TEXT NOT NULL,
  checkout_request_id TEXT UNIQUE,
  merchant_request_id TEXT,
  status TEXT NOT NULL DEFAULT 'PENDING',
  result_code TEXT,
  result_description TEXT,
  receipt_number TEXT,
  callback_payload JSONB,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS mpesa_payments_created_at_idx ON mpesa_payments(created_at DESC);
