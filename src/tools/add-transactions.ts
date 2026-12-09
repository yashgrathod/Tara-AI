import crypto from 'crypto';
import { createTool } from '@mastra/core/tools';
import { z } from 'zod';
import { pool } from '../db/index.js';
import { cleanMerchant, DEMO_DATASET_ID } from '../db/schema.js';
import { inferCategory, normalizeCurrency } from '../upload/parser.js';

export interface SessionDatasetContext {
  datasetId: string;
  mutated: boolean;
}

function getLocalTodayIso(): string {
  const now = new Date();
  return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
}

function normalizeIsoDate(raw: string | null | undefined, fallbackIso: string): string {
  if (!raw) return fallbackIso;
  const trimmed = raw.trim();
  const iso = trimmed.match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (iso) return `${iso[1]}-${iso[2]}-${iso[3]}`;
  const dmy = trimmed.match(/^(\d{2})[-/](\d{2})[-/](\d{4})/);
  if (dmy) return `${dmy[3]}-${dmy[2]}-${dmy[1]}`;
  return fallbackIso;
}

const AddTxItemSchema = z.object({
  date: z
    .string()
    .nullable()
    .optional()
    .describe('ISO YYYY-MM-DD date ONLY if explicitly specified by the user; otherwise null/omitted to use today.'),
  merchant: z.string().min(1).describe('Merchant, payee, or item name (e.g. "Trip", "Brother", "Mutual Fund")'),
  category: z
    .string()
    .optional()
    .default('uncategorized')
    .describe('Lowercase category: food, travel, investment, shopping, transfer, utilities, rent, health, entertainment, subscription, or uncategorized'),
  amount: z
    .number()
    .describe('Positive (> 0) for outflows/spending/investments; negative (< 0) ONLY for money received/refunds.'),
  currency: z.string().optional().default('INR').describe('Currency code, default "INR"'),
  memo: z.string().nullable().optional().describe('Optional short note'),
});

type AddTxItem = z.infer<typeof AddTxItemSchema>;

export function createAddTransactionsTool(
  sessionContext: SessionDatasetContext,
) {
  return createTool({
    id: 'add-transactions',
    description: `Append new personal finance transactions directly into the user's active isolated session dataset.
Use this tool whenever the user asks to add, record, log, or append new expenses, investments, transfers, or income mentioned in chat.
Strict Sign Convention:
- Positive amount (> 0): money leaving the user (expenses, trips, purchases, investments, money paid/sent out).
- Negative amount (< 0): money received by the user (salary, money received from someone, refunds).
If no date is mentioned for an item, omit date or pass null so it defaults to today's date.`,

    inputSchema: z.object({
      transactions: z.array(AddTxItemSchema).min(1).max(100),
    }),

    outputSchema: z.object({
      dataset_id: z.string(),
      added_count: z.number(),
      total_transactions: z.number(),
      added_transactions: z.array(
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
    }),

    execute: async (inputData) => {
      const todayIso = getLocalTodayIso();
      const targetDatasetId =
        sessionContext.datasetId === DEMO_DATASET_ID
          ? `sess_${crypto.randomUUID().replace(/-/g, '').slice(0, 16)}`
          : sessionContext.datasetId;

      const batchPrefix = `chat_${Date.now().toString(36)}`;
      const txItems = inputData.transactions as AddTxItem[];
      const normalized = txItems
        .filter((tx) => tx.merchant?.trim() && Number.isFinite(tx.amount) && tx.amount !== 0)
        .map((tx, idx) => {
          const merchant = tx.merchant.trim();
          const memo = tx.memo ? tx.memo.trim() : null;
          const date = normalizeIsoDate(tx.date, todayIso);
          const category = inferCategory(merchant, memo, tx.category);
          const currency = normalizeCurrency(tx.currency);
          return {
            id: `${batchPrefix}_${idx + 1}_${cleanMerchant(merchant).slice(0, 10)}`,
            date,
            merchant,
            category,
            amount: parseFloat(tx.amount.toFixed(2)),
            currency,
            memo,
          };
        });

      if (normalized.length === 0) {
        throw new Error('No valid non-zero transactions were provided to add.');
      }

      const client = await pool.connect();
      try {
        await client.query('BEGIN');

        await client.query(
          `INSERT INTO transactions (dataset_id, id, date, merchant, clean_merchant, category, amount, currency, memo, source_file)
           SELECT * FROM UNNEST(
             $1::varchar[], $2::varchar[], $3::date[], $4::varchar[],
             $5::varchar[], $6::varchar[], $7::numeric[], $8::varchar[], $9::text[], $10::varchar[]
           )`,
          [
            normalized.map(() => targetDatasetId),
            normalized.map((t) => t.id),
            normalized.map((t) => t.date),
            normalized.map((t) => t.merchant),
            normalized.map((t) => cleanMerchant(t.merchant)),
            normalized.map((t) => t.category),
            normalized.map((t) => t.amount),
            normalized.map((t) => t.currency),
            normalized.map((t) => t.memo),
            normalized.map(() => 'chat_entries'),
          ],
        );

        const countRes = await client.query(
          `SELECT COUNT(*) AS cnt FROM transactions WHERE dataset_id = $1`,
          [targetDatasetId],
        );
        const totalTransactions = parseInt(countRes.rows[0].cnt, 10);

        await client.query(
          `INSERT INTO datasets (id, source_name, source_files, transaction_count, holding_count, created_at, last_accessed_at, expires_at)
           VALUES ($1, $2, $3, $4, 0, NOW(), NOW(), NOW() + INTERVAL '24 hours')
           ON CONFLICT (id) DO UPDATE SET
             transaction_count = $4,
             source_files = CASE
               WHEN datasets.source_files IS NULL THEN $3
               WHEN 'chat_entries' = ANY(datasets.source_files) THEN datasets.source_files
               ELSE array_append(datasets.source_files, 'chat_entries')
             END,
             last_accessed_at = NOW(),
             expires_at = NOW() + INTERVAL '24 hours'`,
          [targetDatasetId, 'chat_entries', ['chat_entries'], totalTransactions],
        );

        await client.query('COMMIT');

        sessionContext.datasetId = targetDatasetId;
        sessionContext.mutated = true;

        return {
          dataset_id: targetDatasetId,
          added_count: normalized.length,
          total_transactions: totalTransactions,
          added_transactions: normalized,
        };
      } catch (err) {
        await client.query('ROLLBACK');
        throw err;
      } finally {
        client.release();
      }
    },
  });
}
