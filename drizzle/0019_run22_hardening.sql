CREATE TABLE IF NOT EXISTS request_receipts (
  citizen_id INTEGER NOT NULL,
  request_id TEXT NOT NULL,
  action TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'processing',
  result_json TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (citizen_id, request_id)
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS countries_name_norm_unique ON countries (lower(trim(name)));
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS parties_name_norm_unique ON parties (lower(trim(name)));
