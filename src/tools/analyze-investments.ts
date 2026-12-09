import { createTool } from '@mastra/core/tools';
import { z } from 'zod';
import { pool } from '../db/index.js';
import { DEMO_DATASET_ID } from '../db/schema.js';

export function createAnalyzeInvestmentsTool(
  datasetOrGetter: string | (() => string) = DEMO_DATASET_ID,
) {
  const getDatasetId =
    typeof datasetOrGetter === 'function' ? datasetOrGetter : () => datasetOrGetter;
  return createTool({
    id: 'analyze-investments',
    description: `Analyze the user's mutual fund investments stored in Postgres synchronously.
This tool handles TWO distinct operations:

1. FUND PERIOD RETURN (analyze_portfolio = "false"):
   Looks up a fund's NAV history and calculates percentage change between two dates.
   Formula: ((NAV_end - NAV_start) / NAV_start) * 100
   This is market data — NOT the user's personal return.

2. HOLDING REALISED RETURN (analyze_portfolio = "true"):
   Joins the active dataset's holdings with the latest available NAV to compute the user's actual profit.
   Current Value = units × latest_nav
   Purchase Cost = units × purchase_nav
   Realised Return = Current Value - Purchase Cost
   Realised Return % = ((Current Value - Purchase Cost) / Purchase Cost) * 100

Use fund_name_query to search for a specific fund by name (fuzzy match).
If no fund_name_query is given and analyze_portfolio="true", returns data for ALL holdings.
All monetary values and percentages are rounded to 2 decimal places.`,

    inputSchema: z.object({
      fund_name_query: z
        .string()
        .default('')
        .describe('Fuzzy match for the mutual fund name (e.g. "bluechip", "nifty 50"). Use "" for all funds.'),
      startDate: z
        .string()
        .default('')
        .describe('ISO date (YYYY-MM-DD) for the start of the period return calculation. Use "" if not applicable.'),
      endDate: z
        .string()
        .default('')
        .describe('ISO date (YYYY-MM-DD) for the end of the period return calculation. Use "" if not applicable.'),
      analyze_portfolio: z
        .string()
        .default('false')
        .describe('Set to "true" to calculate user holding realized returns. Set to "false" for fund market period return.'),
    }),

    outputSchema: z.object({
      funds: z.array(
        z.object({
          fund_id: z.string(),
          fund_name: z.string(),
          fund_category: z.string(),
          start_nav: z.number().optional(),
          start_date: z.string().optional(),
          end_nav: z.number().optional(),
          end_date: z.string().optional(),
          period_return_pct: z.number().optional(),
          units: z.number().optional(),
          purchase_nav: z.number().optional(),
          purchase_date: z.string().optional(),
          purchase_cost: z.number().optional(),
          current_nav: z.number().optional(),
          current_nav_date: z.string().optional(),
          current_value: z.number().optional(),
          realised_return: z.number().optional(),
          realised_return_pct: z.number().optional(),
        }),
      ),
      portfolio_summary: z
        .object({
          total_purchase_cost: z.number(),
          total_current_value: z.number(),
          total_realised_return: z.number(),
          total_realised_return_pct: z.number(),
        })
        .optional(),
      note: z.string().optional(),
    }),

    execute: async (inputData) => {
      const datasetId = getDatasetId();
      const { fund_name_query, startDate, endDate } = inputData;
      const analyze_portfolio = String(inputData.analyze_portfolio).toLowerCase() === 'true';

      if (analyze_portfolio) {
        let holdingsQuery = `
          SELECT
            h.fund_id,
            f.name AS fund_name,
            f.category AS fund_category,
            h.units,
            h.purchase_nav,
            h.purchase_date
          FROM holdings h
          JOIN funds f ON h.fund_id = f.id
          WHERE h.dataset_id = $1
        `;
        const holdingsParams: unknown[] = [datasetId];

        if (fund_name_query) {
          holdingsQuery += ` AND LOWER(f.name) LIKE $2`;
          holdingsParams.push(`%${fund_name_query.toLowerCase().trim()}%`);
        }

        const holdingsResult = await pool.query(holdingsQuery, holdingsParams);

        if (holdingsResult.rows.length === 0) {
          const isCustomDataset = datasetId !== DEMO_DATASET_ID;
          return {
            funds: [],
            portfolio_summary: undefined,
            note: isCustomDataset
              ? 'No investment holdings are included in your uploaded dataset (it contains transaction data only). Switch back to Demo Data to inspect mutual fund holdings.'
              : 'No matching holdings found in the portfolio.',
          };
        }

        const fundResults: any[] = [];
        let totalPurchaseCost = 0;
        let totalCurrentValue = 0;

        for (const holding of holdingsResult.rows) {
          const latestNavResult = await pool.query(
            `SELECT nav, nav_date FROM fund_nav_history
             WHERE fund_id = $1
             ORDER BY nav_date DESC LIMIT 1`,
            [holding.fund_id],
          );

          if (latestNavResult.rows.length === 0) continue;

          const latestNav = parseFloat(latestNavResult.rows[0].nav);
          const latestNavDate = latestNavResult.rows[0].nav_date;
          const units = parseFloat(holding.units);
          const purchaseNav = parseFloat(holding.purchase_nav);

          const purchaseCost = units * purchaseNav;
          const currentValue = units * latestNav;
          const realisedReturn = currentValue - purchaseCost;
          const realisedReturnPct =
            purchaseCost !== 0 ? (realisedReturn / purchaseCost) * 100 : 0;

          totalPurchaseCost += purchaseCost;
          totalCurrentValue += currentValue;

          fundResults.push({
            fund_id: holding.fund_id,
            fund_name: holding.fund_name,
            fund_category: holding.fund_category,
            units: parseFloat(units.toFixed(4)),
            purchase_nav: parseFloat(purchaseNav.toFixed(4)),
            purchase_date:
              holding.purchase_date instanceof Date
                ? holding.purchase_date.toISOString().split('T')[0]
                : String(holding.purchase_date),
            purchase_cost: parseFloat(purchaseCost.toFixed(2)),
            current_nav: parseFloat(latestNav.toFixed(4)),
            current_nav_date:
              latestNavDate instanceof Date
                ? latestNavDate.toISOString().split('T')[0]
                : String(latestNavDate),
            current_value: parseFloat(currentValue.toFixed(2)),
            realised_return: parseFloat(realisedReturn.toFixed(2)),
            realised_return_pct: parseFloat(realisedReturnPct.toFixed(2)),
          });
        }

        const totalRealisedReturn = totalCurrentValue - totalPurchaseCost;
        const totalRealisedReturnPct =
          totalPurchaseCost !== 0 ? (totalRealisedReturn / totalPurchaseCost) * 100 : 0;

        return {
          funds: fundResults,
          portfolio_summary: {
            total_purchase_cost: parseFloat(totalPurchaseCost.toFixed(2)),
            total_current_value: parseFloat(totalCurrentValue.toFixed(2)),
            total_realised_return: parseFloat(totalRealisedReturn.toFixed(2)),
            total_realised_return_pct: parseFloat(totalRealisedReturnPct.toFixed(2)),
          },
        };
      }

      let fundsQuery = `SELECT id, name, category FROM funds`;
      const fundsParams: unknown[] = [];

      if (fund_name_query) {
        fundsQuery += ` WHERE LOWER(name) LIKE $1`;
        fundsParams.push(`%${fund_name_query.toLowerCase().trim()}%`);
      }

      const fundsResult = await pool.query(fundsQuery, fundsParams);
      if (fundsResult.rows.length === 0) {
        return { funds: [] };
      }

      const results: any[] = [];

      for (const fund of fundsResult.rows) {
        let startNavResult;
        if (startDate) {
          startNavResult = await pool.query(
            `SELECT nav, nav_date FROM fund_nav_history
             WHERE fund_id = $1 AND nav_date <= $2
             ORDER BY nav_date DESC LIMIT 1`,
            [fund.id, startDate],
          );
          if (startNavResult.rows.length === 0) {
            startNavResult = await pool.query(
              `SELECT nav, nav_date FROM fund_nav_history
               WHERE fund_id = $1
               ORDER BY nav_date ASC LIMIT 1`,
              [fund.id],
            );
          }
        } else {
          startNavResult = await pool.query(
            `SELECT nav, nav_date FROM fund_nav_history
             WHERE fund_id = $1
             ORDER BY nav_date ASC LIMIT 1`,
            [fund.id],
          );
        }

        let endNavResult;
        if (endDate) {
          endNavResult = await pool.query(
            `SELECT nav, nav_date FROM fund_nav_history
             WHERE fund_id = $1 AND nav_date <= $2
             ORDER BY nav_date DESC LIMIT 1`,
            [fund.id, endDate],
          );
          if (endNavResult.rows.length === 0) {
            endNavResult = await pool.query(
              `SELECT nav, nav_date FROM fund_nav_history
               WHERE fund_id = $1
               ORDER BY nav_date DESC LIMIT 1`,
              [fund.id],
            );
          }
        } else {
          endNavResult = await pool.query(
            `SELECT nav, nav_date FROM fund_nav_history
             WHERE fund_id = $1
             ORDER BY nav_date DESC LIMIT 1`,
            [fund.id],
          );
        }

        if (startNavResult.rows.length === 0 || endNavResult.rows.length === 0) {
          continue;
        }

        const startNav = parseFloat(startNavResult.rows[0].nav);
        const startNavDate = startNavResult.rows[0].nav_date;
        const endNav = parseFloat(endNavResult.rows[0].nav);
        const endNavDate = endNavResult.rows[0].nav_date;

        const periodReturnPct =
          startNav !== 0 ? ((endNav - startNav) / startNav) * 100 : 0;

        results.push({
          fund_id: fund.id,
          fund_name: fund.name,
          fund_category: fund.category,
          start_nav: parseFloat(startNav.toFixed(4)),
          start_date:
            startNavDate instanceof Date
              ? startNavDate.toISOString().split('T')[0]
              : String(startNavDate),
          end_nav: parseFloat(endNav.toFixed(4)),
          end_date:
            endNavDate instanceof Date
              ? endNavDate.toISOString().split('T')[0]
              : String(endNavDate),
          period_return_pct: parseFloat(periodReturnPct.toFixed(2)),
        });
      }

      return { funds: results };
    },
  });
}

export const analyzeInvestments = createAnalyzeInvestmentsTool(DEMO_DATASET_ID);
