import { useMemo, useState } from 'react';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { Star, X } from 'lucide-react';
import {
  BarChart,
  Bar,
  PieChart,
  Pie,
  Cell,
  XAxis,
  YAxis,
  CartesianGrid,
  Tooltip,
  Legend,
  ResponsiveContainer,
} from 'recharts';
import type { ChatMessage } from '../types';
import './MessageBubble.css';

interface MessageBubbleProps {
  message: ChatMessage;
  precedingUserMessage?: string;
}

type ChartMode = 'bar' | 'pie';
type MultiLayoutMode = 'side-by-side' | 'grouped';

interface ChartPoint {
  name: string;
  value: number;
}

interface ChartSeries {
  id: string;
  tableIndex: number;
  metricLabel: string;
  tableTitle?: string;
  data: ChartPoint[];
}

const PIE_COLORS = ['#000000', '#525252', '#8c8c8c', '#b8b8b8', '#333333', '#737373'];
const SERIES_COLORS = ['#000000', '#737373', '#2563eb', '#a3a3a3'];
const MAX_CHARTS = 6;

function stripEmojis(text: string): string {
  return text.replace(/[\p{Extended_Pictographic}\uFE0F\u200D]+[ \t]*/gu, '');
}

function cleanLabel(raw: string): string {
  return raw.replace(/[*_`]/g, '').trim();
}

function isSummaryLabel(label: string): boolean {
  return /^(grand\s+)?total(\s+spend)?$/i.test(label.trim());
}

function parseNumericCell(raw: string): number | null {
  const cleaned = raw.replace(/[,$₹€£%\s]/g, '');
  if (!cleaned || !/^[+-]?\d+(\.\d+)?$/.test(cleaned)) return null;
  const val = parseFloat(cleaned);
  return Number.isFinite(val) ? val : null;
}

function compactAxisNumber(val: number): string {
  const abs = Math.abs(val);
  if (abs >= 1_000_000) return `${(val / 1_000_000).toFixed(1)}M`;
  if (abs >= 10_000) return `${(val / 1_000).toFixed(0)}k`;
  return val.toLocaleString();
}

function formatMoneyNumber(val: number): string {
  return val.toLocaleString(undefined, {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  });
}

function extractTableTitle(lines: string[], tableStartLine: number): string | undefined {
  for (let i = tableStartLine - 1; i >= Math.max(0, tableStartLine - 3); i--) {
    const raw = lines[i].trim();
    if (!raw) continue;
    if (raw.includes('|') || raw.startsWith('-') || raw.startsWith('* ')) break;

    const cleaned = raw
      .replace(/^#{1,6}\s*/, '')
      .replace(/^\*\*(.+)\*\*:?$/, '$1')
      .replace(/:$/, '')
      .trim();

    if (cleaned.length >= 2 && cleaned.length <= 64 && !/[.!?]$/.test(cleaned)) {
      return cleaned;
    }
    break;
  }
  return undefined;
}

function isDeltaHeader(hdr: string): boolean {
  return /^(change|diff|difference|delta|variance|yoy|mom|growth|share|%|pct)\b|(%|\bchange\b|\bdiff\b|\bdelta\b|\bvariance\b)/i.test(
    hdr,
  );
}

function isCountHeader(hdr: string): boolean {
  return /\b(order|orders|count|txn|txns|transactions|qty|units|hits|months)\b/i.test(hdr);
}

function isRowTotalHeader(hdr: string): boolean {
  return /^(grand\s+)?total(\s+spend)?$/i.test(hdr.trim());
}

function scoreNumericHeader(hdr: string, numericHits: number): number {
  let score = numericHits;
  if (
    /spend|amount|total|cost|value|return|profit|nav|income|inflow|outflow|budget|forecast|trend|inflation|blended|20\d\d|jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec|q[1-4]|file|₹|\$|€|£/i.test(
      hdr,
    )
  ) {
    score += 100;
  }
  if (/net/i.test(hdr)) score -= 5;
  if (isCountHeader(hdr)) score -= 50;
  if (isDeltaHeader(hdr)) score -= 40;
  return score;
}

function extractAllTableSeries(lines: string[]): ChartSeries[] {
  const tableBlocks: { startLine: number; rows: string[] }[] = [];
  let current: string[] = [];
  let blockStart = 0;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (line.includes('|')) {
      if (current.length === 0) blockStart = i;
      current.push(line);
    } else if (current.length > 0) {
      tableBlocks.push({ startLine: blockStart, rows: current });
      current = [];
    }
  }
  if (current.length > 0) {
    tableBlocks.push({ startLine: blockStart, rows: current });
  }

  const allSeries: ChartSeries[] = [];

  for (let tIdx = 0; tIdx < tableBlocks.length; tIdx++) {
    const block = tableBlocks[tIdx];
    const parsedRows = block.rows
      .map((row) =>
        row
          .split('|')
          .map((c) => c.trim())
          .filter(
            (_, idx, arr) =>
              !(idx === 0 && arr[0] === '') && !(idx === arr.length - 1 && arr[arr.length - 1] === ''),
          ),
      )
      .filter((cells) => cells.length >= 2);

    if (parsedRows.length < 2) continue;

    const headerCells = parsedRows[0].map(cleanLabel);
    const hasSeparator = parsedRows[1].every((c) => /^[-:\s]+$/.test(c));
    const bodyRows = parsedRows
      .slice(hasSeparator ? 2 : 1)
      .filter((cells) => !cells.every((c) => /^[-:\s]+$/.test(c)));
    if (bodyRows.length === 0) continue;

    interface CandidateCol {
      colIdx: number;
      hdr: string;
      score: number;
      isPrimary: boolean;
      isRowTotal: boolean;
    }

    const candidates: CandidateCol[] = [];
    for (let colIdx = 1; colIdx < headerCells.length; colIdx++) {
      const numericHits = bodyRows.filter((r) => parseNumericCell(r[colIdx] || '') !== null).length;
      if (numericHits === 0) continue;
      const hdr = headerCells[colIdx] || `Metric ${colIdx}`;
      const isPrimary = !isDeltaHeader(hdr) && !isCountHeader(hdr);
      candidates.push({
        colIdx,
        hdr,
        score: scoreNumericHeader(hdr, numericHits),
        isPrimary,
        isRowTotal: isRowTotalHeader(hdr),
      });
    }

    if (candidates.length === 0) continue;

    let selectedCols = candidates.filter((c) => c.isPrimary);
    if (selectedCols.length >= 3) {
      const nonTotals = selectedCols.filter((c) => !c.isRowTotal);
      if (nonTotals.length >= 2) {
        selectedCols = nonTotals;
      }
    }
    if (selectedCols.length === 0) {
      const best = [...candidates].sort((a, b) => b.score - a.score)[0];
      selectedCols = [best];
    }

    const nonSummaryFirstCol = bodyRows
      .map((r) => cleanLabel(r[0] || ''))
      .filter((n) => n && !isSummaryLabel(n));
    const hasDuplicateCol0 =
      new Set(nonSummaryFirstCol).size < nonSummaryFirstCol.length &&
      headerCells.length >= 3 &&
      bodyRows.some((r) => parseNumericCell(r[1] || '') === null && Boolean(cleanLabel(r[1] || '')));

    const tableTitle = extractTableTitle(lines, block.startLine);

    for (const col of selectedCols.slice(0, 4)) {
      const data: ChartPoint[] = [];
      for (const row of bodyRows) {
        const baseName = cleanLabel(row[0] || '');
        const subName = hasDuplicateCol0 ? cleanLabel(row[1] || '') : '';
        const name = subName ? `${baseName} · ${subName}` : baseName;
        const val = parseNumericCell(row[col.colIdx] || '');
        if (!baseName || isSummaryLabel(baseName) || val === null) continue;
        if (parseNumericCell(baseName) !== null) continue;
        data.push({ name, value: val });
      }

      if (data.length > 0) {
        allSeries.push({
          id: `t${tIdx}-c${col.colIdx}`,
          tableIndex: tIdx,
          metricLabel: col.hdr,
          tableTitle,
          data,
        });
      }
      if (allSeries.length >= MAX_CHARTS) break;
    }

    if (allSeries.length >= MAX_CHARTS) break;
  }

  return allSeries;
}

function extractBulletSeriesGroups(lines: string[]): ChartSeries[] {
  const groups: ChartSeries[] = [];
  let currentTitle: string | undefined;
  let currentData: ChartPoint[] = [];

  const flushGroup = () => {
    if (currentData.length > 0) {
      groups.push({
        id: `b-${groups.length}`,
        tableIndex: groups.length,
        metricLabel: currentTitle || `Series ${groups.length + 1}`,
        tableTitle: currentTitle,
        data: currentData,
      });
      currentData = [];
    }
  };

  for (const line of lines) {
    const trimmed = line.trim();
    const listMatch = trimmed.match(/^(?:-|\*|\d+\.)\s+([^:]+):\s*([$₹€£]?\s*[+-]?[\d,]+(?:\.\d+)?%?)/);
    if (listMatch) {
      const name = cleanLabel(listMatch[1]);
      const val = parseNumericCell(listMatch[2]);
      if (val !== null && name && !isSummaryLabel(name)) {
        currentData.push({ name, value: val });
      }
      continue;
    }

    if (trimmed && !trimmed.startsWith('|')) {
      const heading = trimmed
        .replace(/^#{1,6}\s*/, '')
        .replace(/^\*\*(.+)\*\*:?$/, '$1')
        .replace(/:$/, '')
        .trim();
      if (heading.length >= 2 && heading.length <= 64 && !/[.!?]$/.test(heading)) {
        flushGroup();
        currentTitle = heading;
        if (groups.length >= MAX_CHARTS) break;
      }
    }
  }
  flushGroup();
  return groups.slice(0, MAX_CHARTS);
}

function extractAllChartSeries(text: string): ChartSeries[] {
  const lines = text.split('\n');
  const tableSeries = extractAllTableSeries(lines);
  if (tableSeries.length > 0) return tableSeries;
  return extractBulletSeriesGroups(lines);
}

function formatSeriesHeader(series: ChartSeries, allSeries: ChartSeries[]): string {
  const sameMetricCount = allSeries.filter((s) => s.metricLabel === series.metricLabel).length;
  if (
    series.tableTitle &&
    (sameMetricCount > 1 || allSeries.filter((s) => s.tableIndex === series.tableIndex).length === 1) &&
    !series.tableTitle.toLowerCase().includes(series.metricLabel.toLowerCase())
  ) {
    return `${series.tableTitle} · ${series.metricLabel}`;
  }
  return series.metricLabel;
}

function ChartCard({
  series,
  displayTitle,
  defaultPie,
  isMulti,
  sharedYMax,
}: {
  series: ChartSeries;
  displayTitle: string;
  defaultPie: boolean;
  isMulti: boolean;
  sharedYMax: number | null;
}) {
  const [chartModeOverride, setChartModeOverride] = useState<ChartMode | null>(null);
  const [selectedIdx, setSelectedIdx] = useState<number | null>(null);

  const chartData = series.data;
  const chartMode: ChartMode = chartModeOverride ?? (defaultPie ? 'pie' : 'bar');
  const totalSum = chartData.reduce((acc, d) => acc + Math.max(0, d.value), 0);
  const selectedPoint =
    selectedIdx !== null && chartData[selectedIdx] ? chartData[selectedIdx] : null;
  const selectedShare =
    selectedPoint && totalSum > 0
      ? ((Math.max(0, selectedPoint.value) / totalSum) * 100).toFixed(2)
      : null;

  return (
    <div className={`chart-container ${isMulti ? 'compact' : ''}`}>
      <div className="chart-status-bar">
        {selectedPoint ? (
          <div className="chart-selected-pill">
            <span className="chart-selected-label">{selectedPoint.name.toUpperCase()}</span>
            <span className="chart-selected-val">
              {formatMoneyNumber(selectedPoint.value)}
              {selectedShare ? ` (${selectedShare}%)` : ''}
            </span>
            <button
              type="button"
              className="chart-clear-btn"
              onClick={() => setSelectedIdx(null)}
              aria-label="Clear selected item"
            >
              <X size={11} />
            </button>
          </div>
        ) : (
          <span className="chart-hint" title={displayTitle}>
            {displayTitle.toUpperCase()} · CLICK {chartMode === 'pie' ? 'SLICE' : 'BAR'}
          </span>
        )}

        <div className="chart-mode-toggle" role="group" aria-label="Chart type">
          <button
            type="button"
            className={`chart-mode-btn ${chartMode === 'bar' ? 'active' : ''}`}
            onClick={() => setChartModeOverride('bar')}
          >
            BAR
          </button>
          <button
            type="button"
            className={`chart-mode-btn ${chartMode === 'pie' ? 'active' : ''}`}
            onClick={() => setChartModeOverride('pie')}
          >
            PIE
          </button>
        </div>
      </div>

      <div className={`chart-plot ${isMulti ? 'compact' : ''}`}>
        <ResponsiveContainer width="100%" height="100%">
          {chartMode === 'pie' ? (
            <PieChart>
              <Pie
                data={chartData.map((d) => ({ ...d, value: Math.max(0, d.value) }))}
                dataKey="value"
                nameKey="name"
                cx="50%"
                cy="50%"
                innerRadius={isMulti ? 38 : 48}
                outerRadius={isMulti ? 70 : 92}
                paddingAngle={2}
                cursor="pointer"
                label={({ name, percent }) => {
                  const pct = ((percent ?? 0) * 100).toFixed(isMulti ? 0 : 1);
                  const shortName =
                    isMulti && String(name).length > 10 ? `${String(name).slice(0, 9)}…` : name;
                  return `${shortName} (${pct}%)`;
                }}
                onClick={(_sliceData, index) => {
                  if (typeof index === 'number') {
                    setSelectedIdx((prev) => (prev === index ? null : index));
                  }
                }}
              >
                {chartData.map((entry, idx) => (
                  <Cell
                    key={`${entry.name}-${idx}`}
                    fill={selectedIdx === idx ? '#2563eb' : PIE_COLORS[idx % PIE_COLORS.length]}
                    stroke="#ffffff"
                    strokeWidth={2}
                  />
                ))}
              </Pie>
              <Tooltip
                formatter={(val) => [formatMoneyNumber(Number(val ?? 0)), displayTitle]}
                contentStyle={{
                  background: '#ffffff',
                  border: '1px solid #000000',
                  borderRadius: 0,
                  fontFamily: 'JetBrains Mono',
                  fontSize: 11,
                  boxShadow: 'none',
                }}
              />
            </PieChart>
          ) : (
            <BarChart
              data={chartData}
              margin={{ top: 10, right: 10, left: 0, bottom: isMulti ? 32 : 25 }}
            >
              <CartesianGrid strokeDasharray="3 3" vertical={false} stroke="#e5e5e5" />
              <XAxis
                dataKey="name"
                interval={0}
                axisLine={{ stroke: '#000000' }}
                tickLine={{ stroke: '#000000' }}
                tick={{
                  fill: '#000000',
                  fontSize: isMulti ? 9 : 10,
                  fontFamily: 'JetBrains Mono',
                }}
                angle={-20}
                textAnchor="end"
              />
              <YAxis
                width={isMulti ? 46 : 56}
                domain={sharedYMax !== null ? [0, sharedYMax] : ['auto', 'auto']}
                tickFormatter={compactAxisNumber}
                axisLine={{ stroke: '#000000' }}
                tickLine={{ stroke: '#000000' }}
                tick={{ fill: '#000000', fontSize: 10, fontFamily: 'JetBrains Mono' }}
              />
              <Tooltip
                cursor={false}
                formatter={(val) => [formatMoneyNumber(Number(val ?? 0)), displayTitle]}
                contentStyle={{
                  background: '#ffffff',
                  border: '1px solid #000000',
                  borderRadius: 0,
                  fontFamily: 'JetBrains Mono',
                  fontSize: 11,
                  boxShadow: 'none',
                }}
              />
              <Bar
                dataKey="value"
                radius={[2, 2, 0, 0]}
                cursor="pointer"
                onClick={(_barData, index) => {
                  if (typeof index === 'number') {
                    setSelectedIdx((prev) => (prev === index ? null : index));
                  }
                }}
              >
                {chartData.map((entry, idx) => (
                  <Cell
                    key={`${entry.name}-${idx}`}
                    fill={selectedIdx === idx ? '#2563eb' : '#000000'}
                  />
                ))}
              </Bar>
            </BarChart>
          )}
        </ResponsiveContainer>
      </div>
    </div>
  );
}

function GroupedComparisonChart({
  seriesList,
  titles,
}: {
  seriesList: ChartSeries[];
  titles: string[];
}) {
  const mergedData = useMemo(() => {
    const namesOrder: string[] = [];
    const seen = new Set<string>();
    for (const s of seriesList) {
      for (const pt of s.data) {
        if (!seen.has(pt.name)) {
          seen.add(pt.name);
          namesOrder.push(pt.name);
        }
      }
    }

    return namesOrder.map((name) => {
      const row: Record<string, string | number> = { name };
      seriesList.forEach((s, idx) => {
        const match = s.data.find((d) => d.name === name);
        row[`s${idx}`] = match ? match.value : 0;
      });
      return row;
    });
  }, [seriesList]);

  return (
    <div className="chart-container">
      <div className="chart-status-bar">
        <span className="chart-hint">
          GROUPED COMPARISON · {titles.map((t) => t.toUpperCase()).join(' VS ')}
        </span>
      </div>
      <div className="chart-plot">
        <ResponsiveContainer width="100%" height="100%">
          <BarChart data={mergedData} margin={{ top: 10, right: 12, left: 0, bottom: 28 }}>
            <CartesianGrid strokeDasharray="3 3" vertical={false} stroke="#e5e5e5" />
            <XAxis
              dataKey="name"
              interval={0}
              axisLine={{ stroke: '#000000' }}
              tickLine={{ stroke: '#000000' }}
              tick={{ fill: '#000000', fontSize: 10, fontFamily: 'JetBrains Mono' }}
              angle={-15}
              textAnchor="end"
            />
            <YAxis
              width={54}
              tickFormatter={compactAxisNumber}
              axisLine={{ stroke: '#000000' }}
              tickLine={{ stroke: '#000000' }}
              tick={{ fill: '#000000', fontSize: 10, fontFamily: 'JetBrains Mono' }}
            />
            <Tooltip
              cursor={{ fill: '#f5f5f5' }}
              formatter={(val, name) => [formatMoneyNumber(Number(val ?? 0)), String(name ?? '')]}
              contentStyle={{
                background: '#ffffff',
                border: '1px solid #000000',
                borderRadius: 0,
                fontFamily: 'JetBrains Mono',
                fontSize: 11,
                boxShadow: 'none',
              }}
            />
            <Legend
              wrapperStyle={{
                fontFamily: 'JetBrains Mono',
                fontSize: 10,
                paddingTop: 6,
              }}
            />
            {seriesList.map((s, idx) => (
              <Bar
                key={s.id}
                dataKey={`s${idx}`}
                name={titles[idx]}
                fill={SERIES_COLORS[idx % SERIES_COLORS.length]}
                radius={[2, 2, 0, 0]}
              />
            ))}
          </BarChart>
        </ResponsiveContainer>
      </div>
    </div>
  );
}

export default function MessageBubble({ message, precedingUserMessage }: MessageBubbleProps) {
  const wantsPie = Boolean(
    precedingUserMessage && /\bpie\b/i.test(precedingUserMessage),
  );
  const [multiLayout, setMultiLayout] = useState<MultiLayoutMode>('side-by-side');

  const isUser = message.role === 'user';
  const isSystem = message.role === 'system';
  const isFailed = isSystem && message.content.startsWith('**Error:**');
  const displayContent = isUser ? message.content : stripEmojis(message.content);

  const charts = useMemo(
    () => (!isUser && !isSystem && displayContent ? extractAllChartSeries(displayContent) : []),
    [isUser, isSystem, displayContent],
  );

  const displayTitles = useMemo(
    () => charts.map((c) => formatSeriesHeader(c, charts)),
    [charts],
  );

  const isMulti = charts.length >= 2;

  const sharedYMax = useMemo(() => {
    if (!isMulti) return null;
    const allPositive = charts.every((c) => c.data.every((d) => d.value >= 0));
    if (!allPositive) return null;
    const maxes = charts.map((c) => Math.max(...c.data.map((d) => d.value), 0));
    const minMax = Math.min(...maxes);
    const overallMax = Math.max(...maxes);
    if (overallMax <= 0) return null;
    const sameTable = new Set(charts.map((c) => c.tableIndex)).size === 1;
    if (!sameTable && (minMax <= 0 || overallMax / minMax > 5)) return null;
    return Math.ceil(overallMax * 1.08);
  }, [charts, isMulti]);

  const canGroupComparison = useMemo(() => {
    if (charts.length < 2 || charts.length > 4) return false;
    const firstNames = new Set(charts[0].data.map((d) => d.name));
    return charts.slice(1).some((c) => c.data.some((d) => firstNames.has(d.name)));
  }, [charts]);

  return (
    <div
      className={`message-row ${isUser ? 'user' : ''} ${isSystem ? 'system' : ''} ${isFailed ? 'failed' : ''}`}
      id={`message-${message.id}`}
    >
      <div className="message-meta">
        <span className="message-role-tag">
          {isUser ? (
            'YOU'
          ) : isSystem ? (
            'SYS'
          ) : (
            <Star
              size={10}
              strokeWidth={2}
              fill="none"
              className="spin-slow"
              style={{ display: 'block' }}
            />
          )}
        </span>
        <span className="message-time">
          {new Date(message.timestamp).toLocaleTimeString('en-US', {
            hour: '2-digit',
            minute: '2-digit',
            second: '2-digit',
            hour12: false,
          })}
        </span>
      </div>
      <div
        className={`message-content ${isUser ? 'user-content' : 'assistant-content'} ${
          isMulti ? 'has-multi-chart' : ''
        }`}
      >
        {message.isLoading ? (
          <div className="loading-block">
            <div className="loading-ticker">
              <span className="ticker-bar" />
              <span className="ticker-bar" />
              <span className="ticker-bar" />
              <span className="ticker-bar" />
              <span className="ticker-bar" />
            </div>
            <p className="loading-text">{displayContent}</p>
          </div>
        ) : isUser ? (
          <p className="user-text">{displayContent}</p>
        ) : (
          <div className="markdown-body">
            <ReactMarkdown remarkPlugins={[remarkGfm]}>
              {displayContent}
            </ReactMarkdown>

            {charts.length > 0 && (
              <div className="charts-section">
                {isMulti && (
                  <div className="charts-toolbar">
                    <span className="charts-toolbar-label">
                      {charts.length} CHARTS · SIMULTANEOUS VIEW
                    </span>
                    {canGroupComparison && (
                      <div className="chart-mode-toggle" role="group" aria-label="Multi-chart layout">
                        <button
                          type="button"
                          className={`chart-mode-btn ${multiLayout === 'side-by-side' ? 'active' : ''}`}
                          onClick={() => setMultiLayout('side-by-side')}
                        >
                          SIDE BY SIDE
                        </button>
                        <button
                          type="button"
                          className={`chart-mode-btn ${multiLayout === 'grouped' ? 'active' : ''}`}
                          onClick={() => setMultiLayout('grouped')}
                        >
                          GROUPED
                        </button>
                      </div>
                    )}
                  </div>
                )}

                {isMulti && multiLayout === 'grouped' && canGroupComparison ? (
                  <GroupedComparisonChart seriesList={charts} titles={displayTitles} />
                ) : (
                  <div className={`charts-grid ${isMulti ? 'multi' : 'single'}`}>
                    {charts.map((series, idx) => (
                      <ChartCard
                        key={series.id}
                        series={series}
                        displayTitle={displayTitles[idx]}
                        defaultPie={wantsPie}
                        isMulti={isMulti}
                        sharedYMax={sharedYMax}
                      />
                    ))}
                  </div>
                )}
              </div>
            )}
          </div>
        )}
      </div>
    </div>
  );
}
