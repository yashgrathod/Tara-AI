import type { PoolClient } from 'pg';
import { pool } from './index.js';

export const DEMO_DATASET_ID = 'demo';

/**
 * Normalizes a merchant string into a lowercase primary token for fuzzy matching.
 */
export function cleanMerchant(merchant: string): string {
  const clean = merchant.toLowerCase().replace(/[^a-z0-9\s]/g, '').trim();
  const firstWord = clean.split(/\s+/)[0];
  return firstWord || 'unknown';
}

/**
 * Sanitizes a client-supplied session/dataset identifier.
 * Only alphanumeric, hyphen, and underscore characters (max 64 chars) are allowed;
 * invalid or empty inputs safely fall back to `'demo'`.
 */
export function normalizeDatasetId(raw?: string | null): string {
  if (!raw || typeof raw !== 'string') return DEMO_DATASET_ID;
  const trimmed = raw.trim();
  if (!trimmed || trimmed === DEMO_DATASET_ID) return DEMO_DATASET_ID;
  const safe = trimmed.replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 64);
  return safe || DEMO_DATASET_ID;
}

/**
 * Ensures all tables, session isolation columns, and indexes exist.
 * Safe to run repeatedly on both fresh Neon databases and legacy schemas.
 */
export async function ensureSchema(client?: PoolClient): Promise<void> {
  const runner = client ?? pool;

  await runner.query(`
    CREATE TABLE IF NOT EXISTS datasets (
      id VARCHAR PRIMARY KEY,
      source_name VARCHAR NOT NULL DEFAULT 'demo',
      source_files TEXT[],
      source_columns TEXT[],
      transaction_count INTEGER NOT NULL DEFAULT 0,
      holding_count INTEGER NOT NULL DEFAULT 0,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      last_accessed_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      expires_at TIMESTAMPTZ
    );

    CREATE TABLE IF NOT EXISTS transactions (
      dataset_id VARCHAR NOT NULL DEFAULT 'demo',
      id VARCHAR NOT NULL,
      date DATE NOT NULL,
      merchant VARCHAR NOT NULL,
      clean_merchant VARCHAR NOT NULL,
      category VARCHAR NOT NULL DEFAULT 'uncategorized',
      amount DECIMAL(12, 2) NOT NULL,
      currency VARCHAR(3) NOT NULL DEFAULT 'INR',
      memo TEXT,
      source_file VARCHAR NOT NULL DEFAULT 'primary',
      PRIMARY KEY (dataset_id, id)
    );

    CREATE TABLE IF NOT EXISTS funds (
      id VARCHAR PRIMARY KEY,
      name VARCHAR NOT NULL,
      category VARCHAR NOT NULL
    );

    CREATE TABLE IF NOT EXISTS fund_nav_history (
      fund_id VARCHAR NOT NULL REFERENCES funds(id) ON DELETE CASCADE,
      nav_date DATE NOT NULL,
      nav DECIMAL(12, 4) NOT NULL,
      PRIMARY KEY (fund_id, nav_date)
    );

    CREATE TABLE IF NOT EXISTS holdings (
      dataset_id VARCHAR NOT NULL DEFAULT 'demo',
      fund_id VARCHAR NOT NULL REFERENCES funds(id) ON DELETE CASCADE,
      units DECIMAL(12, 4) NOT NULL,
      purchase_date DATE NOT NULL,
      purchase_nav DECIMAL(12, 4) NOT NULL,
      PRIMARY KEY (dataset_id, fund_id)
    );
  `);

  // Idempotent migration if an older schema existed without dataset_id, source_columns, or source_file
  await runner.query(`
    ALTER TABLE datasets ADD COLUMN IF NOT EXISTS source_files TEXT[];
    ALTER TABLE datasets ADD COLUMN IF NOT EXISTS source_columns TEXT[];
    ALTER TABLE transactions ADD COLUMN IF NOT EXISTS dataset_id VARCHAR NOT NULL DEFAULT 'demo';
    ALTER TABLE transactions ADD COLUMN IF NOT EXISTS source_file VARCHAR NOT NULL DEFAULT 'primary';
    ALTER TABLE holdings ADD COLUMN IF NOT EXISTS dataset_id VARCHAR NOT NULL DEFAULT 'demo';
  `);

  // Ensure composite primary keys exist when migrating legacy tables
  await runner.query(`
    DO $$
    BEGIN
      IF EXISTS (
        SELECT 1 FROM pg_constraint
        WHERE conrelid = 'transactions'::regclass AND contype = 'p'
          AND array_length(conkey, 1) = 1
      ) THEN
        ALTER TABLE transactions DROP CONSTRAINT transactions_pkey;
        ALTER TABLE transactions ADD PRIMARY KEY (dataset_id, id);
      END IF;

      IF EXISTS (
        SELECT 1 FROM pg_constraint
        WHERE conrelid = 'holdings'::regclass AND contype = 'p'
          AND array_length(conkey, 1) = 1
      ) THEN
        ALTER TABLE holdings DROP CONSTRAINT holdings_pkey;
        ALTER TABLE holdings ADD PRIMARY KEY (dataset_id, fund_id);
      END IF;
    END $$;
  `);

  await runner.query(`
    CREATE INDEX IF NOT EXISTS idx_transactions_dataset_date ON transactions(dataset_id, date);
    CREATE INDEX IF NOT EXISTS idx_transactions_dataset_category ON transactions(dataset_id, category);
    CREATE INDEX IF NOT EXISTS idx_transactions_dataset_clean_merchant ON transactions(dataset_id, clean_merchant);
    CREATE INDEX IF NOT EXISTS idx_datasets_expires_at ON datasets(expires_at) WHERE expires_at IS NOT NULL;
  `);
}

/**
 * Deletes expired uploaded session datasets to keep free-tier storage small.
 */
export async function cleanupExpiredDatasets(): Promise<number> {
  const result = await pool.query(`
    WITH expired AS (
      SELECT id FROM datasets
      WHERE id != 'demo'
        AND expires_at IS NOT NULL
        AND expires_at < NOW()
    ),
    del_tx AS (
      DELETE FROM transactions WHERE dataset_id IN (SELECT id FROM expired)
    ),
    del_hold AS (
      DELETE FROM holdings WHERE dataset_id IN (SELECT id FROM expired)
    )
    DELETE FROM datasets WHERE id IN (SELECT id FROM expired)
    RETURNING id;
  `);
  return result.rowCount ?? 0;
}
