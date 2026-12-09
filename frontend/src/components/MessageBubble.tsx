import { useState } from 'react';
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
  ResponsiveContainer,
} from 'recharts';
import type { ChatMessage } from '../types';
import './MessageBubble.css';

interface MessageBubbleProps {
  message: ChatMessage;
  precedingUserMessage?: string;
}

type ChartMode = 'bar' | 'pie';

interface ChartSeries {
  metricLabel: string;
  data: { name: string; value: number }[];
}

const PIE_COLORS = ['#000000', '#525252', '#8c8c8c', '#b8b8b8', '#333333', '#737373'];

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
  if (!cleaned || !/^-?\d+(\.\d+)?$/.test(cleaned)) return null;
  const val = parseFloat(cleaned);
  return Number.isFinite(val) ? val : null;
}

function extractTableSeries(lines: string[]): ChartSeries | null {
  const tableBlocks: string[][] = [];
  let current: string[] = [];

  for (const line of lines) {
    if (line.includes('|')) {
      current.push(line);
    } else if (current.length > 0) {
      tableBlocks.push(current);
      current = [];
    }
  }
  if (current.length > 0) tableBlocks.push(current);

  for (const block of tableBlocks) {
    const parsedRows = block
      .map((row) =>
        row
          .split('|')
          .map((c) => c.trim())
          .filter((_, idx, arr) => !(idx === 0 && arr[0] === '') && !(idx === arr.length - 1 && arr[arr.length - 1] === '')),
      )
      .filter((cells) => cells.length >= 2);

    if (parsedRows.length < 2) continue;

    const headerCells = parsedRows[0].map(cleanLabel);
    const hasSeparator = parsedRows[1].every((c) => /^[-:\s]+$/.test(c));
    const bodyRows = parsedRows.slice(hasSeparator ? 2 : 1).filter(
      (cells) => !cells.every((c) => /^[-:\s]+$/.test(c)),
    );
    if (bodyRows.length === 0) continue;

    // Pick the best numeric value column: prefer spend/amount/cost/value/return/currency over count/orders
    let chosenCol = -1;
    let bestScore = -1;

    for (let colIdx = 1; colIdx < headerCells.length; colIdx++) {
      const numericHits = bodyRows.filter((r) => parseNumericCell(r[colIdx] || '') !== null).length;
      if (numericHits === 0) continue;

      const hdr = headerCells[colIdx];
      let score = numericHits;
      if (/spend|amount|total|cost|value|return|profit|nav|₹|\$|€|£/i.test(hdr)) score += 100;
      if (/net/i.test(hdr)) score -= 5; // slightly prefer gross spend over net spend when both appear
      if (/order|count|txn|transactions|qty|units/i.test(hdr)) score -= 50;

      if (score > bestScore) {
        bestScore = score;
        chosenCol = colIdx;
      }
    }

    if (chosenCol === -1) continue;

    const data: { name: string; value: number }[] = [];
    for (const row of bodyRows) {
      const name = cleanLabel(row[0] || '');
      const val = parseNumericCell(row[chosenCol] || '');
      if (!name || isSummaryLabel(name) || val === null) continue;
      if (parseNumericCell(name) !== null) continue;
      data.push({ name, value: val });
    }

    if (data.length > 0) {
      return {
        metricLabel: headerCells[chosenCol] || 'Value',
        data,
      };
    }
  }

  return null;
}

function extractChartSeries(text: string): ChartSeries | null {
  const lines = text.split('\n');

  // Prefer structured Markdown tables over bullet summaries to avoid double-counting or mixing units
  const tableSeries = extractTableSeries(lines);
  if (tableSeries) return tableSeries;

  const data: { name: string; value: number }[] = [];
  for (const line of lines) {
    const listMatch = line.match(
      /^(?:-|\*|\d+\.)\s+([^:]+):\s*([$₹€£]?\s*-?[\d,]+(?:\.\d+)?%?)/,
    );
    if (listMatch) {
      const name = cleanLabel(listMatch[1]);
      const val = parseNumericCell(listMatch[2]);
      if (val !== null && name && !isSummaryLabel(name)) {
        data.push({ name, value: val });
      }
    }
  }

  return data.length > 0 ? { metricLabel: 'Value', data } : null;
}

export default function MessageBubble({ message, precedingUserMessage }: MessageBubbleProps) {
  const wantsPie = Boolean(
    precedingUserMessage && /\bpie\b/i.test(precedingUserMessage),
  );
  const [chartModeOverride, setChartModeOverride] = useState<ChartMode | null>(null);
  const [selectedIdx, setSelectedIdx] = useState<number | null>(null);

  const isUser = message.role === 'user';
  const isSystem = message.role === 'system';
  const isFailed = isSystem && message.content.startsWith('**Error:**');
  const displayContent = isUser ? message.content : stripEmojis(message.content);

  const chartSeries =
    !isUser && !isSystem && displayContent ? extractChartSeries(displayContent) : null;
  const chartData = chartSeries?.data ?? [];
  const metricLabel = chartSeries?.metricLabel ?? 'Value';
  const chartMode: ChartMode = chartModeOverride ?? (wantsPie ? 'pie' : 'bar');

  const totalSum = chartData.reduce((acc, d) => acc + Math.max(0, d.value), 0);
  const selectedPoint =
    selectedIdx !== null && chartData[selectedIdx] ? chartData[selectedIdx] : null;
  const selectedShare =
    selectedPoint && totalSum > 0
      ? ((Math.max(0, selectedPoint.value) / totalSum) * 100).toFixed(2)
      : null;

  return (
    <div
      className={`message-row ${isUser ? 'user' : ''} ${isSystem ? 'system' : ''} ${isFailed ? 'failed' : ''}`}
      id={`message-${message.id}`}
    >
      <div className="message-meta">
        <span className="message-role-tag">
          {isUser ? 'YOU' : isSystem ? 'SYS' : <Star size={10} strokeWidth={2} fill="none" className="spin-slow" style={{ display: 'block' }} />}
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
      <div className={`message-content ${isUser ? 'user-content' : 'assistant-content'}`}>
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
            {chartData.length > 0 && (
              <div className="chart-container">
                <div className="chart-status-bar">
                  {selectedPoint ? (
                    <div className="chart-selected-pill">
                      <span className="chart-selected-label">{selectedPoint.name.toUpperCase()}</span>
                      <span className="chart-selected-val">
                        {selectedPoint.value.toLocaleString(undefined, {
                          minimumFractionDigits: 2,
                          maximumFractionDigits: 2,
                        })}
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
                    <span className="chart-hint">
                      {metricLabel.toUpperCase()} · CLICK ANY {chartMode === 'pie' ? 'SLICE' : 'BAR'} TO INSPECT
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

                <div className="chart-plot">
                  <ResponsiveContainer width="100%" height="100%">
                    {chartMode === 'pie' ? (
                      <PieChart>
                        <Pie
                          data={chartData}
                          dataKey="value"
                          nameKey="name"
                          cx="50%"
                          cy="50%"
                          innerRadius={48}
                          outerRadius={92}
                          paddingAngle={2}
                          cursor="pointer"
                          label={({ name, percent }) =>
                            `${name} (${((percent ?? 0) * 100).toFixed(1)}%)`
                          }
                          onClick={(_sliceData, index) => {
                            if (typeof index === 'number') {
                              setSelectedIdx((prev) => (prev === index ? null : index));
                            }
                          }}
                        >
                          {chartData.map((entry, idx) => (
                            <Cell
                              key={`${entry.name}-${idx}`}
                              fill={
                                selectedIdx === idx
                                  ? '#2563eb'
                                  : PIE_COLORS[idx % PIE_COLORS.length]
                              }
                              stroke="#ffffff"
                              strokeWidth={2}
                            />
                          ))}
                        </Pie>
                        <Tooltip
                          formatter={(val) => [
                            Number(val).toLocaleString(undefined, {
                              minimumFractionDigits: 2,
                              maximumFractionDigits: 2,
                            }),
                            metricLabel,
                          ]}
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
                      <BarChart data={chartData} margin={{ top: 10, right: 10, left: 0, bottom: 25 }}>
                        <CartesianGrid strokeDasharray="3 3" vertical={false} stroke="#e5e5e5" />
                        <XAxis
                          dataKey="name"
                          axisLine={{ stroke: '#000000' }}
                          tickLine={{ stroke: '#000000' }}
                          tick={{ fill: '#000000', fontSize: 10, fontFamily: 'JetBrains Mono' }}
                          angle={-15}
                          textAnchor="end"
                        />
                        <YAxis
                          axisLine={{ stroke: '#000000' }}
                          tickLine={{ stroke: '#000000' }}
                          tick={{ fill: '#000000', fontSize: 10, fontFamily: 'JetBrains Mono' }}
                        />
                        <Tooltip
                          cursor={false}
                          formatter={(val) => [
                            Number(val).toLocaleString(undefined, {
                              minimumFractionDigits: 2,
                              maximumFractionDigits: 2,
                            }),
                            metricLabel,
                          ]}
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
            )}
          </div>
        )}
      </div>
    </div>
  );
}
