import { useState, useRef, type DragEvent, type ChangeEvent } from 'react';
import { Upload, FileText, X, Check, ArrowLeft, ArrowRight } from 'lucide-react';
import type { ParsedUploadPreview } from '../types';
import { apiUrl, buildApiHeaders, setActiveDatasetId } from '../utils/api';
import { formatDateDMY } from '../utils/format';
import './UploadModal.css';

interface UploadModalProps {
  isOpen: boolean;
  isCustomDataset: boolean;
  onClose: () => void;
  onDatasetConfirmed: (sourceName: string, txCount: number) => void;
}

type InputTab = 'file' | 'text';

const MAX_FILES = 2;

export default function UploadModal({
  isOpen,
  isCustomDataset,
  onClose,
  onDatasetConfirmed,
}: UploadModalProps) {
  const [tab, setTab] = useState<InputTab>('file');
  const [selectedFiles, setSelectedFiles] = useState<File[]>([]);
  const [rawText, setRawText] = useState('');
  const [sourceLabel, setSourceLabel] = useState('pasted_transactions.txt');
  const [confirmMode, setConfirmMode] = useState<'replace' | 'append'>('replace');
  const [isDragging, setIsDragging] = useState(false);
  const [isParsing, setIsParsing] = useState(false);
  const [isConfirming, setIsConfirming] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [preview, setPreview] = useState<ParsedUploadPreview | null>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);

  if (!isOpen) return null;

  const resetModalState = () => {
    setSelectedFiles([]);
    setRawText('');
    setPreview(null);
    setConfirmMode('replace');
    setError(null);
    setIsParsing(false);
    setIsConfirming(false);
  };

  const handleClose = () => {
    resetModalState();
    onClose();
  };

  const appendFiles = (incoming: FileList | null) => {
    if (!incoming || incoming.length === 0) return;
    const list = Array.from(incoming);
    setSelectedFiles((prev) => {
      const merged = [...prev];
      for (const file of list) {
        if (merged.length >= MAX_FILES) break;
        const exists = merged.some(
          (f) => f.name === file.name && f.size === file.size && f.lastModified === file.lastModified,
        );
        if (!exists) merged.push(file);
      }
      return merged.slice(0, MAX_FILES);
    });
    if (list.length + selectedFiles.length > MAX_FILES) {
      setError(`Maximum ${MAX_FILES} files allowed for comparison.`);
    } else {
      setError(null);
    }
  };

  const handleFileChange = (e: ChangeEvent<HTMLInputElement>) => {
    appendFiles(e.target.files);
    e.target.value = '';
  };

  const handleDrop = (e: DragEvent<HTMLDivElement>) => {
    e.preventDefault();
    setIsDragging(false);
    appendFiles(e.dataTransfer.files);
  };

  const removeFile = (index: number) => {
    setSelectedFiles((prev) => prev.filter((_, idx) => idx !== index));
    setError(null);
  };

  const handleAnalyze = async () => {
    setError(null);
    setIsParsing(true);
    try {
      let res: Response;
      if (tab === 'file') {
        if (selectedFiles.length === 0) {
          throw new Error('Select 1 or 2 Excel (.xlsx/.xls), CSV, PDF, or text files first.');
        }
        const formData = new FormData();
        if (selectedFiles.length === 1) {
          formData.append('file', selectedFiles[0]);
        } else {
          for (const file of selectedFiles) {
            formData.append('files', file);
          }
        }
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

      const rawTextBody = await res.text().catch(() => '');
      let data: (ParsedUploadPreview & { error?: string }) | null = null;
      try {
        data = rawTextBody ? JSON.parse(rawTextBody) : null;
      } catch {
        data = null;
      }
      if (!res.ok) {
        if (res.status === 500 && selectedFiles.length > 1 && !data?.error) {
          throw new Error(
            'Upload preview failed (500): Backend may need a redeploy to support 2-file uploads.',
          );
        }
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
          source_files: preview.files?.map((f) => f.name) || [preview.source_name],
          source_columns: preview.source_columns || [],
          transactions: preview.transactions,
          holdings: preview.holdings,
          mode: isCustomDataset ? confirmMode : 'replace',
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

  const hasMultiFiles = Boolean(preview?.files && preview.files.length > 1);

  return (
    <div className="upload-modal-backdrop" onClick={handleClose}>
      <div className="upload-modal" onClick={(e) => e.stopPropagation()} role="dialog" aria-modal="true">
        <header className="upload-modal-header">
          <div>
            <p className="upload-modal-eyebrow">ISOLATED SESSION DATA · UP TO 2 FILES</p>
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
                <Upload size={13} /> EXCEL / CSV / PDF / TXT (MAX 2)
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
              <>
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
                    multiple
                    accept=".xlsx,.xls,.csv,.pdf,.txt,.md,.log"
                    onChange={handleFileChange}
                    hidden
                  />
                  <Upload size={24} strokeWidth={1.5} />
                  <p className="dropzone-primary">
                    {selectedFiles.length === 0
                      ? 'DROP 1 OR 2 FILES OR CLICK TO BROWSE'
                      : selectedFiles.length === 1
                        ? 'ADD A 2ND FILE TO COMPARE (OPTIONAL)'
                        : '2 FILES SELECTED FOR COMPARISON'}
                  </p>
                  <p className="dropzone-secondary">
                    Supports .xlsx, .xls, .csv, .pdf, and .txt — upload two files together to compare spending
                  </p>
                </div>

                {selectedFiles.length > 0 && (
                  <div className="selected-files-list">
                    {selectedFiles.map((file, idx) => (
                      <div key={`${file.name}-${idx}`} className="selected-file-row">
                        <div className="selected-file-meta">
                          <span className="file-slot-tag">FILE {idx + 1}</span>
                          <span className="selected-file-name">{file.name}</span>
                          <span className="selected-file-size">
                            {(file.size / 1024).toFixed(1)} KB
                          </span>
                        </div>
                        <button
                          type="button"
                          className="selected-file-remove"
                          onClick={() => removeFile(idx)}
                          aria-label={`Remove ${file.name}`}
                        >
                          <X size={12} />
                        </button>
                      </div>
                    ))}
                  </div>
                )}
              </>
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

            {isCustomDataset && (
              <div className="upload-mode-bar" role="group" aria-label="Import mode">
                <span className="upload-mode-label">SAVE MODE</span>
                <div className="upload-mode-buttons">
                  <button
                    type="button"
                    className={`upload-mode-btn ${confirmMode === 'replace' ? 'active' : ''}`}
                    onClick={() => setConfirmMode('replace')}
                  >
                    REPLACE SESSION
                  </button>
                  <button
                    type="button"
                    className={`upload-mode-btn ${confirmMode === 'append' ? 'active' : ''}`}
                    onClick={() => setConfirmMode('append')}
                  >
                    APPEND TO DATASET
                  </button>
                </div>
              </div>
            )}

            <div className="upload-modal-actions">
              <button className="upload-btn-secondary" onClick={handleClose} disabled={isParsing}>
                CANCEL
              </button>
              <button className="upload-btn-primary" onClick={handleAnalyze} disabled={isParsing}>
                {isParsing ? 'ANALYZING & EXTRACTING...' : (<>ANALYZE & PREVIEW <ArrowRight size={12} /></>)}
              </button>
            </div>
          </div>
        ) : (
          <div className="upload-modal-body">
            <div className="preview-metrics">
              <div className="preview-metric">
                <span className="metric-key">SOURCE</span>
                <span className="metric-val" title={preview.source_name}>
                  {preview.source_name}
                </span>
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

            {hasMultiFiles && preview.files && (
              <div className="file-comparison-grid">
                {preview.files.map((f, idx) => (
                  <div key={`${f.name}-${idx}`} className="file-compare-card">
                    <div className="file-compare-head">
                      <span className="file-slot-tag">FILE {idx + 1}</span>
                      <span className="file-compare-name" title={f.name}>
                        {f.name}
                      </span>
                    </div>
                    <div className="file-compare-stats">
                      <span>{f.transaction_count} rows</span>
                      <span>Gross: {f.summary.total_spend.toLocaleString()}</span>
                      <span>Net: {f.summary.net_spend.toLocaleString()}</span>
                    </div>
                  </div>
                ))}
              </div>
            )}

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
                    {hasMultiFiles && <th>FILE</th>}
                    <th>DATE</th>
                    <th>MERCHANT</th>
                    <th>CATEGORY</th>
                    <th className="num">AMOUNT</th>
                  </tr>
                </thead>
                <tbody>
                  {preview.preview_rows.map((row) => (
                    <tr key={row.id}>
                      {hasMultiFiles && (
                        <td className="file-col" title={row.source_file}>
                          {row.source_file || preview.source_name}
                        </td>
                      )}
                      <td>{formatDateDMY(row.date)}</td>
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

            {isCustomDataset && (
              <div className="upload-mode-bar" role="group" aria-label="Import mode">
                <span className="upload-mode-label">SAVE MODE</span>
                <div className="upload-mode-buttons">
                  <button
                    type="button"
                    className={`upload-mode-btn ${confirmMode === 'replace' ? 'active' : ''}`}
                    onClick={() => setConfirmMode('replace')}
                  >
                    REPLACE SESSION
                  </button>
                  <button
                    type="button"
                    className={`upload-mode-btn ${confirmMode === 'append' ? 'active' : ''}`}
                    onClick={() => setConfirmMode('append')}
                  >
                    APPEND TO DATASET
                  </button>
                </div>
              </div>
            )}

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
