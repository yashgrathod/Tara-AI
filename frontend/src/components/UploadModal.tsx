import { useState, useRef, type DragEvent, type ChangeEvent } from 'react';
import { Upload, FileText, X, Check, ArrowLeft, ArrowRight } from 'lucide-react';
import type { ParsedUploadPreview } from '../types';
import { apiUrl, buildApiHeaders, setActiveDatasetId } from '../utils/api';
import './UploadModal.css';

interface UploadModalProps {
  isOpen: boolean;
  onClose: () => void;
  onDatasetConfirmed: (sourceName: string, txCount: number) => void;
}

type InputTab = 'file' | 'text';

export default function UploadModal({
  isOpen,
  onClose,
  onDatasetConfirmed,
}: UploadModalProps) {
  const [tab, setTab] = useState<InputTab>('file');
  const [selectedFile, setSelectedFile] = useState<File | null>(null);
  const [rawText, setRawText] = useState('');
  const [sourceLabel, setSourceLabel] = useState('pasted_transactions.txt');
  const [isDragging, setIsDragging] = useState(false);
  const [isParsing, setIsParsing] = useState(false);
  const [isConfirming, setIsConfirming] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [preview, setPreview] = useState<ParsedUploadPreview | null>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);

  if (!isOpen) return null;

  const resetModalState = () => {
    setSelectedFile(null);
    setRawText('');
    setPreview(null);
    setError(null);
    setIsParsing(false);
    setIsConfirming(false);
  };

  const handleClose = () => {
    resetModalState();
    onClose();
  };

  const handleFileChange = (e: ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0] || null;
    setSelectedFile(file);
    setError(null);
  };

  const handleDrop = (e: DragEvent<HTMLDivElement>) => {
    e.preventDefault();
    setIsDragging(false);
    const file = e.dataTransfer.files?.[0] || null;
    if (file) {
      setSelectedFile(file);
      setError(null);
    }
  };

  const handleAnalyze = async () => {
    setError(null);
    setIsParsing(true);
    try {
      let res: Response;
      if (tab === 'file') {
        if (!selectedFile) {
          throw new Error('Select an Excel (.xlsx/.xls), CSV, PDF, or text file first.');
        }
        const formData = new FormData();
        formData.append('file', selectedFile);
        res = await fetch(apiUrl('/upload/preview'), {
          method: 'POST',
          headers: buildApiHeaders(),
          body: formData,
        });
      } else {
        if (!rawText.trim()) {
          throw new Error('Paste bank SMS logs, receipts, or expense notes to extract.');
        }
        res = await fetch(apiUrl('/upload/preview'), {
          method: 'POST',
          headers: buildApiHeaders({ 'Content-Type': 'application/json' }),
          body: JSON.stringify({
            text: rawText,
            sourceName: sourceLabel.trim() || 'pasted_notes.txt',
          }),
        });
      }

      const data = await res.json().catch(() => null);
      if (!res.ok) {
        throw new Error(data?.error || `Upload preview failed (${res.status})`);
      }
      setPreview(data as ParsedUploadPreview);
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : 'Failed to parse file.');
    } finally {
      setIsParsing(false);
    }
  };

  const handleConfirm = async () => {
    if (!preview) return;
    setError(null);
    setIsConfirming(true);
    try {
      const res = await fetch(apiUrl('/upload/confirm'), {
        method: 'POST',
        headers: buildApiHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({
          source_name: preview.source_name,
          source_columns: preview.source_columns || [],
          transactions: preview.transactions,
          holdings: preview.holdings,
        }),
      });
      const data = await res.json().catch(() => null);
      if (!res.ok) {
        throw new Error(data?.error || `Failed to save dataset (${res.status})`);
      }
      if (data?.dataset_id) {
        setActiveDatasetId(data.dataset_id);
      }
      const source = preview.source_name;
      const count = preview.transaction_count;
      resetModalState();
      onDatasetConfirmed(source, count);
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : 'Failed to save dataset.');
    } finally {
      setIsConfirming(false);
    }
  };

  return (
    <div className="upload-modal-backdrop" onClick={handleClose}>
      <div className="upload-modal" onClick={(e) => e.stopPropagation()} role="dialog" aria-modal="true">
        <header className="upload-modal-header">
          <div>
            <p className="upload-modal-eyebrow">ISOLATED SESSION DATA</p>
            <h2 className="upload-modal-title">
              {preview ? 'PREVIEW & CONFIRM DATASET' : 'IMPORT FINANCIAL DATA'}
            </h2>
          </div>
          <button className="upload-close-btn" onClick={handleClose} aria-label="Close modal">
            <X size={16} />
          </button>
        </header>

        {!preview ? (
          <div className="upload-modal-body">
            <div className="upload-tabs">
              <button
                className={`upload-tab ${tab === 'file' ? 'active' : ''}`}
                onClick={() => {
                  setTab('file');
                  setError(null);
                }}
              >
                <Upload size={13} /> EXCEL / CSV / PDF / TXT
              </button>
              <button
                className={`upload-tab ${tab === 'text' ? 'active' : ''}`}
                onClick={() => {
                  setTab('text');
                  setError(null);
                }}
              >
                <FileText size={13} /> PASTE UNSTRUCTURED TEXT
              </button>
            </div>

            {tab === 'file' ? (
              <div
                className={`upload-dropzone ${isDragging ? 'dragging' : ''}`}
                onDragOver={(e) => {
                  e.preventDefault();
                  setIsDragging(true);
                }}
                onDragLeave={() => setIsDragging(false)}
                onDrop={handleDrop}
                onClick={() => fileInputRef.current?.click()}
              >
                <input
                  ref={fileInputRef}
                  type="file"
                  accept=".xlsx,.xls,.csv,.pdf,.txt,.md,.log"
                  onChange={handleFileChange}
                  hidden
                />
                <Upload size={24} strokeWidth={1.5} />
                <p className="dropzone-primary">
                  {selectedFile ? selectedFile.name : 'DROP FILE OR CLICK TO BROWSE'}
                </p>
                <p className="dropzone-secondary">
                  {selectedFile
                    ? `${(selectedFile.size / 1024).toFixed(1)} KB — ready to parse`
                    : 'Supports .xlsx, .xls, .csv (deterministic) and .pdf, .txt (AI-extracted)'}
                </p>
              </div>
            ) : (
              <div className="upload-text-pane">
                <label className="upload-field-label">
                  DATASET NAME
                  <input
                    type="text"
                    className="upload-text-input"
                    value={sourceLabel}
                    onChange={(e) => setSourceLabel(e.target.value)}
                    placeholder="e.g. march_upi_notes.txt"
                  />
                </label>
                <label className="upload-field-label">
                  RAW BANK / UPI / RECEIPT TEXT
                  <textarea
                    className="upload-textarea"
                    rows={7}
                    value={rawText}
                    onChange={(e) => setRawText(e.target.value)}
                    placeholder="Paste bank SMS alerts, messy statement text, or expense notes here..."
                  />
                </label>
              </div>
            )}

            {error && <div className="upload-error-box">{error}</div>}

            <div className="upload-modal-actions">
              <button className="upload-btn-secondary" onClick={handleClose} disabled={isParsing}>
                CANCEL
              </button>
              <button className="upload-btn-primary" onClick={handleAnalyze} disabled={isParsing}>
                {isParsing ? 'PARSING...' : (<>ANALYZE & PREVIEW <ArrowRight size={12} /></>)}
              </button>
            </div>
          </div>
        ) : (
          <div className="upload-modal-body">
            <div className="preview-metrics">
              <div className="preview-metric">
                <span className="metric-key">SOURCE</span>
                <span className="metric-val">{preview.source_name}</span>
              </div>
              <div className="preview-metric">
                <span className="metric-key">ROWS</span>
                <span className="metric-val">{preview.transaction_count.toLocaleString()}</span>
              </div>
              <div className="preview-metric">
                <span className="metric-key">GROSS SPEND</span>
                <span className="metric-val">{preview.summary.total_spend.toLocaleString()}</span>
              </div>
              <div className="preview-metric">
                <span className="metric-key">NET SPEND</span>
                <span className="metric-val">{preview.summary.net_spend.toLocaleString()}</span>
              </div>
            </div>

            {preview.warnings.length > 0 && (
              <div className="upload-warning-box">
                {preview.warnings.map((w, idx) => (
                  <p key={idx}>{w}</p>
                ))}
              </div>
            )}

            <div className="preview-categories">
              {Object.entries(preview.summary.categories).map(([cat, count]) => (
                <span key={cat} className="preview-cat-chip">
                  {cat.toUpperCase()} ({count})
                </span>
              ))}
            </div>

            <div className="preview-table-wrap">
              <table className="preview-table">
                <thead>
                  <tr>
                    <th>DATE</th>
                    <th>MERCHANT</th>
                    <th>CATEGORY</th>
                    <th className="num">AMOUNT</th>
                  </tr>
                </thead>
                <tbody>
                  {preview.preview_rows.map((row) => (
                    <tr key={row.id}>
                      <td>{row.date}</td>
                      <td>{row.merchant}</td>
                      <td>{row.category}</td>
                      <td className="num">
                        {row.amount.toFixed(2)} {row.currency}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>

            {error && <div className="upload-error-box">{error}</div>}

            <div className="upload-modal-actions">
              <button
                className="upload-btn-secondary"
                onClick={() => setPreview(null)}
                disabled={isConfirming}
              >
                <ArrowLeft size={12} /> BACK
              </button>
              <button
                className="upload-btn-primary"
                onClick={handleConfirm}
                disabled={isConfirming}
              >
                <Check size={13} /> {isConfirming ? 'SAVING...' : 'CONFIRM & LOAD DATASET'}
              </button>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
