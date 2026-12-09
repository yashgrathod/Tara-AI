import fs from 'fs';
import path from 'path';
import { pool, sanitizeDatabaseUrl } from '../src/db/index.js';
import { cleanMerchant, DEMO_DATASET_ID, ensureSchema } from '../src/db/schema.js';

const DATA_DIR = process.env.DATA_DIR || './data/sample_a';

if (!sanitizeDatabaseUrl(process.env.DATABASE_URL)) {
  console.error('ERROR: DATABASE_URL environment variable is required.');
  process.exit(1);
}

if (!fs.existsSync(DATA_DIR)) {
  console.error(`ERROR: Directory not found at ${DATA_DIR}`);
  process.exit(1);
}

interface RawTransaction {
  id: string;
  date: string;
  merchant: string;
  category?: string;
  amount: number;
  currency?: string;
  memo?: string | null;
}

interface RawFund {
  id: string;
  name: string;
  category: string;
  history?: any[];
  nav?: any[];
  nav_points?: any[];
  monthly_nav?: any[];
  [key: string]: unknown;
}

interface RawHolding {
  fund_id: string;
  units: number;
  purchase_date: string;
  purchase_nav: number;
}

function extractNavPoints(fund: RawFund): { date: string; nav: number }[] {
  let rawPoints: any[] = [];
  if (Array.isArray(fund.history)) rawPoints = fund.history;
  else if (Array.isArray(fund.nav)) rawPoints = fund.nav;
  else if (Array.isArray(fund.nav_points)) rawPoints = fund.nav_points;
  else if (Array.isArray(fund.monthly_nav)) rawPoints = fund.monthly_nav;
  else {
    for (const [key, value] of Object.entries(fund)) {
      if (/^\d{4}-\d{2}-\d{2}$/.test(key) && typeof value === 'number') {
        rawPoints.push({ date: key, nav: value });
      }
    }
  }

  const points: { date: string; nav: number }[] = [];
  for (const point of rawPoints) {
    const dateStr = point.date || point.month || point.nav_date;
    const navVal = point.nav !== undefined ? point.nav : point.value;
    if (dateStr && navVal !== undefined) {
      points.push({ date: String(dateStr), nav: Number(navVal) });
    }
  }
  return points;
}

async function ingest() {
  const start = Date.now();
  const client = await pool.connect();

  try {
    await client.query('BEGIN');
    await ensureSchema(client);

    // Refresh only the demo dataset + market reference tables so active user sessions are undisturbed
    await client.query(`DELETE FROM transactions WHERE dataset_id = $1`, [DEMO_DATASET_ID]);
    await client.query(`DELETE FROM holdings WHERE dataset_id = $1`, [DEMO_DATASET_ID]);
    await client.query(`TRUNCATE TABLE fund_nav_history, funds CASCADE`);

    let txCount = 0;
    let holdingCount = 0;

    // 1. Batched transactions insert via UNNEST
    const txPath = path.join(DATA_DIR, 'transactions.json');
    if (fs.existsSync(txPath)) {
      const txData = JSON.parse(fs.readFileSync(txPath, 'utf8')) as RawTransaction[];
      if (txData.length > 0) {
        const CHUNK_SIZE = 500;
        for (let i = 0; i < txData.length; i += CHUNK_SIZE) {
          const chunk = txData.slice(i, i + CHUNK_SIZE);
          const datasetIds = chunk.map(() => DEMO_DATASET_ID);
          const ids = chunk.map((t) => t.id);
          const dates = chunk.map((t) => t.date);
          const merchants = chunk.map((t) => t.merchant);
          const cleanMerchants = chunk.map((t) => cleanMerchant(t.merchant));
          const categories = chunk.map((t) => t.category || 'uncategorized');
          const amounts = chunk.map((t) => Number(t.amount));
          const currencies = chunk.map((t) => t.currency || 'INR');
          const memos = chunk.map((t) => t.memo ?? null);

          await client.query(
            `INSERT INTO transactions (dataset_id, id, date, merchant, clean_merchant, category, amount, currency, memo)
             SELECT * FROM UNNEST(
               $1::varchar[], $2::varchar[], $3::date[], $4::varchar[],
               $5::varchar[], $6::varchar[], $7::numeric[], $8::varchar[], $9::text[]
             )
             ON CONFLICT (dataset_id, id) DO UPDATE SET
               date = EXCLUDED.date,
               merchant = EXCLUDED.merchant,
               clean_merchant = EXCLUDED.clean_merchant,
               category = EXCLUDED.category,
               amount = EXCLUDED.amount,
               currency = EXCLUDED.currency,
               memo = EXCLUDED.memo`,
            [datasetIds, ids, dates, merchants, cleanMerchants, categories, amounts, currencies, memos],
          );
        }
        txCount = txData.length;
      }
      console.log(`Ingested ${txCount} transactions.`);
    } else {
      console.warn('transactions.json not found in DATA_DIR');
    }

    // 2. Batched funds & NAV history insert
    const fundsPath = path.join(DATA_DIR, 'funds.json');
    if (fs.existsSync(fundsPath)) {
      const fundsData = JSON.parse(fs.readFileSync(fundsPath, 'utf8')) as RawFund[];
      if (fundsData.length > 0) {
        await client.query(
          `INSERT INTO funds (id, name, category)
           SELECT * FROM UNNEST($1::varchar[], $2::varchar[], $3::varchar[])
           ON CONFLICT (id) DO UPDATE SET name = EXCLUDED.name, category = EXCLUDED.category`,
          [
            fundsData.map((f) => f.id),
            fundsData.map((f) => f.name),
            fundsData.map((f) => f.category),
          ],
        );

        const navFundIds: string[] = [];
        const navDates: string[] = [];
        const navValues: number[] = [];

        for (const fund of fundsData) {
          for (const point of extractNavPoints(fund)) {
            navFundIds.push(fund.id);
            navDates.push(point.date);
            navValues.push(point.nav);
          }
        }

        if (navFundIds.length > 0) {
          await client.query(
            `INSERT INTO fund_nav_history (fund_id, nav_date, nav)
             SELECT * FROM UNNEST($1::varchar[], $2::date[], $3::numeric[])
             ON CONFLICT (fund_id, nav_date) DO UPDATE SET nav = EXCLUDED.nav`,
            [navFundIds, navDates, navValues],
          );
        }
        console.log(`Ingested ${fundsData.length} funds and ${navFundIds.length} NAV points.`);
      }
    } else {
      console.warn('funds.json not found in DATA_DIR');
    }

    // 3. Batched holdings insert
    const holdingsPath = path.join(DATA_DIR, 'holdings.json');
    if (fs.existsSync(holdingsPath)) {
      const holdingsData = JSON.parse(fs.readFileSync(holdingsPath, 'utf8')) as RawHolding[];
      if (holdingsData.length > 0) {
        await client.query(
          `INSERT INTO holdings (dataset_id, fund_id, units, purchase_date, purchase_nav)
           SELECT * FROM UNNEST($1::varchar[], $2::varchar[], $3::numeric[], $4::date[], $5::numeric[])
           ON CONFLICT (dataset_id, fund_id) DO UPDATE SET
             units = EXCLUDED.units,
             purchase_date = EXCLUDED.purchase_date,
             purchase_nav = EXCLUDED.purchase_nav`,
          [
            holdingsData.map(() => DEMO_DATASET_ID),
            holdingsData.map((h) => h.fund_id),
            holdingsData.map((h) => Number(h.units)),
            holdingsData.map((h) => h.purchase_date),
            holdingsData.map((h) => Number(h.purchase_nav)),
          ],
        );
        holdingCount = holdingsData.length;
      }
      console.log(`Ingested ${holdingCount} holdings.`);
    } else {
      console.warn('holdings.json not found in DATA_DIR');
    }

    // 4. Register/update demo dataset record
    await client.query(
      `INSERT INTO datasets (id, source_name, transaction_count, holding_count, created_at, last_accessed_at, expires_at)
       VALUES ($1, $2, $3, $4, NOW(), NOW(), NULL)
       ON CONFLICT (id) DO UPDATE SET
         source_name = EXCLUDED.source_name,
         transaction_count = EXCLUDED.transaction_count,
         holding_count = EXCLUDED.holding_count,
         last_accessed_at = NOW(),
         expires_at = NULL`,
      [DEMO_DATASET_ID, path.basename(path.resolve(DATA_DIR)), txCount, holdingCount],
    );

    await client.query('COMMIT');
    console.log(`Ingestion completed successfully in ${Date.now() - start}ms.`);
  } catch (error) {
    await client.query('ROLLBACK');
    console.error('Ingestion failed:', error);
    process.exit(1);
  } finally {
    client.release();
    await pool.end();
  }
}

ingest();
