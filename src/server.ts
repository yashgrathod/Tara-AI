import 'dotenv/config';
import express, { type Request, type Response } from 'express';
import cors from 'cors';
import crypto from 'crypto';
import path from 'path';
import multer from 'multer';
import { z } from 'zod';
import { pool } from './db/index.js';
import {
  cleanMerchant,
  cleanupExpiredDatasets,
  DEMO_DATASET_ID,
  ensureSchema,
  normalizeDatasetId,
} from './db/schema.js';
import { createTaraAgent } from './mastra/agents/tara.js';
import { getFallbackModel, getPrimaryModel } from './mastra/model.js';
import { logRequest, type RequestLog } from './logger.js';
import {
  extractTextFromUnstructuredFile,
  MAX_UPLOAD_FILES,
  MAX_UPLOAD_ROWS,
  mergeParsedUploads,
  NormalizedHoldingSchema,
  NormalizedTransactionSchema,
  parseSpreadsheetBuffer,
  parseUnstructuredText,
  type ParsedUploadResult,
} from './upload/parser.js';

const app = express();
const PORT = parseInt(process.env.PORT || '3000', 10);

const defaultAllowedOrigins = [
  'https://tara-ai-weld.vercel.app',
  'http://localhost:5173',
  'http://127.0.0.1:5173',
];
const envOrigins = (process.env.CORS_ORIGINS || '')
  .split(',')
  .map((o) => o.trim())
  .filter(Boolean);
const allowedOrigins = new Set([...defaultAllowedOrigins, ...envOrigins]);

app.use(
  cors({
    origin: (origin, callback) => {
      if (!origin || allowedOrigins.has(origin) || origin.endsWith('.vercel.app')) {
        callback(null, true);
        return;
      }
      callback(new Error(`Origin ${origin} not allowed by CORS`));
    },
    allowedHeaders: ['Content-Type', 'X-Session-Id'],
  }),
);
app.use(express.json({ limit: '5mb' }));

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 10 * 1024 * 1024 },
});

let schemaReadyPromise: Promise<void> | null = null;
function initSchemaOnce(): Promise<void> {
  if (!schemaReadyPromise) {
    schemaReadyPromise = ensureSchema().catch((err) => {
      schemaReadyPromise = null;
      throw err;
    });
  }
  return schemaReadyPromise;
}

function resolveSessionDatasetId(req: Request): string {
  const headerVal = req.header('x-session-id') || (req.query.dataset_id as string | undefined);
  return normalizeDatasetId(headerVal);
}

function isRateLimitError(err: any): boolean {
  const msg = String(err?.message || '');
  const nestedMsg = String(err?.lastError?.message || err?.cause?.message || '');
  const combined = `${msg} ${nestedMsg}`;
  const statusCode =
    err?.statusCode || err?.status || err?.lastError?.statusCode || err?.cause?.statusCode;

  return (
    statusCode === 429 ||
    statusCode === 413 ||
    /rate.?limit|quota|resource_exhausted|too many requests|429/i.test(combined)
  );
}

function classifyLlmError(err: any): { status: number; message: string } {
  const msg = String(err?.message || '');
  const statusCode =
    err?.statusCode || err?.status || err?.lastError?.statusCode || err?.cause?.statusCode;

  if (isRateLimitError(err)) {
    return {
      status: 429,
      message: 'AI provider rate limit reached. Please retry in a few seconds.',
    };
  }
  if (/api key|unauthorized|invalid.*key|not configured/i.test(msg) || statusCode === 401 || statusCode === 403) {
    return {
      status: 503,
      message: 'LLM provider credentials are missing or invalid on the server.',
    };
  }
  if (/decommissioned|deprecated|not found|does not exist/i.test(msg) || statusCode === 404) {
    return {
      status: 503,
      message: 'Configured LLM model is unavailable. Check LLM_PROVIDER and LLM_MODEL.',
    };
  }
  return {
    status: 500,
    message: 'An internal error occurred while processing your question.',
  };
}

const ConfirmUploadBodySchema = z.object({
  source_name: z.string().min(1).max(200),
  source_files: z.array(z.string()).max(10).optional().default([]),
  source_columns: z.array(z.string()).max(200).optional().default([]),
  transactions: z.array(NormalizedTransactionSchema).min(1).max(MAX_UPLOAD_ROWS),
  holdings: z.array(NormalizedHoldingSchema).max(500).optional().default([]),
  mode: z.enum(['replace', 'append']).optional().default('replace'),
});

const AskHistoryMessageSchema = z.object({
  role: z.enum(['user', 'assistant']),
  content: z.string().min(1).max(8000),
});

app.get('/test', (_req, res) => {
  res.send('OK');
});

app.post('/ask', async (req: Request, res: Response) => {
  const startTime = Date.now();
  const requestId = crypto.randomUUID();
  const datasetId = resolveSessionDatasetId(req);

  const logEntry: RequestLog = {
    request_id: requestId,
    question: '',
    tools_called: [],
    tool_inputs: [],
    db_tables_read: [],
    latency_ms: 0,
    status: 'success',
  };

  try {
    await initSchemaOnce();

    const { question, history } = req.body;
    if (!question || typeof question !== 'string' || question.trim().length === 0) {
      logEntry.status = 'failure';
      logEntry.error = 'Missing or empty "question" field in request body.';
      logEntry.latency_ms = Date.now() - startTime;
      logRequest(logEntry);
      res.status(400).json({ error: 'Request body must include a non-empty "question" string.' });
      return;
    }

    const parsedHistory = z.array(AskHistoryMessageSchema).max(10).safeParse(history);
    const messagePayload =
      parsedHistory.success && parsedHistory.data.length > 0
        ? [
            ...parsedHistory.data.map((m) =>
              m.role === 'user'
                ? { role: 'user' as const, content: m.content }
                : { role: 'assistant' as const, content: m.content },
            ),
            { role: 'user' as const, content: question },
          ]
        : question;

    logEntry.question = question;

    // Refresh TTL if querying an uploaded session dataset
    if (datasetId !== DEMO_DATASET_ID) {
      await pool.query(
        `UPDATE datasets
         SET last_accessed_at = NOW(), expires_at = NOW() + INTERVAL '24 hours'
         WHERE id = $1`,
        [datasetId],
      );
    }

    const primary = getPrimaryModel();
    const fallback = getFallbackModel(primary.provider);
    const modelsToTry = fallback ? [primary, fallback] : [primary];
    const sessionCtx = { datasetId, mutated: false };

    let result: any;
    let lastError: any;

    for (const candidate of modelsToTry) {
      const agent = createTaraAgent(sessionCtx, candidate.model);
      const MAX_RETRIES = 2;

      for (let attempt = 1; attempt <= MAX_RETRIES; attempt++) {
        try {
          result = await agent.generate(messagePayload, { maxSteps: 5 });
          break;
        } catch (retryErr: any) {
          lastError = retryErr;
          const msg = String(retryErr?.message || '');
          const isToolUseFailed =
            msg.includes('tool_use_failed') ||
            msg.includes('tool call validation failed') ||
            msg.includes('Failed to call a function');
          const isRateLimit = isRateLimitError(retryErr);

          const isPayloadTooLarge =
            retryErr?.statusCode === 413 || retryErr?.lastError?.statusCode === 413;

          if (isRateLimit && fallback && candidate.provider === primary.provider) {
            console.warn(`[Fallback] Rate limit hit on ${candidate.provider}; switching to ${fallback.provider}...`);
            break;
          }
          if (isPayloadTooLarge) {
            break;
          }
          if (isToolUseFailed && attempt < MAX_RETRIES) {
            console.log(`[Retry ${attempt}/${MAX_RETRIES}] Tool call failed on ${candidate.provider}, retrying...`);
            continue;
          }
          if (isRateLimit && attempt < MAX_RETRIES) {
            console.log(`[Retry ${attempt}/${MAX_RETRIES}] Rate limited on ${candidate.provider}, waiting 3s...`);
            await new Promise((r) => setTimeout(r, 3000));
            continue;
          }
          break;
        }
      }

      if (result) break;
      if (fallback && candidate.provider === primary.provider) {
        console.warn(`[Fallback] Primary ${primary.provider} (${primary.modelId}) failed, trying ${fallback.provider} (${fallback.modelId})...`);
      }
    }

    if (!result) {
      throw lastError || new Error('Agent failed after retries');
    }

    if (result.steps && Array.isArray(result.steps)) {
      for (const step of result.steps) {
        if (step.toolCalls && Array.isArray(step.toolCalls)) {
          for (const toolCall of step.toolCalls) {
            const tc = toolCall as any;
            const payload = tc.payload || tc;
            const name = payload.toolName || payload.name;
            const args = payload.args || payload.arguments || {};
            if (!name) continue;

            logEntry.tools_called.push(name);
            logEntry.tool_inputs.push({ tool: name, args });

            if (
              name === 'queryTransactions' ||
              name === 'addTransactions' ||
              name === 'forecastSpending'
            ) {
              logEntry.db_tables_read.push('transactions');
            } else if (name === 'analyzeInvestments') {
              if (String(args?.analyze_portfolio).toLowerCase() === 'true') {
                logEntry.db_tables_read.push('holdings', 'funds', 'fund_nav_history');
              } else {
                logEntry.db_tables_read.push('funds', 'fund_nav_history');
              }
            }
          }
        }
      }
    }

    logEntry.db_tables_read = [...new Set(logEntry.db_tables_read)];
    logEntry.latency_ms = Date.now() - startTime;
    logRequest(logEntry);

    res.json({
      answer: result.text,
      dataset_id: sessionCtx.datasetId,
      dataset_updated: sessionCtx.mutated,
    });
  } catch (error: any) {
    logEntry.status = 'failure';
    logEntry.error = error?.message || 'Unknown error during agent execution.';
    logEntry.latency_ms = Date.now() - startTime;
    logRequest(logEntry);

    console.error('SERVER CAUGHT ERROR:', error);
    const { status, message } = classifyLlmError(error);
    res.status(status).json({ error: message });
  }
});

const uploadPreviewFields = upload.fields([
  { name: 'file', maxCount: MAX_UPLOAD_FILES },
  { name: 'files', maxCount: MAX_UPLOAD_FILES },
]);

async function parseSingleUploadedFile(file: Express.Multer.File): Promise<ParsedUploadResult> {
  const filename = file.originalname || 'uploaded_file';
  const ext = path.extname(filename).toLowerCase();

  if (ext === '.xlsx' || ext === '.xls' || ext === '.csv') {
    return parseSpreadsheetBuffer(file.buffer, filename);
  }
  if (ext === '.pdf' || ext === '.txt' || ext === '.md' || ext === '.log') {
    const text = await extractTextFromUnstructuredFile(file.buffer, filename);
    return parseUnstructuredText(text, filename);
  }
  throw new Error(
    `Unsupported file type "${ext || 'unknown'}" for ${filename}. Upload .xlsx, .xls, .csv, .pdf, or .txt.`,
  );
}

app.post('/upload/preview', uploadPreviewFields, async (req: Request, res: Response) => {
  try {
    await initSchemaOnce();

    const filesMap = (req.files || {}) as Record<string, Express.Multer.File[]>;
    const uploadedFiles = [...(filesMap.files || []), ...(filesMap.file || [])];

    if (uploadedFiles.length > MAX_UPLOAD_FILES) {
      res.status(400).json({ error: `You can upload at most ${MAX_UPLOAD_FILES} files at once.` });
      return;
    }

    if (uploadedFiles.length > 0) {
      const parsedList: ParsedUploadResult[] = [];
      for (const file of uploadedFiles) {
        try {
          parsedList.push(await parseSingleUploadedFile(file));
        } catch (fileErr: any) {
          const prefix = uploadedFiles.length > 1 ? `${file.originalname}: ` : '';
          const wrapped: any = new Error(`${prefix}${fileErr?.message || 'Failed to parse file.'}`);
          if (fileErr?.statusCode) wrapped.statusCode = fileErr.statusCode;
          throw wrapped;
        }
      }
      res.json(mergeParsedUploads(parsedList));
      return;
    }

    const rawText = typeof req.body?.text === 'string' ? req.body.text : '';
    const sourceName =
      typeof req.body?.sourceName === 'string' && req.body.sourceName.trim()
        ? req.body.sourceName.trim()
        : 'pasted_notes.txt';

    if (!rawText.trim()) {
      res.status(400).json({ error: 'Provide up to 2 files or a non-empty "text" field to parse.' });
      return;
    }

    const parsed = await parseUnstructuredText(rawText, sourceName);
    res.json(parsed);
  } catch (error: any) {
    console.error('UPLOAD PREVIEW ERROR:', error);
    const status = error?.statusCode === 503 ? 503 : 400;
    res.status(status).json({
      error: error?.message || 'Failed to parse uploaded file.',
    });
  }
});

app.post('/upload/confirm', async (req: Request, res: Response) => {
  const client = await pool.connect();
  try {
    await initSchemaOnce();
    await cleanupExpiredDatasets();

    const parsedBody = ConfirmUploadBodySchema.safeParse(req.body);
    if (!parsedBody.success) {
      res.status(400).json({
        error: 'Invalid upload payload.',
        details: parsedBody.error.issues.slice(0, 5),
      });
      return;
    }

    const requestedSession = resolveSessionDatasetId(req);
    const datasetId =
      requestedSession === DEMO_DATASET_ID
        ? `sess_${crypto.randomUUID().replace(/-/g, '').slice(0, 16)}`
        : requestedSession;

    const { source_name, source_files, source_columns, transactions, holdings, mode } =
      parsedBody.data;
    const isAppend = mode === 'append' && requestedSession !== DEMO_DATASET_ID;
    const normalizedSourceFiles =
      source_files.length > 0
        ? source_files
        : Array.from(
          new Set(transactions.map((t) => t.source_file || source_name).filter(Boolean)),
        );
    const appendPrefix = isAppend ? `app_${Date.now().toString(36)}_` : '';

    await client.query('BEGIN');

    if (!isAppend) {
      await client.query(`DELETE FROM transactions WHERE dataset_id = $1`, [datasetId]);
      await client.query(`DELETE FROM holdings WHERE dataset_id = $1`, [datasetId]);
    }

    const CHUNK_SIZE = 500;
    for (let i = 0; i < transactions.length; i += CHUNK_SIZE) {
      const chunk = transactions.slice(i, i + CHUNK_SIZE);
      await client.query(
        `INSERT INTO transactions (dataset_id, id, date, merchant, clean_merchant, category, amount, currency, memo, source_file)
         SELECT * FROM UNNEST(
           $1::varchar[], $2::varchar[], $3::date[], $4::varchar[],
           $5::varchar[], $6::varchar[], $7::numeric[], $8::varchar[], $9::text[], $10::varchar[]
         )
         ON CONFLICT (dataset_id, id) DO UPDATE SET
           date = EXCLUDED.date,
           merchant = EXCLUDED.merchant,
           clean_merchant = EXCLUDED.clean_merchant,
           category = EXCLUDED.category,
           amount = EXCLUDED.amount,
           currency = EXCLUDED.currency,
           memo = EXCLUDED.memo,
           source_file = EXCLUDED.source_file`,
        [
          chunk.map(() => datasetId),
          chunk.map((t) => `${appendPrefix}${t.id}`),
          chunk.map((t) => t.date),
          chunk.map((t) => t.merchant),
          chunk.map((t) => cleanMerchant(t.merchant)),
          chunk.map((t) => t.category.toLowerCase()),
          chunk.map((t) => t.amount),
          chunk.map((t) => t.currency.toUpperCase().slice(0, 3)),
          chunk.map((t) => t.memo ?? null),
          chunk.map((t) => t.source_file || source_name),
        ],
      );
    }

    if (holdings.length > 0) {
      await client.query(
        `INSERT INTO holdings (dataset_id, fund_id, units, purchase_date, purchase_nav)
         SELECT * FROM UNNEST($1::varchar[], $2::varchar[], $3::numeric[], $4::date[], $5::numeric[])
         ON CONFLICT (dataset_id, fund_id) DO UPDATE SET
           units = EXCLUDED.units,
           purchase_date = EXCLUDED.purchase_date,
           purchase_nav = EXCLUDED.purchase_nav`,
        [
          holdings.map(() => datasetId),
          holdings.map((h) => h.fund_id),
          holdings.map((h) => h.units),
          holdings.map((h) => h.purchase_date),
          holdings.map((h) => h.purchase_nav),
        ],
      );
    }

    const countsRes = await client.query(
      `SELECT
        (SELECT COUNT(*) FROM transactions WHERE dataset_id = $1) AS tx_cnt,
        (SELECT COUNT(*) FROM holdings WHERE dataset_id = $1) AS hold_cnt`,
      [datasetId],
    );
    const totalTxCount = parseInt(countsRes.rows[0].tx_cnt, 10);
    const totalHoldCount = parseInt(countsRes.rows[0].hold_cnt, 10);

    let finalSourceName = source_name;
    let finalSourceFiles = normalizedSourceFiles;
    if (isAppend) {
      const existingDs = await client.query(
        `SELECT source_name, source_files FROM datasets WHERE id = $1`,
        [datasetId],
      );
      const prevFiles: string[] = Array.isArray(existingDs.rows[0]?.source_files)
        ? existingDs.rows[0].source_files
        : existingDs.rows[0]?.source_name
          ? [existingDs.rows[0].source_name]
          : [];
      finalSourceFiles = Array.from(new Set([...prevFiles, ...normalizedSourceFiles]));
      finalSourceName = finalSourceFiles.join(' + ');
    }

    const dsRes = await client.query(
      `INSERT INTO datasets (id, source_name, source_files, source_columns, transaction_count, holding_count, created_at, last_accessed_at, expires_at)
       VALUES ($1, $2, $3, $4, $5, $6, NOW(), NOW(), NOW() + INTERVAL '24 hours')
       ON CONFLICT (id) DO UPDATE SET
         source_name = EXCLUDED.source_name,
         source_files = EXCLUDED.source_files,
         source_columns = COALESCE(EXCLUDED.source_columns, datasets.source_columns),
         transaction_count = EXCLUDED.transaction_count,
         holding_count = EXCLUDED.holding_count,
         last_accessed_at = NOW(),
         expires_at = NOW() + INTERVAL '24 hours'
       RETURNING expires_at`,
      [
        datasetId,
        finalSourceName,
        finalSourceFiles.length ? finalSourceFiles : null,
        source_columns.length ? source_columns : null,
        totalTxCount,
        totalHoldCount,
      ],
    );

    await client.query('COMMIT');

    res.json({
      dataset_id: datasetId,
      source_name: finalSourceName,
      transaction_count: totalTxCount,
      holding_count: totalHoldCount,
      expires_at: dsRes.rows[0].expires_at,
    });
  } catch (error: any) {
    await client.query('ROLLBACK');
    console.error('UPLOAD CONFIRM ERROR:', error);
    res.status(500).json({ error: error?.message || 'Failed to save uploaded dataset.' });
  } finally {
    client.release();
  }
});

app.post('/dataset/reset', async (req: Request, res: Response) => {
  try {
    await initSchemaOnce();
    const datasetId = resolveSessionDatasetId(req);

    if (datasetId !== DEMO_DATASET_ID) {
      await pool.query(`DELETE FROM transactions WHERE dataset_id = $1`, [datasetId]);
      await pool.query(`DELETE FROM holdings WHERE dataset_id = $1`, [datasetId]);
      await pool.query(`DELETE FROM datasets WHERE id = $1`, [datasetId]);
    }

    res.json({ dataset_id: DEMO_DATASET_ID, status: 'reset' });
  } catch (error: any) {
    console.error('DATASET RESET ERROR:', error);
    res.status(500).json({ error: 'Failed to reset session dataset.' });
  }
});

app.get('/health', async (req: Request, res: Response) => {
  try {
    await initSchemaOnce();
    let datasetId = resolveSessionDatasetId(req);

    let datasetMeta: { source_name: string; source_files?: string[] | null } | undefined;
    if (datasetId !== DEMO_DATASET_ID) {
      const dsCheck = await pool.query(
        `SELECT source_name, source_files FROM datasets
         WHERE id = $1 AND (expires_at IS NULL OR expires_at > NOW())`,
        [datasetId],
      );
      if (dsCheck.rows.length === 0) {
        datasetId = DEMO_DATASET_ID;
      } else {
        datasetMeta = dsCheck.rows[0];
      }
    } else {
      const demoCheck = await pool.query(
        `SELECT source_name, source_files FROM datasets WHERE id = $1`,
        [DEMO_DATASET_ID],
      );
      datasetMeta = demoCheck.rows[0];
    }

    const [counts, metaRes, catsRes] = await Promise.all([
      pool.query(
        `SELECT
          (SELECT COUNT(*) FROM transactions WHERE dataset_id = $1) AS transactions,
          (SELECT COUNT(*) FROM funds) AS funds,
          (SELECT COUNT(*) FROM fund_nav_history) AS nav_points,
          (SELECT COUNT(*) FROM holdings WHERE dataset_id = $1) AS holdings`,
        [datasetId],
      ),
      pool.query(
        `SELECT MIN(date) AS min_date, MAX(date) AS max_date FROM transactions WHERE dataset_id = $1`,
        [datasetId],
      ),
      pool.query(
        `SELECT DISTINCT category FROM transactions WHERE dataset_id = $1 ORDER BY category`,
        [datasetId],
      ),
    ]);

    const fmtDate = (d: unknown) =>
      d instanceof Date ? d.toISOString().split('T')[0] : d ? String(d) : null;

    let llmInfo: { provider: string; model: string } | null = null;
    try {
      const resolved = getPrimaryModel();
      llmInfo = { provider: resolved.provider, model: resolved.modelId };
    } catch {
      llmInfo = null;
    }

    res.json({
      status: 'healthy',
      database: 'connected',
      dataset_id: datasetId,
      source_name: datasetMeta?.source_name || 'sample_a',
      source_files: Array.isArray(datasetMeta?.source_files) ? datasetMeta.source_files : [],
      is_custom: datasetId !== DEMO_DATASET_ID,
      date_range: {
        min: fmtDate(metaRes.rows[0]?.min_date),
        max: fmtDate(metaRes.rows[0]?.max_date),
      },
      categories: catsRes.rows.map((r: any) => String(r.category)),
      llm: llmInfo,
      tables: {
        transactions: parseInt(counts.rows[0].transactions, 10),
        funds: parseInt(counts.rows[0].funds, 10),
        nav_points: parseInt(counts.rows[0].nav_points, 10),
        holdings: parseInt(counts.rows[0].holdings, 10),
      },
    });
  } catch (error: any) {
    console.error('HEALTH CHECK ERROR:', error?.message || error);
    res.status(503).json({
      status: 'unhealthy',
      database: 'disconnected',
      error: 'Database connection failed. Check DATABASE_URL.',
    });
  }
});

// Hourly background sweep for expired session uploads
setInterval(() => {
  cleanupExpiredDatasets().catch((err) =>
    console.error('[Cleanup] Failed to purge expired datasets:', err?.message || err),
  );
}, 60 * 60 * 1000);

// Return structured JSON for Multer / middleware errors instead of Express HTML 500 pages
app.use((err: any, _req: Request, res: Response, _next: express.NextFunction) => {
  console.error('EXPRESS MIDDLEWARE ERROR:', err);
  if (err instanceof multer.MulterError) {
    res.status(400).json({ error: `Upload error: ${err.message}` });
    return;
  }
  res.status(err?.statusCode || 500).json({
    error: err?.message || 'An unexpected server error occurred.',
  });
});

app.listen(PORT, () => {
  console.log(`\n🚀 Tara AI server running on http://localhost:${PORT}`);
  console.log(`   POST /ask             — Ask a finance question`);
  console.log(`   POST /upload/preview  — Parse Excel/CSV/PDF/Text preview`);
  console.log(`   POST /upload/confirm  — Save parsed dataset to session`);
  console.log(`   POST /dataset/reset   — Reset session back to demo data`);
  console.log(`   GET  /health          — Database & dataset readiness check\n`);
});

export default app;
