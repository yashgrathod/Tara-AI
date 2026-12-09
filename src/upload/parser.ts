import path from 'path';
import * as XLSX from 'xlsx';
import { PDFParse } from 'pdf-parse';
import { Agent } from '@mastra/core/agent';
import { z } from 'zod';
import { cleanMerchant } from '../db/schema.js';
import { getFallbackModel, getPrimaryModel } from '../mastra/model.js';

export const MAX_UPLOAD_ROWS = 10_000;
export const MAX_UPLOAD_FILES = 2;
export const NON_FINANCIAL_DOC_ERROR = 'Please attach a financial document';

export const NormalizedTransactionSchema = z.object({
  id: z.string().min(1),
  date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  merchant: z.string().min(1),
  category: z.string().min(1),
  amount: z.number().finite(),
  currency: z.string().min(1).max(8),
  memo: z.string().nullable(),
  source_file: z.string().optional(),
});

export type NormalizedTransaction = z.infer<typeof NormalizedTransactionSchema>;

export const NormalizedHoldingSchema = z.object({
  fund_id: z.string().min(1),
  units: z.number().positive(),
  purchase_date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  purchase_nav: z.number().positive(),
});

export type NormalizedHolding = z.infer<typeof NormalizedHoldingSchema>;

export interface ParsedSummary {
  total_spend: number;
  net_spend: number;
  date_range: { min: string | null; max: string | null };
  categories: Record<string, number>;
}

export interface ParsedFileOverview {
  name: string;
  format: 'spreadsheet' | 'unstructured';
  transaction_count: number;
  holding_count: number;
  summary: ParsedSummary;
}

export interface ParsedUploadResult {
  source_name: string;
  source_columns?: string[];
  format: 'spreadsheet' | 'unstructured' | 'mixed';
  transaction_count: number;
  holding_count: number;
  summary: ParsedSummary;
  files?: ParsedFileOverview[];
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
    .describe('True if the text contains financial transactions, expenses, purchases, transfers, salary, receipts, or terse Merchant Amount pairs (e.g. "Zomato 800, Uber 300"). False ONLY for non-financial prose like recipes, essays, resumes, or code.'),
  transactions: z.array(
    z.object({
      date: z
        .string()
        .nullable()
        .describe('ISO date YYYY-MM-DD ONLY if a date is explicitly written in the text; otherwise null. Never guess or invent a date.'),
      merchant: z.string().describe('Merchant or payee name'),
      category: z
        .string()
        .describe('Lowercase category: food, transport, subscription, rent, utilities, shopping, health, entertainment, travel, transfer, investment, or uncategorized'),
      amount: z
        .number()
        .describe('Strict sign convention: POSITIVE (> 0) for money leaving the user (purchases, deductions, investments, or money sent/returned/paid back to someone else); NEGATIVE (< 0) ONLY for money received by the user (salary, incoming transfers, or merchant refunds received)'),
      currency: z
        .string()
        .default('INR')
        .describe('3-letter currency code: INR by default (for rs, Rs, rupees, ₹, or unspecified), USD/EUR/GBP only if explicitly stated'),
      memo: z.string().nullable().default(null).describe('Short description or reference'),
    }),
  ),
});

const CATEGORY_RULES: [RegExp, string][] = [
  [/\b(netflix|spotify|prime\s*video|hotstar|youtube|apple\.com\/bill|icloud|chatgpt|openai)\b/i, 'subscription'],
  [/\b(swiggy|zomato|blinkit|zepto|bigbasket|instamart|starbucks|cafe|coffee|restaurant|dining|bakery|pizza|burger|kfc|mcdonald|mezcalita|social)\b/i, 'food'],
  [/\b(uber|ola|rapido|irctc|metro|rail|petrol|diesel|fuel|shell|hpcl|bpcl|fastag|indigo|air\s*india|vistara|flight)\b/i, 'transport'],
  [/\b(rent|landlord|lease|nobroker|housing|maintenance)\b/i, 'rent'],
  [/\b(electricity|bescom|msedcl|water\s*bill|gas\s*bill|airtel|jio|vi\b|broadband|fiber|recharge)\b/i, 'utilities'],
  [/\b(apollo|pharmeasy|1mg|medplus|pharmacy|hospital|clinic|dental|doctor|diagnostic)\b/i, 'health'],
  [/\b(amazon|flipkart|myntra|ajio|nykaa|ikea|decathlon|croma|reliance\s*digital|lifestyle)\b/i, 'shopping'],
  [/\b(bookmyshow|pvr|inox|cinema|movie|steam|playstation|xbox|gaming)\b/i, 'entertainment'],
  [/\b(ipo|mutual\s*fund|sip|zerodha|groww|upstox|stock|equity)\b/i, 'investment'],
  [/\b(self\s*transfer|own\s*account|internal\s*transfer|neft.*self|imps.*self)\b/i, 'transfer'],
];

export function normalizeCurrency(raw?: string | null): string {
  const c = (raw || '').trim().toLowerCase();
  if (!c || /^(rs\.?|rupees?|inr|₹)$/.test(c)) return 'INR';
  if (/^(usd|\$|dollars?)$/.test(c)) return 'USD';
  if (/^(eur|€|euros?)$/.test(c)) return 'EUR';
  if (/^(gbp|£|pounds?)$/.test(c)) return 'GBP';
  return c.toUpperCase().slice(0, 3) || 'INR';
}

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

function getLocalTodayIso(): string {
  const now = new Date();
  return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
}

function parseDateValue(val: unknown): string | null {
  if (val === null || val === undefined || val === '') return null;

  if (val instanceof Date && !isNaN(val.getTime())) {
    return val.toISOString().split('T')[0];
  }

  if (typeof val === 'number' && val > 20000 && val < 80000) {
    const parsed = XLSX.SSF.parse_date_code(val);
    if (parsed && parsed.y && parsed.m && parsed.d) {
      const mm = String(parsed.m).padStart(2, '0');
      const dd = String(parsed.d).padStart(2, '0');
      return `${parsed.y}-${mm}-${dd}`;
    }
  }

  const str = String(val).trim();
  if (!str) return null;

  const isoMatch = str.match(/^(\d{4})[-/](\d{1,2})[-/](\d{1,2})/);
  if (isoMatch) {
    return `${isoMatch[1]}-${isoMatch[2].padStart(2, '0')}-${isoMatch[3].padStart(2, '0')}`;
  }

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
    if (numDay >= 1 && numDay <= 12 && numMonth >= 1 && numMonth <= 31) {
      return `${year}-${day}-${month}`;
    }
  }

  const hasExplicitYear = /\b\d{4}\b/.test(str);
  const candidate = hasExplicitYear ? str : `${str} ${new Date().getFullYear()}`;
  const dt = new Date(candidate);
  if (!isNaN(dt.getTime())) {
    return `${dt.getFullYear()}-${String(dt.getMonth() + 1).padStart(2, '0')}-${String(dt.getDate()).padStart(2, '0')}`;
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
  str = str.replace(/[₹$€£,\s()]/g, '').replace(/\b(cr|dr|inr|usd|rs\.?)\b/gi, '');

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
  runner: (model: any, signal?: AbortSignal) => Promise<T>,
): Promise<T> {
  const primary = getPrimaryModel();
  try {
    return await runner(primary.model, AbortSignal.timeout(15_000));
  } catch (err) {
    const fallback = getFallbackModel(primary.provider);
    if (!fallback) throw err;
    return await runner(fallback.model, AbortSignal.timeout(20_000));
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

  return runWithModelFallback(async (model, abortSignal) => {
    const mapper = new Agent({
      id: 'schema-mapper',
      name: 'SchemaMapper',
      instructions: 'You map spreadsheet headers accurately to transaction schema keys.',
      model,
    });
    const result = await mapper.generate(prompt, {
      structuredOutput: { schema: ColumnMapSchema },
      abortSignal,
    });
    return result.object;
  });
}

export function buildSummary(transactions: NormalizedTransaction[]): ParsedSummary {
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
    const currency = normalizeCurrency(colMap.currency ? String(row[colMap.currency] || '') : null);

    transactions.push({
      id: `up_${idx + 1}_${cleanMerchant(rawMerchant).slice(0, 12)}`,
      date,
      merchant: rawMerchant,
      category: inferCategory(rawMerchant, memo, rawCat),
      amount: parseFloat(amount.toFixed(2)),
      currency,
      memo,
      source_file: sourceName,
    });
  });

  if (transactions.length === 0) {
    throw new Error(NON_FINANCIAL_DOC_ERROR);
  }

  if (skipped > 0) {
    warnings.push(`Skipped ${skipped} blank or incomplete row(s).`);
  }

  const holdings = tryParseHoldingsSheet(workbook);
  const summary = buildSummary(transactions);

  return {
    source_name: sourceName,
    source_columns: headers,
    format: 'spreadsheet',
    transaction_count: transactions.length,
    holding_count: holdings.length,
    summary,
    files: [
      {
        name: sourceName,
        format: 'spreadsheet',
        transaction_count: transactions.length,
        holding_count: holdings.length,
        summary,
      },
    ],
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

function hasStrongFinancialSignals(text: string): boolean {
  return /\b(rs\.?|rupees?|inr|₹|usd|\$|paid|spent|debited|credited|received|salary|refund|cashback|upi|neft|imps|rent|emi|bill|invoice|receipt|bought|ordered|transfer)\b/i.test(
    text,
  );
}

function tryDeterministicExpenseLines(
  text: string,
  sourceName: string,
  todayIso: string,
): NormalizedTransaction[] {
  const segments = text
    .split(/[\n,;]+/)
    .map((s) => s.trim())
    .filter(Boolean);

  const out: NormalizedTransaction[] = [];
  const inflowHint = /\b(received|salary|refund|cashback|credited|got\s+back)\b/i;

  for (let i = 0; i < segments.length; i++) {
    const seg = segments[i];
    // Match terse patterns like "Mezcalita 2700", "Paid Rahul Rs 1500", "Swiggy - 450.50"
    const m = seg.match(
      /^(?:paid\s+back\s+|paid\s+|spent\s+|bought\s+|received\s+|applied\s+for\s+)?([A-Za-z][A-Za-z0-9\s.&'-]{1,35}?)\s*[-:]?\s*(?:rs\.?|rupees?|inr|₹|\$)?\s*([\d,]+(?:\.\d{1,2})?)\s*(?:rs\.?|rupees?|inr)?$/i,
    );
    if (!m) continue;

    const merchant = m[1].trim();
    const val = parseFloat(m[2].replace(/,/g, ''));
    if (!merchant || !Number.isFinite(val) || val <= 0) continue;

    const signedAmount = inflowHint.test(seg) ? -val : val;
    out.push({
      id: `det_${i + 1}_${cleanMerchant(merchant).slice(0, 12)}`,
      date: todayIso,
      merchant,
      category: inferCategory(merchant, seg),
      amount: parseFloat(signedAmount.toFixed(2)),
      currency: /\$/i.test(seg) ? 'USD' : 'INR',
      memo: seg,
      source_file: sourceName,
    });
  }
  return out;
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

  const todayIso = getLocalTodayIso();
  const currentYearNum = parseInt(todayIso.slice(0, 4), 10);
  const textHasExplicitDate =
    /\b(?:\d{4}[-/]\d{1,2}[-/]\d{1,2}|\d{1,2}[-/]\d{1,2}[-/]\d{2,4}|\d{1,2}(?:st|nd|rd|th)?\s+(?:jan|feb|mar|apr|may|jun|jul|aug|sep|sept|oct|nov|dec)[a-z]*|(?:jan|feb|mar|apr|may|jun|jul|aug|sep|sept|oct|nov|dec)[a-z]*\s+\d{1,2}(?:st|nd|rd|th)?(?:\s*,?\s*\d{2,4})?|(?:today|yesterday))\b/i.test(
      trimmed,
    );

  const extracted: NormalizedTransaction[] = [];
  let sawFinancialContent = false;
  let lastLlmError: any = null;

  for (let cIdx = 0; cIdx < chunks.length; cIdx++) {
    const chunk = chunks[cIdx];
    const prompt = `First, determine if the raw text below is a financial document or expense log.
NOTE: Short or informal expense notes (e.g. "Mezcalita 2700, Social 1500, Zomato 800", "Brother sent 30000", "IPO 15000", "paid rent 25000") ARE financial documents — set is_financial_document=true!
ONLY set is_financial_document=false if the text is clearly non-financial (e.g. recipe, resume, essay, story, code, or general prose without purchases/transfers/income).

If it IS a financial document, set is_financial_document=true and extract every financial transaction:
- Date: Extract YYYY-MM-DD ONLY if a date is explicitly stated in the text (current year is ${currentYearNum}). If NO date is mentioned for a transaction, return null. NEVER invent or guess any past date.
- Currency: Default to "INR" (treat "rs", "Rs", "rupees", "INR", "₹", or unspecified currency as "INR"). Only use "USD" if dollars/$ are explicitly stated.
- Strict Sign Convention:
  - Positive amounts (> 0) are ALWAYS money leaving the user (purchases, bills, deductions, investments, AND money sent/returned/paid back to someone else).
  - Negative amounts (< 0) are ONLY money received by the user (salary, transfers received from someone else, cashback, or merchant refunds received).
- Do NOT invent transactions not present in the text.

RAW TEXT:
${chunk}`;

    let chunkResult: z.infer<typeof UnstructuredExtractionSchema> | null = null;
    try {
      chunkResult = await runWithModelFallback(async (model, abortSignal) => {
        const extractor = new Agent({
          id: 'statement-extractor',
          name: 'StatementExtractor',
          instructions: 'You classify whether text is a financial document and extract financial transactions accurately without hallucinating.',
          model,
        });
        const res = await extractor.generate(prompt, {
          structuredOutput: { schema: UnstructuredExtractionSchema },
          abortSignal,
        });
        return res.object;
      });
    } catch (err: any) {
      lastLlmError = err;
      continue;
    }

    if (!chunkResult?.is_financial_document) {
      continue;
    }
    sawFinancialContent = true;

    type RawExtractedTx = z.infer<typeof UnstructuredExtractionSchema>['transactions'][number];
    const txList = (chunkResult?.transactions || []) as RawExtractedTx[];
    txList.forEach((tx, idx) => {
      const parsed = textHasExplicitDate ? parseDateValue(tx.date) : null;
      const parsedYear = parsed?.slice(0, 4);
      const currentYear = String(currentYearNum);
      const yearAppearsInText =
        parsedYear === currentYear ||
        (parsedYear ? trimmed.includes(parsedYear) || trimmed.includes(parsedYear.slice(2)) : false);
      const date = parsed && yearAppearsInText ? parsed : todayIso;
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
        currency: normalizeCurrency(tx.currency),
        memo,
        source_file: sourceName,
      });
    });
  }

  // Deterministic rescue if LLM missed terse "Merchant Amount" lines or had a transient outage
  if (extracted.length === 0) {
    const deterministic = tryDeterministicExpenseLines(trimmed, sourceName, todayIso);
    if (deterministic.length > 0 && (hasStrongFinancialSignals(trimmed) || deterministic.length >= 2)) {
      warnings.push('Parsed using fast deterministic expense-line extractor.');
      const summary = buildSummary(deterministic);
      return {
        source_name: sourceName,
        format: 'unstructured',
        transaction_count: deterministic.length,
        holding_count: 0,
        summary,
        files: [
          {
            name: sourceName,
            format: 'unstructured',
            transaction_count: deterministic.length,
            holding_count: 0,
            summary,
          },
        ],
        preview_rows: deterministic.slice(0, 20),
        transactions: deterministic,
        holdings: [],
        warnings,
      };
    }

    if (lastLlmError && !sawFinancialContent) {
      const err: any = new Error('AI extractor temporarily busy — please retry in a moment.');
      err.statusCode = 503;
      throw err;
    }

    throw new Error(NON_FINANCIAL_DOC_ERROR);
  }

  const summary = buildSummary(extracted);
  return {
    source_name: sourceName,
    format: 'unstructured',
    transaction_count: extracted.length,
    holding_count: 0,
    summary,
    files: [
      {
        name: sourceName,
        format: 'unstructured',
        transaction_count: extracted.length,
        holding_count: 0,
        summary,
      },
    ],
    preview_rows: extracted.slice(0, 20),
    transactions: extracted,
    holdings: [],
    warnings,
  };
}

export function mergeParsedUploads(results: ParsedUploadResult[]): ParsedUploadResult {
  if (results.length === 1) return results[0];

  const allTransactions: NormalizedTransaction[] = [];
  const allHoldings: NormalizedHolding[] = [];
  const allColumns = new Set<string>();
  const allWarnings: string[] = [];
  const files: ParsedFileOverview[] = [];

  results.forEach((res, fileIdx) => {
    const prefix = `f${fileIdx + 1}_`;
    for (const tx of res.transactions) {
      allTransactions.push({
        ...tx,
        id: `${prefix}${tx.id}`,
        source_file: tx.source_file || res.source_name,
      });
    }
    for (const h of res.holdings) {
      if (!allHoldings.some((existing) => existing.fund_id === h.fund_id)) {
        allHoldings.push(h);
      }
    }
    for (const col of res.source_columns || []) {
      allColumns.add(`${res.source_name}: ${col}`);
    }
    for (const w of res.warnings) {
      allWarnings.push(`[${res.source_name}] ${w}`);
    }
    if (res.files && res.files.length > 0) {
      files.push(...res.files);
    } else {
      files.push({
        name: res.source_name,
        format: res.format === 'mixed' ? 'unstructured' : res.format,
        transaction_count: res.transaction_count,
        holding_count: res.holding_count,
        summary: res.summary,
      });
    }
  });

  if (allTransactions.length > MAX_UPLOAD_ROWS) {
    throw new Error(`Combined upload exceeds the ${MAX_UPLOAD_ROWS.toLocaleString()} row limit.`);
  }

  const formats = new Set(results.map((r) => r.format));
  const combinedFormat: ParsedUploadResult['format'] =
    formats.size === 1 ? (results[0].format as ParsedUploadResult['format']) : 'mixed';

  // Interleave preview rows from each file so the user sees samples from both files
  const preview_rows: NormalizedTransaction[] = [];
  const perFileCap = Math.max(5, Math.floor(20 / results.length));
  for (const res of results) {
    const fileRows = allTransactions
      .filter((t) => t.source_file === res.source_name)
      .slice(0, perFileCap);
    preview_rows.push(...fileRows);
  }

  return {
    source_name: results.map((r) => r.source_name).join(' vs '),
    source_columns: allColumns.size > 0 ? Array.from(allColumns) : undefined,
    format: combinedFormat,
    transaction_count: allTransactions.length,
    holding_count: allHoldings.length,
    summary: buildSummary(allTransactions),
    files,
    preview_rows,
    transactions: allTransactions,
    holdings: allHoldings,
    warnings: allWarnings,
  };
}
