import { Pool } from 'pg';
import dotenv from 'dotenv';

dotenv.config();

/**
 * Normalizes a PostgreSQL connection string (defensively stripping accidental
 * duplicated `DATABASE_URL=` prefixes or surrounding quotes).
 */
export function sanitizeDatabaseUrl(raw?: string): string {
  if (!raw) return '';
  let cleaned = raw.trim();
  if (
    (cleaned.startsWith('"') && cleaned.endsWith('"')) ||
    (cleaned.startsWith("'") && cleaned.endsWith("'"))
  ) {
    cleaned = cleaned.slice(1, -1).trim();
  }
  while (cleaned.startsWith('DATABASE_URL=')) {
    cleaned = cleaned.slice('DATABASE_URL='.length).trim();
  }
  return cleaned;
}

const connectionString = sanitizeDatabaseUrl(process.env.DATABASE_URL);
const isLocalDb =
  connectionString.includes('localhost') ||
  connectionString.includes('127.0.0.1');

export const pool = new Pool({
  connectionString: connectionString || undefined,
  ssl: isLocalDb ? false : { rejectUnauthorized: false },
  max: 5,
  idleTimeoutMillis: 10_000,
  connectionTimeoutMillis: 10_000,
  keepAlive: true,
});

// Prevent unhandled 'error' events on idle pooled clients when Neon scales to zero
pool.on('error', (err) => {
  console.warn('[DB Pool] Idle client error (will reconnect on next query):', err.message);
});
