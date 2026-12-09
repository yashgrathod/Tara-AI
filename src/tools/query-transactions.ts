import { createTool } from '@mastra/core/tools';
import { z } from 'zod';
import { pool } from '../db/index.js';
import { cleanMerchant, DEMO_DATASET_ID } from '../db/schema.js';

export function createQueryTransactionsTool(
  datasetOrGetter: string | (() => string) = DEMO_DATASET_ID,
) {
  const getDatasetId =
    typeof datasetOrGetter === 'function' ? datasetOrGetter : () => datasetOrGetter;
  return createTool({
    id: 'query-transactions',
    description: `Query the user's personal transaction history stored in Postgres.
Use this tool for ANY question about spending, expenses, merchants, categories, refunds, recurring subscriptions, or transaction lookups.
It can filter by date range, merchant name, and category, and compute grouped breakdowns or recurring charge detection directly in SQL.
It returns:
  - spend: sum of positive (outflow) amounts only
  - net_spend: sum of ALL amounts (positive outflows minus negative refunds)
  - count: number of matching transactions
  - grouped_breakdown: SQL GROUP BY aggregation when groupBy is 'category', 'month', or 'merchant'
  - recurring_charges: detected recurring merchants/subscriptions when detectRecurring is 'true'
  - transactions: individual rows (up to 50)
By default, internal self-transfers (category = 'transfer') are excluded.
Refunds appear as negative amounts and reduce net_spend but not spend.
All monetary values are rounded to 2 decimal places.`,

    inputSchema: z.object({
      startDate: z
        .string()
        .default('')
        .describe('ISO date string (YYYY-MM-DD) for the start of the date range (inclusive). Use "" if not filtering by date.'),
      endDate: z
        .string()
        .default('')
        .describe('ISO date string (YYYY-MM-DD) for the end of the date range (inclusive). Use "" if not filtering by date.'),
      merchant: z
        .string()
        .default('')
        .describe('Merchant name to filter by (fuzzy matched). Use "" if not filtering by merchant.'),
      category: z
        .string()
        .default('')
        .describe('Category to filter by, e.g. "food", "entertainment". Use "" if not filtering by category.'),
      excludeTransfers: z
        .string()
        .default('true')
        .describe('Set to "true" to exclude self-transfers, "false" to include them.'),
      groupBy: z
        .enum(['none', 'category', 'month', 'month_category', 'merchant'])
        .default('none')
        .describe('Set to "month_category" for a month-by-category breakdown across all months in one query, or "category", "month", or "merchant" for single-dimension SQL totals.'),
      detectRecurring: z
        .string()
        .default('false')
        .describe('Set to "true" to automatically detect recurring charges and subscriptions across the dataset.'),
    }),

    outputSchema: z.object({
      currency: z.string().describe('Currency code for the dataset, e.g. "INR" (display INR values with ₹).'),
      spend: z.number().describe('Sum of positive (outflow) amounts only.'),
      net_spend: z
        .number()
        .describe('Sum of all amounts (outflows minus refund inflows).'),
      count: z.number().describe('Number of matching transactions.'),
      refund_count: z.number().describe('Number of refund transactions (negative amounts).'),
      refund_total: z.number().describe('Absolute sum of refund amounts.'),
      grouped_breakdown: z
        .array(
          z.object({
            group: z.string(),
            month: z.string().optional(),
            category: z.string().optional(),
            spend: z.number(),
            net_spend: z.number(),
            count: z.number(),
          }),
        )
        .optional(),
      recurring_charges: z
        .array(
          z.object({
            merchant: z.string(),
            category: z.string(),
            occurrences: z.number(),
            months_active: z.number(),
            avg_amount: z.number(),
            total_spend: z.number(),
            last_date: z.string(),
          }),
        )
        .optional(),
      transactions: z.array(
        z.object({
          id: z.string(),
          date: z.string(),
          merchant: z.string(),
          category: z.string(),
          amount: z.number(),
          currency: z.string(),
          memo: z.string().nullable(),
        }),
      ),
      diagnostic_note: z
        .string()
        .optional()
        .describe('Helpful context when 0 rows matched (e.g., category/merchant not detected, available categories, uploaded column names, and dataset date range).'),
    }),

    execute: async (inputData) => {
      const {
        startDate,
        endDate,
        merchant,
        category,
        excludeTransfers,
        groupBy,
        detectRecurring,
      } = inputData;

      const datasetId = getDatasetId();
      const conditions: string[] = ['dataset_id = $1'];
      const params: unknown[] = [datasetId];
      let paramIndex = 2;

      if (startDate) {
        conditions.push(`date >= $${paramIndex++}`);
        params.push(startDate);
      }
      if (endDate) {
        conditions.push(`date <= $${paramIndex++}`);
        params.push(endDate);
      }

      if (merchant) {
        const firstWord = cleanMerchant(merchant);
        if (firstWord && firstWord !== 'unknown') {
          conditions.push(`(clean_merchant LIKE $${paramIndex} OR LOWER(merchant) LIKE $${paramIndex})`);
          params.push(`%${firstWord}%`);
          paramIndex++;
        }
      }

      if (category) {
        conditions.push(`LOWER(category) = LOWER($${paramIndex++})`);
        params.push(category);
      }

      if (excludeTransfers !== 'false') {
        conditions.push(`LOWER(category) != 'transfer'`);
      }

      const whereClause = `WHERE ${conditions.join(' AND ')}`;

      const aggQuery = `
        SELECT
          COALESCE(MAX(currency), 'INR') AS currency,
          COALESCE(SUM(CASE WHEN amount > 0 THEN amount ELSE 0 END), 0) AS spend,
          COALESCE(SUM(amount), 0) AS net_spend,
          COUNT(*) AS count,
          COALESCE(SUM(CASE WHEN amount < 0 THEN 1 ELSE 0 END), 0) AS refund_count,
          COALESCE(SUM(CASE WHEN amount < 0 THEN ABS(amount) ELSE 0 END), 0) AS refund_total
        FROM transactions
        ${whereClause}
      `;
      const aggResult = await pool.query(aggQuery, params);
      const agg = aggResult.rows[0];

      let grouped_breakdown:
        | { group: string; spend: number; net_spend: number; count: number }[]
        | undefined;

      if (groupBy && groupBy !== 'none') {
        if (groupBy === 'month_category' || groupBy === 'source_file_category') {
          const dimExpr =
            groupBy === 'month_category' ? `TO_CHAR(date, 'YYYY-MM')` : `source_file`;
          const groupQuery = `
            SELECT
              ${dimExpr} AS primary_grp,
              category AS cat_grp,
              COALESCE(SUM(CASE WHEN amount > 0 THEN amount ELSE 0 END), 0) AS spend,
              COALESCE(SUM(amount), 0) AS net_spend,
              COUNT(*) AS count
            FROM transactions
            ${whereClause}
            GROUP BY primary_grp, cat_grp
            ORDER BY primary_grp ASC, spend DESC
            LIMIT 250
          `;
          const groupRes = await pool.query(groupQuery, params);
          grouped_breakdown = groupRes.rows.map((r: any) => ({
            group: `${r.primary_grp} | ${r.cat_grp}`,
            spend: parseFloat(parseFloat(r.spend).toFixed(2)),
            net_spend: parseFloat(parseFloat(r.net_spend).toFixed(2)),
            count: parseInt(r.count, 10),
          }));
        } else {
          const groupExpr =
            groupBy === 'category'
              ? 'category'
              : groupBy === 'month'
                ? `TO_CHAR(date, 'YYYY-MM')`
                : groupBy === 'source_file'
                  ? 'source_file'
                  : 'clean_merchant';
          const orderExpr =
            groupBy === 'month' || groupBy === 'source_file' ? 'grp ASC' : 'spend DESC';

          const groupQuery = `
            SELECT
              ${groupExpr} AS grp,
              COALESCE(SUM(CASE WHEN amount > 0 THEN amount ELSE 0 END), 0) AS spend,
              COALESCE(SUM(amount), 0) AS net_spend,
              COUNT(*) AS count
            FROM transactions
            ${whereClause}
            GROUP BY grp
            ORDER BY ${orderExpr}
            LIMIT 50
          `;
          const groupRes = await pool.query(groupQuery, params);
          grouped_breakdown = groupRes.rows.map((r: any) => ({
            group: String(r.grp),
            spend: parseFloat(parseFloat(r.spend).toFixed(2)),
            net_spend: parseFloat(parseFloat(r.net_spend).toFixed(2)),
            count: parseInt(r.count, 10),
          }));
        }
      }

      let recurring_charges:
        | {
          merchant: string;
          category: string;
          occurrences: number;
          months_active: number;
          avg_amount: number;
          total_spend: number;
          last_date: string;
        }[]
        | undefined;

      if (String(detectRecurring).toLowerCase() === 'true') {
        // Detect recurring outflows: either labeled 'subscription' OR appearing across >=2 distinct months
        // with low amount variance (stddev <= 25% of mean) or at least 3 repeated monthly charges.
        const recurringQuery = `
          SELECT
            MAX(merchant) AS merchant,
            MAX(category) AS category,
            COUNT(*) AS occurrences,
            COUNT(DISTINCT TO_CHAR(date, 'YYYY-MM')) AS months_active,
            AVG(amount) AS avg_amount,
            SUM(amount) AS total_spend,
            MAX(date) AS last_date,
            COALESCE(STDDEV_POP(amount), 0) AS amount_stddev
          FROM transactions
          ${whereClause} AND amount > 0
          GROUP BY clean_merchant
          HAVING
            LOWER(MAX(category)) = 'subscription'
            OR (
              COUNT(DISTINCT TO_CHAR(date, 'YYYY-MM')) >= 2
              AND (
                COALESCE(STDDEV_POP(amount), 0) <= AVG(amount) * 0.25
                OR COUNT(DISTINCT TO_CHAR(date, 'YYYY-MM')) >= 3
              )
            )
          ORDER BY months_active DESC, total_spend DESC
          LIMIT 30
        `;
        const recRes = await pool.query(recurringQuery, params);
        recurring_charges = recRes.rows.map((r: any) => ({
          merchant: String(r.merchant),
          category: String(r.category),
          occurrences: parseInt(r.occurrences, 10),
          months_active: parseInt(r.months_active, 10),
          avg_amount: parseFloat(parseFloat(r.avg_amount).toFixed(2)),
          total_spend: parseFloat(parseFloat(r.total_spend).toFixed(2)),
          last_date:
            r.last_date instanceof Date
              ? r.last_date.toISOString().split('T')[0]
              : String(r.last_date),
        }));
      }

      const listQuery = `
        SELECT id, date, merchant, category, amount, currency, memo
        FROM transactions
        ${whereClause}
        ORDER BY date DESC
        LIMIT 50
      `;
      const listResult = await pool.query(listQuery, params);
      const totalCount = parseInt(agg.count, 10);

      let diagnostic_note: string | undefined;
      if (totalCount === 0) {
        const [metaRes, catsRes, dsRes] = await Promise.all([
          pool.query(
            `SELECT MIN(date) AS min_date, MAX(date) AS max_date, COUNT(*) AS total_rows
             FROM transactions WHERE dataset_id = $1`,
            [datasetId],
          ),
          pool.query(
            `SELECT DISTINCT category FROM transactions WHERE dataset_id = $1 ORDER BY category`,
            [datasetId],
          ),
          pool.query(
            `SELECT source_columns FROM datasets WHERE id = $1`,
            [datasetId],
          ),
        ]);

        const meta = metaRes.rows[0];
        const fmtDate = (d: unknown) =>
          d instanceof Date ? d.toISOString().split('T')[0] : d ? String(d) : null;
        const minDate = fmtDate(meta?.min_date);
        const maxDate = fmtDate(meta?.max_date);
        const availableCats: string[] = catsRes.rows.map((r: any) => String(r.category));
        const sourceCols: string[] = Array.isArray(dsRes.rows[0]?.source_columns)
          ? dsRes.rows[0].source_columns
          : [];

        const requestedTerm = category || merchant;
        if (requestedTerm) {
          const anyDateCheck = category
            ? await pool.query(
              `SELECT COUNT(*) AS cnt FROM transactions
                 WHERE dataset_id = $1 AND (LOWER(category) = LOWER($2) OR LOWER(merchant) LIKE $3 OR LOWER(memo) LIKE $3)`,
              [datasetId, category, `%${category.toLowerCase()}%`],
            )
            : await pool.query(
              `SELECT COUNT(*) AS cnt FROM transactions
                 WHERE dataset_id = $1 AND (clean_merchant LIKE $2 OR LOWER(merchant) LIKE $2)`,
              [datasetId, `%${cleanMerchant(merchant)}%`],
            );

          const existsElsewhere = parseInt(anyDateCheck.rows[0]?.cnt || '0', 10) > 0;
          if (existsElsewhere && (startDate || endDate)) {
            diagnostic_note = `"${requestedTerm}" exists in this dataset, but not within the requested date range (${startDate || 'start'} to ${endDate || 'end'}). Dataset date range: ${minDate} to ${maxDate}.`;
          } else {
            const catSuffix = availableCats.length
              ? ` Detected categories: ${availableCats.join(', ')}.`
              : '';
            const colSuffix = sourceCols.length
              ? ` Uploaded columns: ${sourceCols.join(', ')}.`
              : '';
            diagnostic_note = `${requestedTerm} was not detected in this dataset. Kindly specify which column, category, or merchant represents it.${catSuffix}${colSuffix}`;
          }
        } else if (minDate && maxDate) {
          diagnostic_note = `No transactions matched the requested date range (${startDate || 'start'} to ${endDate || 'end'}). Dataset covers ${minDate} to ${maxDate}.`;
        } else {
          diagnostic_note = 'This dataset currently has no transactions.';
        }
      }

      return {
        currency: String(agg.currency || 'INR'),
        spend: parseFloat(parseFloat(agg.spend).toFixed(2)),
        net_spend: parseFloat(parseFloat(agg.net_spend).toFixed(2)),
        count: totalCount,
        refund_count: parseInt(agg.refund_count, 10),
        refund_total: parseFloat(parseFloat(agg.refund_total).toFixed(2)),
        ...(grouped_breakdown ? { grouped_breakdown } : {}),
        ...(recurring_charges ? { recurring_charges } : {}),
        ...(diagnostic_note ? { diagnostic_note } : {}),
        transactions: listResult.rows.map((row: any) => ({
          id: row.id,
          date: row.date instanceof Date ? row.date.toISOString().split('T')[0] : String(row.date),
          merchant: row.merchant,
          category: row.category,
          amount: parseFloat(parseFloat(row.amount).toFixed(2)),
          currency: row.currency,
          memo: row.memo || null,
        })),
      };
    },
  });
}

export const queryTransactions = createQueryTransactionsTool(DEMO_DATASET_ID);
