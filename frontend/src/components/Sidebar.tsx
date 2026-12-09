import { useMemo, useState } from 'react';
import {
  Star,
  Upload,
  RotateCcw,
  History,
  Home,
  CreditCard,
  ArrowLeftRight,
  BarChart3,
  Repeat,
  TrendingUp,
  LineChart,
} from 'lucide-react';
import type { BackendConnectionState, HealthResponse } from '../types';
import { formatDateDMY } from '../utils/format';
import './Sidebar.css';

type TimelineMode = 'month' | 'year' | 'mom' | 'all';

const MONTHS = [
  'January',
  'February',
  'March',
  'April',
  'May',
  'June',
  'July',
  'August',
  'September',
  'October',
  'November',
  'December',
];

const SHORT_MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

interface SidebarProps {
  onPromptClick: (query: string) => void;
  disabled: boolean;
  health: HealthResponse | null;
  healthError: string | null;
  connectionState: BackendConnectionState;
  onOpenUpload: () => void;
  onOpenHistory: () => void;
  historyCount: number;
  onResetDataset: () => void;
  isResetting: boolean;
}

export default function Sidebar({
  onPromptClick,
  disabled,
  health,
  healthError,
  connectionState,
  onOpenUpload,
  onOpenHistory,
  historyCount,
  onResetDataset,
  isResetting,
}: SidebarProps) {
  const isOnline = connectionState === 'online';
  const statusLabel =
    connectionState === 'online'
      ? 'ONLINE'
      : connectionState === 'waking'
        ? 'WAKING UP...'
        : 'OFFLINE';

  const availableYears = useMemo(() => {
    const years = new Set<string>(['2024', '2025', '2026']);
    const minY = health?.date_range?.min?.slice(0, 4);
    const maxY = health?.date_range?.max?.slice(0, 4);
    if (minY && /^\d{4}$/.test(minY)) years.add(minY);
    if (maxY && /^\d{4}$/.test(maxY)) years.add(maxY);
    return Array.from(years).sort();
  }, [health?.date_range]);

  const datasetDefaultYear = health?.date_range?.min?.slice(0, 4);
  const [timelineMode, setTimelineMode] = useState<TimelineMode>('month');
  const [selectedYear, setSelectedYear] = useState<string>('2024');
  const [selectedMonthIdx, setSelectedMonthIdx] = useState<number>(0);
  const [compareMonthIdx, setCompareMonthIdx] = useState<number>(1);
  const [lastDatasetKey, setLastDatasetKey] = useState<string>('');

  const currentDatasetKey = `${health?.dataset_id || 'demo'}:${health?.date_range?.min || ''}`;
  if (datasetDefaultYear && currentDatasetKey !== lastDatasetKey && /^\d{4}$/.test(datasetDefaultYear)) {
    setLastDatasetKey(currentDatasetKey);
    setSelectedYear(datasetDefaultYear);
    const minMonthNum = parseInt(health?.date_range?.min?.slice(5, 7) || '1', 10);
    if (minMonthNum >= 1 && minMonthNum <= 12) {
      setSelectedMonthIdx(minMonthNum - 1);
      setCompareMonthIdx(minMonthNum < 12 ? minMonthNum : 0);
    }
  }

  const prompts = useMemo(() => {
    const mName = MONTHS[selectedMonthIdx];
    const mShort = SHORT_MONTHS[selectedMonthIdx];
    const cShort = SHORT_MONTHS[compareMonthIdx];

    const rentQuery =
      timelineMode === 'month'
        ? `What was my rent in ${mName} ${selectedYear}?`
        : timelineMode === 'year'
          ? `What was my rent for ${selectedYear}?`
          : timelineMode === 'mom'
            ? `Show my month-to-month rent spending from ${mShort} to ${cShort} ${selectedYear}`
            : 'What was my total rent spending across all dates?';

    const merchantQuery =
      timelineMode === 'month'
        ? `Show my Swiggy spending in ${mName} ${selectedYear}`
        : timelineMode === 'year'
          ? `Show my total Swiggy spending in ${selectedYear}`
          : timelineMode === 'mom'
            ? `Show my month-to-month Swiggy spending in ${selectedYear}`
            : 'Show my total Swiggy spending';

    const compareQuery =
      timelineMode === 'month'
        ? `Break down my spending by category in ${mName} ${selectedYear}`
        : timelineMode === 'year'
          ? `Show my month-to-month spending breakdown for ${selectedYear}`
          : timelineMode === 'mom'
            ? `Compare my spending in ${mShort} vs ${cShort} ${selectedYear}`
            : 'Show my month-to-month spending breakdown across all dates';

    const topCatsQuery =
      timelineMode === 'month'
        ? `What are my top 5 expense categories in ${mName} ${selectedYear}?`
        : timelineMode === 'year'
          ? `What are my top 5 expense categories in ${selectedYear}?`
          : timelineMode === 'mom'
            ? `Compare my top expense categories from ${mShort} to ${cShort} ${selectedYear}`
            : 'What are my top 5 expense categories?';

    const basePrompts = [
      { label: 'RENT ANALYSIS', query: rentQuery, Icon: Home },
      { label: 'MERCHANT SPEND', query: merchantQuery, Icon: CreditCard },
      { label: 'PERIOD / M-O-M', query: compareQuery, Icon: ArrowLeftRight },
      { label: 'TOP CATEGORIES', query: topCatsQuery, Icon: BarChart3 },
      { label: 'SUBSCRIPTIONS', query: 'Which recurring subscriptions do I have?', Icon: Repeat },
      {
        label: 'SPEND FORECAST',
        query:
          timelineMode === 'all'
            ? 'Predict my spending for next year based on historical trends and inflation.'
            : `Predict my spending for ${parseInt(selectedYear, 10) + 1} based on ${selectedYear} trends and inflation.`,
        Icon: LineChart,
      },
      {
        label: 'PORTFOLIO REVIEW',
        query: 'Show me my complete portfolio performance with all holdings.',
        Icon: TrendingUp,
      },
    ];

    if (health?.source_files && health.source_files.length >= 2) {
      return [
        {
          label: 'COMPARE FILES',
          query: `Compare spending and category breakdown between ${health.source_files[0]} and ${health.source_files[1]}`,
          Icon: ArrowLeftRight,
        },
        ...basePrompts,
      ];
    }
    return basePrompts;
  }, [timelineMode, selectedYear, selectedMonthIdx, compareMonthIdx, health?.source_files]);

  return (
    <aside className="sidebar" id="sidebar-panel">
      <header className="sidebar-header">
        <h1 className="sidebar-logo">
          TARA.AI <Star className="logo-star" size={24} fill="none" strokeWidth={2} />
        </h1>
        <p className="sidebar-subtitle">FINANCE INTELLIGENCE TERMINAL</p>
      </header>

      <div className="health-monitor" id="health-monitor">
        <div className={`health-pill ${connectionState}`}>
          <span className="health-dot" aria-hidden="true" />
          <span className="health-label">{statusLabel}</span>
        </div>

        {!isOnline && healthError && (
          <p className="health-error-note" title={healthError}>
            {healthError}
          </p>
        )}

        {isOnline && health?.tables && (
          <div className="health-stats">
            <div className="stat-row">
              <span className="stat-key">TXN</span>
              <span className="stat-val">{health.tables.transactions.toLocaleString()}</span>
            </div>
            <div className="stat-row">
              <span className="stat-key">FUNDS</span>
              <span className="stat-val">{health.tables.funds.toLocaleString()}</span>
            </div>
            <div className="stat-row">
              <span className="stat-key">NAV</span>
              <span className="stat-val">{health.tables.nav_points.toLocaleString()}</span>
            </div>
            <div className="stat-row">
              <span className="stat-key">HOLD</span>
              <span className="stat-val">{health.tables.holdings.toLocaleString()}</span>
            </div>
          </div>
        )}
      </div>

      <div className="dataset-controls">
        <p className="section-label">
          DATASET · {health?.is_custom ? `CUSTOM (${health.source_name})` : `DEMO (${health?.source_name || 'sample_a'})`}
        </p>
        <div className="dataset-buttons">
          <button
            className="dataset-btn primary"
            onClick={onOpenUpload}
            disabled={disabled}
            id="open-upload-modal"
          >
            <Upload size={12} /> IMPORT EXCEL / PDF / TXT
          </button>
          <button
            className="dataset-btn secondary"
            onClick={onOpenHistory}
            id="open-history-sidebar"
          >
            <History size={12} /> HISTORY ({historyCount})
          </button>
          {health?.is_custom && (
            <button
              className="dataset-btn secondary"
              onClick={onResetDataset}
              disabled={disabled || isResetting}
              id="reset-demo-dataset"
            >
              <RotateCcw size={12} /> {isResetting ? 'RESETTING...' : 'RESET TO DEMO'}
            </button>
          )}
        </div>
      </div>

      <div className="sidebar-divider" />

      <div className="timeline-controls" id="timeline-controls">
        <div className="timeline-header-row">
          <p className="section-label">TIMELINE</p>
          {health?.date_range?.min && health?.date_range?.max && (
            <span className="timeline-range-tag">
              {formatDateDMY(health.date_range.min)} → {formatDateDMY(health.date_range.max)}
            </span>
          )}
        </div>
        <div className="timeline-mode-tabs">
          {(
            [
              ['month', 'MONTH'],
              ['year', 'YEAR'],
              ['mom', 'M / M'],
              ['all', 'ALL'],
            ] as const
          ).map(([mode, label]) => (
            <button
              key={mode}
              type="button"
              className={`timeline-mode-btn ${timelineMode === mode ? 'active' : ''}`}
              onClick={() => setTimelineMode(mode)}
            >
              {label}
            </button>
          ))}
        </div>

        {timelineMode !== 'all' && (
          <div className="timeline-selects">
            <select
              className="timeline-select"
              value={selectedYear}
              onChange={(e) => setSelectedYear(e.target.value)}
              aria-label="Select year"
            >
              {availableYears.map((yr) => (
                <option key={yr} value={yr}>
                  {yr}
                </option>
              ))}
            </select>

            {(timelineMode === 'month' || timelineMode === 'mom') && (
              <select
                className="timeline-select"
                value={selectedMonthIdx}
                onChange={(e) => setSelectedMonthIdx(Number(e.target.value))}
                aria-label="Select month"
              >
                {SHORT_MONTHS.map((m, idx) => (
                  <option key={m} value={idx}>
                    {m.toUpperCase()}
                  </option>
                ))}
              </select>
            )}

            {timelineMode === 'mom' && (
              <select
                className="timeline-select"
                value={compareMonthIdx}
                onChange={(e) => setCompareMonthIdx(Number(e.target.value))}
                aria-label="Select comparison month"
              >
                {SHORT_MONTHS.map((m, idx) => (
                  <option key={m} value={idx}>
                    VS {m.toUpperCase()}
                  </option>
                ))}
              </select>
            )}
          </div>
        )}
      </div>

      <div className="quick-actions">
        <p className="section-label">QUICK ACTIONS</p>
        <div className="prompt-cards">
          {prompts.map(({ label, query, Icon }) => (
            <button
              key={label}
              className="prompt-card"
              onClick={() => onPromptClick(query)}
              disabled={disabled}
              id={`prompt-${label.toLowerCase().replace(/[^a-z0-9]+/g, '-')}`}
            >
              <span className="prompt-icon">
                <Icon size={15} strokeWidth={1.75} />
              </span>
              <div className="prompt-text">
                <span className="prompt-label">{label}</span>
                <span className="prompt-query">{query}</span>
              </div>
            </button>
          ))}
        </div>
      </div>

      <footer className="sidebar-footer">
        <div className="footer-line" />
        <p className="footer-text">v2.0.0 — CLOUD TERMINAL</p>
        <p className="footer-text sub">
          {health?.llm
            ? `${health.llm.provider.toUpperCase()} · ${health.llm.model}`
            : 'MASTRA SDK + NEON POSTGRES'}
        </p>
      </footer>
    </aside>
  );
}
