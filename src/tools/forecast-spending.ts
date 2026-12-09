import { createTool } from '@mastra/core/tools';
import { z } from 'zod';
import { pool } from '../db/index.js';
import { DEMO_DATASET_ID } from '../db/schema.js';

const DEFAULT_INFLATION_PCT = 6.0;

const CATEGORY_INFLATION_OFFSETS: Record<string, number> = {
  health: 1.5,
  education: 1.5,
  food: 0.5,
  groceries: 0.5,
  rent: 0.5,
  utilities: 0.5,
  travel: 0.5,
  transport: 0.0,
  subscription: 0.0,
  shopping: -0.5,
  entertainment: -0.5,
};

function round2(n: number): number {
  return parseFloat(n.toFixed(2));
}

export function createForecastSpendingTool(
  datasetOrGetter: string | (() => string) = DEMO_DATASET_ID,
) {
  const getDatasetId =
    typeof datasetOrGetter === 'function' ? datasetOrGetter : () => datasetOrGetter;

  return createTool({
    id: 'forecast-spending',
    description: `Calculate deterministic spending forecasts and future projections (next month, next quarter, or a target future year like 2027) from the user's PostgreSQL transaction history using historical YoY/MoM trends and inflation assumptions.
Use this tool whenever the user asks to predict, forecast, estimate, or project future spending or increases.`,

    inputSchema: z.object({
      horizon: z
        .enum(['next_month', 'next_quarter', 'next_year', 'target_year'])
        .default('target_year')
        .describe('Forecast horizon: "next_month", "next_quarter", "next_year", or "target_year".'),
      targetYear: z
        .number()
        .int()
        .optional()
        .describe('Target future year (e.g. 2027) when forecasting a year ahead.'),
      category: z
        .string()
        .default('')
        .describe('Optional category filter (e.g. "food", "rent"). Use "" for overall spending.'),
      inflationRatePct: z
        .number()
        .min(0)
        .max(50)
        .optional()
        .describe('Annual inflation rate % assumption. Defaults to 6.0% (typical India CPI baseline) if not specified by user.'),
      excludeTransfers: z
        .string()
        .default('true')
        .describe('Set to "true" to exclude self-transfers, "false" to include them.'),
    }),

    outputSchema: z.object({
      is_estimate: z.boolean(),
      currency: z.string(),
      horizon: z.string(),
      target_label: z.string(),
      assumptions: z.object({
        inflation_rate_pct: z.number(),
        observed_growth_pct: z.number().nullable(),
        blended_growth_pct: z.number(),
        comparison_basis: z.string(),
      }),
      historical_actuals: z.object({
        total_months: z.number(),
        date_range: z.object({ min: z.string().nullable(), max: z.string().nullable() }),
        yearly_totals: z.array(
          z.object({
            year: z.number(),
            spend: z.number(),
            months_covered: z.number(),
          }),
        ),
        latest_baseline_label: z.string(),
        latest_baseline_spend: z.number(),
        prior_comparable_label: z.string().nullable(),
        prior_comparable_spend: z.number().nullable(),
        monthly_average: z.number(),
      }),
      projections: z.object({
        trend_based_spend: z.number(),
        trend_based_increase: z.number(),
        trend_based_pct: z.number(),
        inflation_adjusted_spend: z.number(),
        inflation_adjusted_increase: z.number(),
        inflation_adjusted_pct: z.number(),
        blended_forecast_spend: z.number(),
        blended_forecast_increase: z.number(),
        blended_forecast_pct: z.number(),
      }),
      category_forecasts: z.array(
        z.object({
          category: z.string(),
          baseline_spend: z.number(),
          assumed_growth_pct: z.number(),
          projected_spend: z.number(),
        }),
      ),
      note: z.string().optional(),
    }),

    execute: async (inputData) => {
      const datasetId = getDatasetId();
      const { horizon, targetYear, category, inflationRatePct, excludeTransfers } = inputData;
      const inflationPct =
        inflationRatePct !== undefined && Number.isFinite(inflationRatePct)
          ? inflationRatePct
          : DEFAULT_INFLATION_PCT;

      const conditions: string[] = ['dataset_id = $1', 'amount > 0'];
      const params: unknown[] = [datasetId];
      let paramIdx = 2;

      if (category) {
        conditions.push(`LOWER(category) = LOWER($${paramIdx++})`);
        params.push(category);
      }
      if (excludeTransfers !== 'false') {
        conditions.push(`LOWER(category) != 'transfer'`);
      }

      const whereClause = `WHERE ${conditions.join(' AND ')}`;

      const [monthlyRes, catRes, metaRes] = await Promise.all([
        pool.query(
          `SELECT
             EXTRACT(YEAR FROM date)::int AS yr,
             EXTRACT(MONTH FROM date)::int AS mo,
             TO_CHAR(date, 'YYYY-MM') AS ym,
             COALESCE(SUM(amount), 0) AS spend
           FROM transactions
           ${whereClause}
           GROUP BY yr, mo, ym
           ORDER BY ym ASC`,
          params,
        ),
        pool.query(
          `SELECT
             category,
             EXTRACT(YEAR FROM date)::int AS yr,
             EXTRACT(MONTH FROM date)::int AS mo,
             COALESCE(SUM(amount), 0) AS spend
           FROM transactions
           ${whereClause}
           GROUP BY category, yr, mo`,
          params,
        ),
        pool.query(
          `SELECT
             COALESCE(MAX(currency), 'INR') AS currency,
             MIN(date) AS min_date,
             MAX(date) AS max_date
           FROM transactions
           ${whereClause}`,
          params,
        ),
      ]);

      const currency = String(metaRes.rows[0]?.currency || 'INR');
      const fmtDate = (d: unknown) =>
        d instanceof Date ? d.toISOString().split('T')[0] : d ? String(d) : null;
      const minDate = fmtDate(metaRes.rows[0]?.min_date);
      const maxDate = fmtDate(metaRes.rows[0]?.max_date);

      const monthlyRows = monthlyRes.rows.map((r: any) => ({
        yr: Number(r.yr),
        mo: Number(r.mo),
        ym: String(r.ym),
        spend: parseFloat(r.spend),
      }));

      if (monthlyRows.length === 0) {
        return {
          is_estimate: true,
          currency,
          horizon,
          target_label: targetYear ? String(targetYear) : 'Next Period',
          assumptions: {
            inflation_rate_pct: inflationPct,
            observed_growth_pct: null,
            blended_growth_pct: inflationPct,
            comparison_basis: 'No historical outflow transactions found for the requested scope.',
          },
          historical_actuals: {
            total_months: 0,
            date_range: { min: minDate, max: maxDate },
            yearly_totals: [],
            latest_baseline_label: 'N/A',
            latest_baseline_spend: 0,
            prior_comparable_label: null,
            prior_comparable_spend: null,
            monthly_average: 0,
          },
          projections: {
            trend_based_spend: 0,
            trend_based_increase: 0,
            trend_based_pct: 0,
            inflation_adjusted_spend: 0,
            inflation_adjusted_increase: 0,
            inflation_adjusted_pct: inflationPct,
            blended_forecast_spend: 0,
            blended_forecast_increase: 0,
            blended_forecast_pct: inflationPct,
          },
          category_forecasts: [],
          note: 'No historical spending data exists in this dataset to project from.',
        };
      }

      // Build yearly totals
      const byYear = new Map<number, { spend: number; months: Set<number> }>();
      for (const row of monthlyRows) {
        const entry = byYear.get(row.yr) ?? { spend: 0, months: new Set<number>() };
        entry.spend += row.spend;
        entry.months.add(row.mo);
        byYear.set(row.yr, entry);
      }

      const sortedYears = Array.from(byYear.keys()).sort((a, b) => a - b);
      const yearlyTotals = sortedYears.map((yr) => {
        const info = byYear.get(yr)!;
        return {
          year: yr,
          spend: round2(info.spend),
          months_covered: info.months.size,
        };
      });

      const totalSpendAll = monthlyRows.reduce((s, r) => s + r.spend, 0);
      const monthlyAverage = totalSpendAll / monthlyRows.length;

      const latestYear = sortedYears[sortedYears.length - 1];
      const latestYearInfo = byYear.get(latestYear)!;
      const resolvedTargetYear = targetYear && targetYear > latestYear ? targetYear : latestYear + 1;

      let observedAnnualGrowthPct: number | null = null;
      let latestBaselineSpend = latestYearInfo.spend;
      let latestBaselineLabel = `${latestYear} (${latestYearInfo.months.size} mo)`;
      let priorComparableLabel: string | null = null;
      let priorComparableSpend: number | null = null;
      let comparisonBasis = '';

      // 1. Apples-to-apples comparable-month YoY if >= 2 years exist
      if (sortedYears.length >= 2) {
        const prevYear = sortedYears[sortedYears.length - 2];
        const prevInfo = byYear.get(prevYear)!;
        const overlappingMonths = Array.from(latestYearInfo.months).filter((m) =>
          prevInfo.months.has(m),
        );

        if (overlappingMonths.length > 0) {
          const prevOverlapSpend = monthlyRows
            .filter((r) => r.yr === prevYear && overlappingMonths.includes(r.mo))
            .reduce((s, r) => s + r.spend, 0);
          const latestOverlapSpend = monthlyRows
            .filter((r) => r.yr === latestYear && overlappingMonths.includes(r.mo))
            .reduce((s, r) => s + r.spend, 0);

          if (prevOverlapSpend > 0) {
            observedAnnualGrowthPct =
              ((latestOverlapSpend - prevOverlapSpend) / prevOverlapSpend) * 100;
            priorComparableSpend = round2(prevOverlapSpend);
            latestBaselineSpend = latestOverlapSpend;
            const monthSpan =
              overlappingMonths.length === 12
                ? 'full year'
                : `${overlappingMonths.length} overlapping month(s)`;
            priorComparableLabel = `${prevYear} (${monthSpan})`;
            latestBaselineLabel = `${latestYear} (${monthSpan})`;
            comparisonBasis = `Matched ${monthSpan} between ${prevYear} and ${latestYear} (${round2(observedAnnualGrowthPct)}% observed YoY growth).`;
          }
        }
      }

      // 2. Fallback: single-year monthly linear trend if >= 2 months exist
      if (observedAnnualGrowthPct === null && monthlyRows.length >= 2) {
        const n = monthlyRows.length;
        const sumX = (n * (n - 1)) / 2;
        const sumX2 = ((n - 1) * n * (2 * n - 1)) / 6;
        const sumY = totalSpendAll;
        const sumXY = monthlyRows.reduce((s, r, i) => s + i * r.spend, 0);
        const denom = n * sumX2 - sumX * sumX;
        const slope = denom !== 0 ? (n * sumXY - sumX * sumY) / denom : 0;
        const avgMonthly = sumY / n;
        const momPct = avgMonthly > 0 ? (slope / avgMonthly) * 100 : 0;
        // Bound annualized MoM trend reasonably (-30% to +50%) so 2-month spikes don't explode
        const annualized = Math.max(-30, Math.min(50, momPct * 12));
        observedAnnualGrowthPct = annualized;
        comparisonBasis = `Derived from ${n}-month linear spending trend (bounded annualized rate: ${round2(annualized)}%), paired with ${inflationPct}% annual inflation.`;
      }

      if (observedAnnualGrowthPct === null) {
        comparisonBasis = `Only 1 month of history available; projection uses ${inflationPct}% annual inflation baseline.`;
      }

      const yearsAhead =
        horizon === 'next_month'
          ? 1 / 12
          : horizon === 'next_quarter'
            ? 0.25
            : horizon === 'next_year'
              ? 1
              : Math.max(1, resolvedTargetYear - latestYear);

      const basePeriodSpend =
        horizon === 'next_month'
          ? monthlyAverage
          : horizon === 'next_quarter'
            ? monthlyAverage * 3
            : latestBaselineSpend;

      if (horizon === 'next_month') {
        latestBaselineLabel = `Monthly Average (${monthlyRows.length} mo)`;
      } else if (horizon === 'next_quarter') {
        latestBaselineLabel = `Quarterly Run-Rate (3 × Monthly Avg)`;
      }

      const effectiveTrendAnnualPct =
        observedAnnualGrowthPct !== null ? observedAnnualGrowthPct : inflationPct;
      const blendedAnnualPct =
        observedAnnualGrowthPct !== null
          ? 0.5 * observedAnnualGrowthPct + 0.5 * inflationPct
          : inflationPct;

      const compound = (annualPct: number) =>
        basePeriodSpend * Math.pow(1 + annualPct / 100, yearsAhead);

      const trendProjected = compound(effectiveTrendAnnualPct);
      const inflationProjected = compound(inflationPct);
      const blendedProjected = compound(blendedAnnualPct);

      const targetLabel =
        horizon === 'next_month'
          ? 'Next Month'
          : horizon === 'next_quarter'
            ? 'Next Quarter'
            : String(resolvedTargetYear);

      // Category-level projections anchored to the latest year's (or overall) category mix
      const catRows = catRes.rows.map((r: any) => ({
        category: String(r.category),
        yr: Number(r.yr),
        mo: Number(r.mo),
        spend: parseFloat(r.spend),
      }));

      const catBaseMap = new Map<string, number>();
      const catPrevMap = new Map<string, number>();
      const prevYear = sortedYears.length >= 2 ? sortedYears[sortedYears.length - 2] : null;
      const latestMonthsSet = latestYearInfo.months;

      for (const r of catRows) {
        if (horizon === 'next_month' || horizon === 'next_quarter') {
          catBaseMap.set(r.category, (catBaseMap.get(r.category) ?? 0) + r.spend);
        } else if (r.yr === latestYear) {
          catBaseMap.set(r.category, (catBaseMap.get(r.category) ?? 0) + r.spend);
        } else if (prevYear !== null && r.yr === prevYear && latestMonthsSet.has(r.mo)) {
          catPrevMap.set(r.category, (catPrevMap.get(r.category) ?? 0) + r.spend);
        }
      }

      const scaleFactor =
        horizon === 'next_month'
          ? 1 / monthlyRows.length
          : horizon === 'next_quarter'
            ? 3 / monthlyRows.length
            : 1;

      const categoryForecasts = Array.from(catBaseMap.entries())
        .map(([cat, rawBase]) => {
          const base = rawBase * scaleFactor;
          const prevBase = catPrevMap.get(cat);
          const catInflation = inflationPct + (CATEGORY_INFLATION_OFFSETS[cat.toLowerCase()] ?? 0);
          let catGrowth = catInflation;
          if (prevBase && prevBase > 0 && horizon !== 'next_month' && horizon !== 'next_quarter') {
            const catYoy = Math.max(-25, Math.min(40, ((rawBase - prevBase) / prevBase) * 100));
            catGrowth = 0.5 * catYoy + 0.5 * catInflation;
          }
          const proj = base * Math.pow(1 + catGrowth / 100, yearsAhead);
          return {
            category: cat,
            baseline_spend: round2(base),
            assumed_growth_pct: round2(
              base > 0 ? ((proj - base) / base) * 100 : catGrowth,
            ),
            projected_spend: round2(proj),
          };
        })
        .sort((a, b) => b.projected_spend - a.projected_spend)
        .slice(0, 10);

      return {
        is_estimate: true,
        currency,
        horizon,
        target_label: targetLabel,
        assumptions: {
          inflation_rate_pct: round2(inflationPct),
          observed_growth_pct:
            observedAnnualGrowthPct !== null ? round2(observedAnnualGrowthPct) : null,
          blended_growth_pct: round2(
            basePeriodSpend > 0
              ? ((blendedProjected - basePeriodSpend) / basePeriodSpend) * 100
              : blendedAnnualPct,
          ),
          comparison_basis: comparisonBasis,
        },
        historical_actuals: {
          total_months: monthlyRows.length,
          date_range: { min: minDate, max: maxDate },
          yearly_totals: yearlyTotals,
          latest_baseline_label: latestBaselineLabel,
          latest_baseline_spend: round2(basePeriodSpend),
          prior_comparable_label: priorComparableLabel,
          prior_comparable_spend: priorComparableSpend,
          monthly_average: round2(monthlyAverage),
        },
        projections: {
          trend_based_spend: round2(trendProjected),
          trend_based_increase: round2(trendProjected - basePeriodSpend),
          trend_based_pct: round2(
            basePeriodSpend > 0 ? ((trendProjected - basePeriodSpend) / basePeriodSpend) * 100 : 0,
          ),
          inflation_adjusted_spend: round2(inflationProjected),
          inflation_adjusted_increase: round2(inflationProjected - basePeriodSpend),
          inflation_adjusted_pct: round2(
            basePeriodSpend > 0
              ? ((inflationProjected - basePeriodSpend) / basePeriodSpend) * 100
              : 0,
          ),
          blended_forecast_spend: round2(blendedProjected),
          blended_forecast_increase: round2(blendedProjected - basePeriodSpend),
          blended_forecast_pct: round2(
            basePeriodSpend > 0
              ? ((blendedProjected - basePeriodSpend) / basePeriodSpend) * 100
              : 0,
          ),
        },
        category_forecasts: categoryForecasts,
      };
    },
  });
}
