import path from 'path';
import * as XLSX from 'xlsx';
import { PDFParse } from 'pdf-parse';
import { Agent } from '@mastra/core/agent';
import { z } from 'zod';
import { cleanMerchant } from '../db/schema.js';
import { getFallbackModel, getPrimaryModel } from '../mastra/model.js';

export const MAX_UPLOAD_ROWS = 10_000;
export const NON_FINANCIAL_DOC_ERROR = 'Please attach a financial document';

export const NormalizedTransactionSchema = z.object({
  id: z.string().min(1),
  date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  merchant: z.string().min(1),
  category: z.string().min(1),
  amount: z.number().finite(),
  currency: z.string().min(1).max(8),
  memo: z.string().nullable(),
});

export type NormalizedTransaction = z.infer<typeof NormalizedTransactionSchema>;

export const NormalizedHoldingSchema = z.object({
  fund_id: z.string().min(1),
  units: z.number().positive(),
  purchase_date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  purchase_nav: z.number().positive(),
});

export type NormalizedHolding = z.infer<typeof NormalizedHoldingSchema>;

export interface ParsedUploadResult {
  source_name: string;
  source_columns?: string[];
  format: 'spreadsheet' | 'unstructured';
  transaction_count: number;
  holding_count: number;
  summary: {
    total_spend: number;
    net_spend: number;
    date_range: { min: string | null; max: string | null };
    categories: Record<string, number>;
  };
  preview_rows: NormalizedTransaction[];
  transactions: NormalizedTransaction[];
  holdings: NormalizedHolding[];
  warnings: string[];
}

const ColumnMapSchema = z.object({
  is_financial_spreadsheet: z
    .boolean()
    .describe('True ONLY if the spreadsheet contains financial transactions, expenses, bank/card statements, or spending/income records. False for non-financial tables.'),
  date: z.string().nullable(),
  merchant: z.string().nullable(),
  category: z.string().nullable(),
  amount: z.string().nullable(),
  debit: z.string().nullable(),
  credit: z.string().nullable(),
  currency: z.string().nullable(),
  memo: z.string().nullable(),
});

type ColumnMap = z.infer<typeof ColumnMapSchema>;

const UnstructuredExtractionSchema = z.object({
  is_financial_document: z
    .boolean()
    .describe('True ONLY if the text contains real financial records, bank/UPI transactions, invoices, receipts, or spending/income logs. False for resumes, essays, stories, code, recipes, or random non-financial text.'),
  transactions: z.array(
    z.object({
      date: z
        .string()
        .nullable()
        .describe('ISO date YYYY-MM-DD ONLY if a date is explicitly written in the text; otherwise null. Never guess or invent a date.'),
      merchant: z.string().describe('Merchant or payee name'),
      category: z
        .string()
        .describe('Lowercase category: food, transport, subscription, rent, utilities, shopping, health, entertainment, travel, transfer, or uncategorized'),
      amount: z
        .number()
        .describe('Strict sign convention: POSITIVE (> 0) for money leaving the user (purchases, deductions, investments, or money sent/returned/paid back to someone else); NEGATIVE (< 0) ONLY for money received by the user (salary, incoming transfers, or merchant refunds received)'),
      currency: z.string().default('INR').describe('3-letter currency code such as INR or USD'),
      memo: z.string().nullable().default(null).describe('Short description or reference'),
    }),
  ),
});

const CATEGORY_RULES: [RegExp, string][] = [
  [/\b(netflix|spotify|prime\s*video|hotstar|youtube|apple\.com\/bill|icloud|chatgpt|openai)\b/i, 'subscription'],
  [/\b(swiggy|zomato|blinkit|zepto|bigbasket|instamart|starbucks|cafe|coffee|restaurant|dining|bakery|pizza|burger|kfc|mcdonald)\b/i, 'food'],
  [/\b(uber|ola|rapido|irctc|metro|rail|petrol|diesel|fuel|shell|hpcl|bpcl|fastag|indigo|air\s*india|vistara|flight)\b/i, 'transport'],
  [/\b(rent|landlord|lease|nobroker|housing|maintenance)\b/i, 'rent'],
  [/\b(electricity|bescom|msedcl|water\s*bill|gas\s*bill|airtel|jio|vi\b|broadband|fiber|recharge)\b/i, 'utilities'],
  [/\b(apollo|pharmeasy|1mg|medplus|pharmacy|hospital|clinic|dental|doctor|diagnostic)\b/i, 'health'],
  [/\b(amazon|flipkart|myntra|ajio|nykaa|ikea|decathlon|croma|reliance\s*digital)\b/i, 'shopping'],
  [/\b(bookmyshow|pvr|inox|cinema|movie|steam|playstation|xbox|gaming)\b/i, 'entertainment'],
  [/\b(self\s*transfer|own\s*account|internal\s*transfer|neft.*self|imps.*self)\b/i, 'transfer'],
];

export function inferCategory(merchant: string, memo: string | null, rawCategory?: string): string {
  const cleanedRaw = (rawCategory || '').trim().toLowerCase();
  if (cleanedRaw && cleanedRaw !== 'uncategorized' && cleanedRaw !== 'other' && cleanedRaw !== 'general') {
    return cleanedRaw;
  }
  const haystack = `${merchant} ${memo || ''}`;
  for (const [pattern, cat] of CATEGORY_RULES) {
    if (pattern.test(haystack)) return cat;
  }
  return 'uncategorized';
}

function parseDateValue(val: unknown): string | null {
  if (val === null || val === undefined || val === '') return null;

  if (val instanceof Date && !isNaN(val.getTime())) {
    return val.toISOString().split('T')[0];
  }

  if (typeof val === 'number' && val > 20000 && val < 80000) {
    // Excel serial date number
    const parsed = XLSX.SSF.parse_date_code(val);
    if (parsed && parsed.y && parsed.m && parsed.d) {
      const mm = String(parsed.m).padStart(2, '0');
      const dd = String(parsed.d).padStart(2, '0');
      return `${parsed.y}-${mm}-${dd}`;
    }
  }

  const str = String(val).trim();
  if (!str) return null;

  // YYYY-MM-DD or YYYY/MM/DD
  const isoMatch = str.match(/^(\d{4})[-/](\d{1,2})[-/](\d{1,2})/);
  if (isoMatch) {
    return `${isoMatch[1]}-${isoMatch[2].padStart(2, '0')}-${isoMatch[3].padStart(2, '0')}`;
  }

  // DD/MM/YYYY or DD-MM-YYYY
  const dmyMatch = str.match(/^(\d{1,2})[-/](\d{1,2})[-/](\d{2,4})/);
  if (dmyMatch) {
    const day = dmyMatch[1].padStart(2, '0');
    const month = dmyMatch[2].padStart(2, '0');
    let year = dmyMatch[3];
    if (year.length === 2) year = `20${year}`;
    const numMonth = parseInt(month, 10);
    const numDay = parseInt(day, 10);
    if (numMonth >= 1 && numMonth <= 12 && numDay >= 1 && numDay <= 31) {
      return `${year}-${month}-${day}`;
    }
    // Fallback if MM/DD/YYYY
    if (numDay >= 1 && numDay <= 12 && numMonth >= 1 && numMonth <= 31) {
      return `${year}-${day}-${month}`;
    }
  }

  const dt = new Date(str);
  if (!isNaN(dt.getTime())) {
    return dt.toISOString().split('T')[0];
  }
  return null;
}

function parseAmountValue(val: unknown): number | null {
  if (val === null || val === undefined || val === '') return null;
  if (typeof val === 'number') return Number.isFinite(val) ? val : null;

  let str = String(val).trim();
  if (!str) return null;

  const isParenNeg = /^\(.*\)$/.test(str);
  const isCr = /\bcr\b/i.test(str);
  const isDr = /\bdr\b/i.test(str);
  str = str.replace(/[₹$€£,\s()]/g, '').replace(/\b(cr|dr|inr|usd)\b/gi, '');

  const parsed = parseFloat(str);
  if (!Number.isFinite(parsed)) return null;

  if (isParenNeg || isCr) return -Math.abs(parsed);
  if (isDr) return Math.abs(parsed);
  return parsed;
}

function detectColumnsHeuristically(headers: string[]): ColumnMap {
  const findCol = (patterns: RegExp[]): string | null => {
    for (const pat of patterns) {
      const match = headers.find((h) => pat.test(h.trim()));
      if (match) return match;
    }
    return null;
  };

  return {
    is_financial_spreadsheet: true,
    date: findCol([/^date$/i, /txn.*date|transaction.*date|value.*date|posted/i, /date/i]),
    merchant: findCol([
      /^merchant$/i,
      /description|narration|particulars|payee|vendor|merchant/i,
      /details|remark|name/i,
    ]),
    category: findCol([/^category$/i, /category|spend.*type/i]),
    amount: findCol([/^amount$/i, /amount|net.*amt|value/i]),
    debit: findCol([/^debit$/i, /debit|withdrawal|dr\b|outflow|spent/i]),
    credit: findCol([/^credit$/i, /credit|deposit|cr\b|inflow|refund/i]),
    currency: findCol([/^currency$/i, /currency|ccy/i]),
    memo: findCol([/^memo$/i, /memo|notes|reference|ref\b/i]),
  };
}

async function runWithModelFallback<T>(
  runner: (model: any) => Promise<T>,
): Promise<T> {
  const primary = getPrimaryModel();
  try {
    return await runner(primary.model);
  } catch (err) {
    const fallback = getFallbackModel(primary.provider);
    if (!fallback) throw err;
    return await runner(fallback.model);
  }
}

async function detectColumnsWithLlm(
  headers: string[],
  sampleRows: Record<string, unknown>[],
): Promise<ColumnMap> {
  const prompt = `Inspect this spreadsheet and determine if it is a financial transaction/expense/statement sheet.
Headers: ${JSON.stringify(headers)}
Sample rows: ${JSON.stringify(sampleRows.slice(0, 3))}

If this is NOT a financial document (e.g. student grades, product inventory, employee directory, sports stats, random text), set is_financial_spreadsheet=false and all columns to null.
Otherwise set is_financial_spreadsheet=true and return the exact matching header name (or null if absent) for:
- date: transaction date column
- merchant: merchant / narration / description / payee column
- category: category column (if present)
- amount: single signed amount column (if present)
- debit: outflow/withdrawal column (if separate from credit)
- credit: inflow/refund/deposit column (if separate from debit)
- currency: currency code column (if present)
- memo: extra notes/reference column (if present)`;

  return runWithModelFallback(async (model) => {
    const mapper = new Agent({
      id: 'schema-mapper',
      name: 'SchemaMapper',
      instructions: 'You map spreadsheet headers accurately to transaction schema keys.',
      model,
    });
    const result = await mapper.generate(prompt, {
      structuredOutput: { schema: ColumnMapSchema },
    });
    return result.object;
  });
}

function buildSummary(transactions: NormalizedTransaction[]): ParsedUploadResult['summary'] {
  let totalSpend = 0;
  let netSpend = 0;
  let minDate: string | null = null;
  let maxDate: string | null = null;
  const categories: Record<string, number> = {};

  for (const tx of transactions) {
    if (tx.amount > 0) totalSpend += tx.amount;
    netSpend += tx.amount;
    if (!minDate || tx.date < minDate) minDate = tx.date;
    if (!maxDate || tx.date > maxDate) maxDate = tx.date;
    categories[tx.category] = (categories[tx.category] || 0) + 1;
  }

  return {
    total_spend: parseFloat(totalSpend.toFixed(2)),
    net_spend: parseFloat(netSpend.toFixed(2)),
    date_range: { min: minDate, max: maxDate },
    categories,
  };
}

function tryParseHoldingsSheet(workbook: XLSX.WorkBook): NormalizedHolding[] {
  const holdingsSheetName = workbook.SheetNames.find((name) =>
    /holding|portfolio|investment|fund/i.test(name),
  );
  if (!holdingsSheetName || workbook.SheetNames.length < 2) return [];

  const sheet = workbook.Sheets[holdingsSheetName];
  const rows = XLSX.utils.sheet_to_json<Record<string, unknown>>(sheet, { defval: '' });
  const holdings: NormalizedHolding[] = [];

  for (const row of rows) {
    const keys = Object.keys(row);
    const fundKey = keys.find((k) => /fund_id|fund/i.test(k));
    const unitsKey = keys.find((k) => /units|qty|quantity/i.test(k));
    const dateKey = keys.find((k) => /purchase_date|date/i.test(k));
    const navKey = keys.find((k) => /purchase_nav|nav|price/i.test(k));
    if (!fundKey || !unitsKey || !dateKey || !navKey) continue;

    const fundId = String(row[fundKey] || '').trim();
    const units = parseAmountValue(row[unitsKey]);
    const purchaseDate = parseDateValue(row[dateKey]);
    const purchaseNav = parseAmountValue(row[navKey]);

    if (fundId && units && units > 0 && purchaseDate && purchaseNav && purchaseNav > 0) {
      holdings.push({
        fund_id: fundId,
        units: parseFloat(units.toFixed(4)),
        purchase_date: purchaseDate,
        purchase_nav: parseFloat(purchaseNav.toFixed(4)),
      });
    }
  }
  return holdings;
}

export async function parseSpreadsheetBuffer(
  buffer: Buffer,
  sourceName: string,
): Promise<ParsedUploadResult> {
  const workbook = XLSX.read(buffer, { type: 'buffer', cellDates: true });
  const firstSheetName = workbook.SheetNames[0];
  if (!firstSheetName) {
    throw new Error(NON_FINANCIAL_DOC_ERROR);
  }

  const sheet = workbook.Sheets[firstSheetName];
  const rawRows = XLSX.utils.sheet_to_json<Record<string, unknown>>(sheet, { defval: '' });

  if (rawRows.length === 0) {
    throw new Error(NON_FINANCIAL_DOC_ERROR);
  }
  if (rawRows.length > MAX_UPLOAD_ROWS) {
    throw new Error(`Upload exceeds the ${MAX_UPLOAD_ROWS.toLocaleString()} row limit.`);
  }

  const headers = Object.keys(rawRows[0]);
  let colMap = detectColumnsHeuristically(headers);
  const warnings: string[] = [];

  const needsLlmMapping =
    !colMap.date || !colMap.merchant || (!colMap.amount && !colMap.debit && !colMap.credit);

  if (needsLlmMapping) {
    try {
      colMap = await detectColumnsWithLlm(headers, rawRows);
      if (!colMap.is_financial_spreadsheet) {
        throw new Error(NON_FINANCIAL_DOC_ERROR);
      }
      warnings.push('Used AI column mapper for non-standard headers.');
    } catch (err: any) {
      if (err?.message === NON_FINANCIAL_DOC_ERROR) {
        throw err;
      }
      warnings.push(`Heuristic column mapping used (AI mapper unavailable: ${err?.message || 'error'}).`);
    }
  }

  if (
    !colMap.is_financial_spreadsheet ||
    !colMap.date ||
    !colMap.merchant ||
    (!colMap.amount && !colMap.debit && !colMap.credit)
  ) {
    throw new Error(NON_FINANCIAL_DOC_ERROR);
  }

  const transactions: NormalizedTransaction[] = [];
  let skipped = 0;

  rawRows.forEach((row, idx) => {
    const date = colMap.date ? parseDateValue(row[colMap.date]) : null;
    const rawMerchant = colMap.merchant ? String(row[colMap.merchant] || '').trim() : '';

    let amount: number | null = null;
    if (colMap.amount && row[colMap.amount] !== '' && row[colMap.amount] !== undefined) {
      amount = parseAmountValue(row[colMap.amount]);
    } else {
      const debitVal = colMap.debit ? parseAmountValue(row[colMap.debit]) : null;
      const creditVal = colMap.credit ? parseAmountValue(row[colMap.credit]) : null;
      if (debitVal !== null && debitVal !== 0) {
        amount = Math.abs(debitVal);
      } else if (creditVal !== null && creditVal !== 0) {
        amount = -Math.abs(creditVal);
      }
    }

    if (!date || !rawMerchant || amount === null || amount === 0) {
      skipped++;
      return;
    }

    const memo = colMap.memo && row[colMap.memo] ? String(row[colMap.memo]).trim() : null;
    const rawCat = colMap.category ? String(row[colMap.category] || '').trim() : '';
    const currencyRaw = colMap.currency ? String(row[colMap.currency] || '').trim().toUpperCase() : 'INR';
    const currency = currencyRaw.slice(0, 3) || 'INR';

    transactions.push({
      id: `up_${idx + 1}_${cleanMerchant(rawMerchant).slice(0, 12)}`,
      date,
      merchant: rawMerchant,
      category: inferCategory(rawMerchant, memo, rawCat),
      amount: parseFloat(amount.toFixed(2)),
      currency,
      memo,
    });
  });

  if (transactions.length === 0) {
    throw new Error(NON_FINANCIAL_DOC_ERROR);
  }

  if (skipped > 0) {
    warnings.push(`Skipped ${skipped} blank or incomplete row(s).`);
  }

  const holdings = tryParseHoldingsSheet(workbook);

  return {
    source_name: sourceName,
    source_columns: headers,
    format: 'spreadsheet',
    transaction_count: transactions.length,
    holding_count: holdings.length,
    summary: buildSummary(transactions),
    preview_rows: transactions.slice(0, 20),
    transactions,
    holdings,
    warnings,
  };
}

export async function extractTextFromUnstructuredFile(
  buffer: Buffer,
  filename: string,
): Promise<string> {
  const ext = path.extname(filename).toLowerCase();
  if (ext === '.pdf') {
    const parser = new PDFParse({ data: buffer });
    try {
      const textResult = await parser.getText();
      return textResult.text || '';
    } finally {
      await parser.destroy();
    }
  }
  return buffer.toString('utf8');
}

export async function parseUnstructuredText(
  rawText: string,
  sourceName: string,
): Promise<ParsedUploadResult> {
  const trimmed = rawText.trim();
  if (!trimmed || !/\d/.test(trimmed)) {
    throw new Error(NON_FINANCIAL_DOC_ERROR);
  }

  const CHUNK_SIZE = 12_000;
  const MAX_CHUNKS = 3;
  const chunks: string[] = [];
  for (let i = 0; i < trimmed.length && chunks.length < MAX_CHUNKS; i += CHUNK_SIZE) {
    chunks.push(trimmed.slice(i, i + CHUNK_SIZE));
  }

  const warnings: string[] = [];
  if (trimmed.length > CHUNK_SIZE * MAX_CHUNKS) {
    warnings.push(
      `Document truncated to the first ${(CHUNK_SIZE * MAX_CHUNKS).toLocaleString()} characters for free-tier processing.`,
    );
  }

  const now = new Date();
  const todayIso = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
  const textHasExplicitDate =
    /\b(?:\d{4}[-/]\d{1,2}[-/]\d{1,2}|\d{1,2}[-/]\d{1,2}[-/]\d{2,4}|\d{1,2}(?:st|nd|rd|th)?\s+(?:jan|feb|mar|apr|may|jun|jul|aug|sep|sept|oct|nov|dec)[a-z]*|(?:jan|feb|mar|apr|may|jun|jul|aug|sep|sept|oct|nov|dec)[a-z]*\s+\d{1,2}(?:st|nd|rd|th)?(?:\s*,?\s*\d{2,4})?|\b(?:today|yesterday)\b)\b/i.test(
      trimmed,
    );
  const extracted: NormalizedTransaction[] = [];
  let sawFinancialContent = false;

  for (let cIdx = 0; cIdx < chunks.length; cIdx++) {
    const chunk = chunks[cIdx];
    const prompt = `First, determine if the raw text below is a financial document (bank statement, UPI/card alert log, receipt, invoice, or expense record).
If it is NOT a financial document (e.g., resume, essay, code, story, recipe, or random unrelated text), set is_financial_document=false and return transactions=[]. Do NOT invent or force-fit non-financial numbers into transactions.

If it IS a financial document, set is_financial_document=true and extract every financial transaction:
- Date: Extract YYYY-MM-DD ONLY if a date is explicitly stated in the text. If NO date is mentioned for a transaction, return null (or "${todayIso}"). NEVER invent or guess any past date.
- Strict Sign Convention:
  - Positive amounts (> 0) are ALWAYS money leaving the user (purchases, bills, deductions, investments, AND money sent/returned/paid back to someone else).
  - Negative amounts (< 0) are ONLY money received by the user (salary, transfers received from someone else, cashback, or merchant refunds received).
- Do NOT invent transactions not present in the text.

RAW TEXT:
${chunk}`;

    const chunkResult = await runWithModelFallback(async (model) => {
      const extractor = new Agent({
        id: 'statement-extractor',
        name: 'StatementExtractor',
        instructions: 'You classify whether text is a financial document and extract financial transactions accurately without hallucinating.',
        model,
      });
      const res = await extractor.generate(prompt, {
        structuredOutput: { schema: UnstructuredExtractionSchema },
      });
      return res.object;
    });

    if (!chunkResult?.is_financial_document) {
      continue;
    }
    sawFinancialContent = true;

    type RawExtractedTx = z.infer<typeof UnstructuredExtractionSchema>['transactions'][number];
    const txList = (chunkResult?.transactions || []) as RawExtractedTx[];
    txList.forEach((tx, idx) => {
      const date = textHasExplicitDate ? parseDateValue(tx.date) || todayIso : todayIso;
      if (!tx.merchant?.trim() || !Number.isFinite(tx.amount) || tx.amount === 0) {
        return;
      }
      const merchant = tx.merchant.trim();
      const memo = tx.memo ? tx.memo.trim() : null;
      extracted.push({
        id: `txt_${cIdx + 1}_${idx + 1}_${cleanMerchant(merchant).slice(0, 12)}`,
        date,
        merchant,
        category: inferCategory(merchant, memo, tx.category),
        amount: parseFloat(tx.amount.toFixed(2)),
        currency: (tx.currency || 'INR').trim().toUpperCase().slice(0, 3) || 'INR',
        memo,
      });
    });
  }

  if (!sawFinancialContent || extracted.length === 0) {
    throw new Error(NON_FINANCIAL_DOC_ERROR);
  }

  return {
    source_name: sourceName,
    format: 'unstructured',
    transaction_count: extracted.length,
    holding_count: 0,
    summary: buildSummary(extracted),
    preview_rows: extracted.slice(0, 20),
    transactions: extracted,
    holdings: [],
    warnings,
  };
}
