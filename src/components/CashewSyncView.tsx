import React, { useState, useEffect, useCallback } from 'react';
import {
  ArrowLeft,
  Mail,
  FileCode2,
  Send,
  RefreshCw,
  ChevronRight,
  CheckCircle2,
  Clock,
  AlertCircle,
  ExternalLink,
} from 'lucide-react';
import {
  fetchCategoryMapper,
  fetchAppConfig,
  saveAppConfigValue,
} from '../services/googleSheets';
import {
  syncGmailToMapper,
  buildCashewBatch,
  parsePointerTimestamp,
  formatReadablePointer,
  type CashewBatchPreview,
} from '../services/gmailSync';

interface CashewSyncViewProps {
  spreadsheetId: string;
  accessToken: string | null;
  appConfig: Record<string, string>;
  onOpenMapper: () => void;
  onBack: () => void;
  showToast?: (message: string, type?: 'success' | 'error') => void;
}

const formatPointerDisplay = (tsStr?: string): string => {
  const num = parsePointerTimestamp(tsStr);
  if (!num || num <= 0) return 'Not set';
  return new Date(num).toLocaleString(undefined, {
    month: 'short',
    day: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
  });
};

export const CashewSyncView: React.FC<CashewSyncViewProps> = ({
  spreadsheetId,
  accessToken,
  appConfig: initialConfig,
  onOpenMapper,
  onBack,
  showToast = (msg) => alert(msg),
}) => {
  const [config, setConfig] = useState<Record<string, string>>(initialConfig);
  const [mappedCount, setMappedCount] = useState<number>(0);
  const [inboxCount, setInboxCount] = useState<number>(0);
  const [isLoading, setIsLoading] = useState<boolean>(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [isSyncingMapper, setIsSyncingMapper] = useState<boolean>(false);
  const [isSyncingCashew, setIsSyncingCashew] = useState<boolean>(false);
  const [batchPreview, setBatchPreview] = useState<CashewBatchPreview | null>(null);

  const loadDashboardData = useCallback(
    async (refreshConfig = false) => {
      if (!spreadsheetId || !accessToken) {
        setLoadError(
          !accessToken
            ? 'Sign in with Google to load your sync status.'
            : 'Configure your Google Spreadsheet ID in Hub.'
        );
        return;
      }

      setIsLoading(true);
      setLoadError(null);
      try {
        const hasInitialConfig = Object.keys(initialConfig).length > 0;
        const [mapperData, latestConfig] = await Promise.all([
          fetchCategoryMapper(spreadsheetId, accessToken),
          refreshConfig || !hasInitialConfig
            ? fetchAppConfig(spreadsheetId, accessToken).catch(() => initialConfig)
            : Promise.resolve(initialConfig),
        ]);

        let mapped = 0;
        let inbox = 0;
        Object.values(mapperData).forEach((entry) => {
          if (entry.is_indexed) mapped++;
          else inbox++;
        });

        setMappedCount(mapped);
        setInboxCount(inbox);
        setConfig(latestConfig);
      } catch (err: any) {
        setLoadError(err.message || 'Failed to load sync dashboard.');
      } finally {
        setIsLoading(false);
      }
    },
    [spreadsheetId, accessToken, initialConfig]
  );

  useEffect(() => {
    loadDashboardData(false);
  }, [loadDashboardData]);

  const handleSyncGmailToMapper = async () => {
    if (!spreadsheetId || !accessToken) return;
    setIsSyncingMapper(true);
    try {
      const result = await syncGmailToMapper(
        spreadsheetId,
        accessToken,
        config
      );
      const readableTs = formatReadablePointer(result.newLastTs);
      setConfig((prev) => ({ ...prev, mapper_last_ts: readableTs }));
      await loadDashboardData(true);

      if (result.parsedTransactions === 0) {
        showToast('No new transactions found for Category Mapper.', 'success');
      } else {
        showToast(
          `Synced ${result.parsedTransactions} txns (${result.newVendorsAdded} new in Inbox)!`,
          'success'
        );
      }
    } catch (err: any) {
      console.error('Gmail -> Mapper sync failed:', err);
      showToast(err.message || 'Failed to sync Gmail to CategoryMapper.', 'error');
    } finally {
      setIsSyncingMapper(false);
    }
  };

  const handlePrepareCashewBatch = async () => {
    if (!spreadsheetId || !accessToken) return;
    setIsSyncingCashew(true);
    try {
      const preview = await buildCashewBatch(
        spreadsheetId,
        accessToken,
        config
      );
      setBatchPreview(preview);

      if (preview.batchCount === 0 || !preview.url) {
        if (preview.batchLastTs > parsePointerTimestamp(config.cashew_last_ts)) {
          const readableTs = formatReadablePointer(preview.batchLastTs);
          await saveAppConfigValue(spreadsheetId, 'cashew_last_ts', readableTs, accessToken);
          setConfig((prev) => ({ ...prev, cashew_last_ts: readableTs }));
        }
        showToast('All transactions already synced to Cashew!', 'success');
      } else {
        showToast(
          `Ready: ${preview.batchCount} txns (${preview.charLength} chars). Tap Send to Cashew!`,
          'success'
        );
      }
    } catch (err: any) {
      console.error('Cashew sync failed:', err);
      showToast(err.message || 'Failed to prepare Cashew batch.', 'error');
    } finally {
      setIsSyncingCashew(false);
    }
  };

  const handleMarkBatchSent = async () => {
    if (!spreadsheetId || !accessToken || !batchPreview) return;
    const readableTs = formatReadablePointer(batchPreview.batchLastTs);
    setBatchPreview(null);
    setConfig((prev) => ({ ...prev, cashew_last_ts: readableTs }));
    try {
      await saveAppConfigValue(spreadsheetId, 'cashew_last_ts', readableTs, accessToken);
    } catch (err: any) {
      console.error('Failed to update cashew_last_ts:', err);
      showToast(err.message || 'Failed to save cashew_last_ts.', 'error');
    }
  };

  return (
    <div className="space-y-4 sm:space-y-5 pb-28 animate-in fade-in duration-200 text-slate-100 font-sans">
      {/* Top Header */}
      <div className="bg-slate-900 border border-slate-800 rounded-2xl p-4 shadow-lg flex items-center justify-between gap-3">
        <div className="flex items-center space-x-3 min-w-0">
          <button
            type="button"
            onClick={onBack}
            className="p-2 -ml-1 text-slate-400 hover:text-white hover:bg-slate-800 rounded-xl transition-all cursor-pointer shrink-0"
            title="Back to Hub"
          >
            <ArrowLeft className="w-5 h-5" />
          </button>
          <div className="w-10 h-10 rounded-xl bg-indigo-500/10 border border-indigo-500/20 flex items-center justify-center shrink-0">
            <RefreshCw className="w-5 h-5 text-indigo-400" />
          </div>
          <div className="min-w-0">
            <h2 className="text-base sm:text-lg font-bold text-white tracking-tight truncate">
              Cashew Sync
            </h2>
            <p className="text-xs text-slate-400 truncate">
              {config.gmail_label || 'Gmail & Vendor Sync'}
            </p>
          </div>
        </div>

        <button
          type="button"
          onClick={() => loadDashboardData(true)}
          disabled={isLoading}
          title="Refresh status"
          className="p-2 text-slate-400 hover:text-white bg-slate-800/80 hover:bg-slate-700 border border-slate-700/80 rounded-xl transition-all cursor-pointer active:scale-95 disabled:opacity-50 shrink-0"
        >
          <RefreshCw className={`w-4 h-4 ${isLoading ? 'animate-spin' : ''}`} />
        </button>
      </div>

      {loadError && (
        <div className="bg-rose-950/40 border border-rose-500/30 rounded-2xl p-4 flex items-start space-x-3 text-xs text-rose-200">
          <AlertCircle className="w-4 h-4 text-rose-400 shrink-0 mt-0.5" />
          <span>{loadError}</span>
        </div>
      )}

      {/* 1. Sync Gmail -> CategoryMapper */}
      <div className="bg-slate-900 border border-slate-800 rounded-2xl p-4 shadow-md space-y-3">
        <div className="flex items-center justify-between gap-2">
          <div className="flex items-center space-x-2.5 min-w-0">
            <div className="w-9 h-9 rounded-xl bg-slate-800 border border-slate-700 flex items-center justify-center shrink-0 text-indigo-400">
              <Mail className="w-4.5 h-4.5" />
            </div>
            <h3 className="font-bold text-sm sm:text-base text-white truncate">
              Sync Gmail &amp; Mapper
            </h3>
          </div>

          <div className="flex items-center space-x-1.5 text-[11px] text-slate-300 bg-slate-950/70 border border-slate-800 px-2.5 py-1 rounded-lg shrink-0">
            <Clock className="w-3 h-3 text-indigo-400" />
            <span>{formatPointerDisplay(config.mapper_last_ts)}</span>
          </div>
        </div>

        <button
          type="button"
          onClick={handleSyncGmailToMapper}
          disabled={isSyncingMapper || !!loadError}
          className="w-full py-2.5 px-4 bg-indigo-600 hover:bg-indigo-500 disabled:bg-slate-800 disabled:text-slate-500 text-white text-xs sm:text-sm font-bold rounded-xl shadow-md shadow-indigo-600/20 transition-all cursor-pointer active:scale-[0.99] flex items-center justify-center space-x-2"
        >
          <RefreshCw className={`w-4 h-4 ${isSyncingMapper ? 'animate-spin' : ''}`} />
          <span>{isSyncingMapper ? 'Syncing...' : 'Sync Mapper'}</span>
        </button>
      </div>

      {/* 2. Open Category Mapper Editor */}
      <div
        onClick={onOpenMapper}
        className="bg-slate-900 border border-slate-800 hover:border-indigo-500/50 rounded-2xl p-4 shadow-md transition-all cursor-pointer group active:scale-[0.99] flex items-center justify-between gap-3"
      >
        <div className="flex items-center space-x-2.5 min-w-0">
          <div className="w-9 h-9 rounded-xl bg-slate-800 border border-slate-700 group-hover:bg-indigo-600 group-hover:border-indigo-500 flex items-center justify-center shrink-0 text-indigo-400 group-hover:text-white transition-all">
            <FileCode2 className="w-4.5 h-4.5" />
          </div>
          <div className="min-w-0 space-y-1">
            <h3 className="font-bold text-sm sm:text-base text-white group-hover:text-indigo-300 transition-colors truncate">
              Category Mapper
            </h3>
            <div className="flex items-center gap-1.5">
              <span className="px-2 py-0.5 rounded-md bg-slate-800 border border-slate-700 text-[11px] font-bold text-slate-200">
                {mappedCount} Mapped
              </span>
              <span
                className={`px-2 py-0.5 rounded-md border text-[11px] font-bold ${
                  inboxCount > 0
                    ? 'bg-indigo-500/15 border-indigo-500/30 text-indigo-300'
                    : 'bg-slate-800 border-slate-700 text-slate-400'
                }`}
              >
                {inboxCount} Inbox
              </span>
            </div>
          </div>
        </div>

        <ChevronRight className="w-5 h-5 text-slate-500 group-hover:text-indigo-300 transition-colors shrink-0" />
      </div>

      {/* 3. Push Pending Transactions to Cashew */}
      <div className="bg-slate-900 border border-slate-800 rounded-2xl p-4 shadow-md space-y-3">
        <div className="flex items-center justify-between gap-2">
          <div className="flex items-center space-x-2.5 min-w-0">
            <div className="w-9 h-9 rounded-xl bg-slate-800 border border-slate-700 flex items-center justify-center shrink-0 text-emerald-400">
              <Send className="w-4.5 h-4.5" />
            </div>
            <h3 className="font-bold text-sm sm:text-base text-white truncate">
              Sync to Cashew
            </h3>
          </div>

          <div className="flex items-center space-x-1.5 text-[11px] text-slate-300 bg-slate-950/70 border border-slate-800 px-2.5 py-1 rounded-lg shrink-0">
            <CheckCircle2 className="w-3 h-3 text-emerald-400" />
            <span>{formatPointerDisplay(config.cashew_last_ts)}</span>
          </div>
        </div>

        {batchPreview && batchPreview.batchCount > 0 && batchPreview.url ? (
          <div className="space-y-2">
            <div className="px-3 py-1.5 rounded-xl bg-emerald-500/10 border border-emerald-500/30 text-xs font-semibold text-emerald-300 flex items-center justify-between">
              <span>
                {batchPreview.batchCount} txns ready ({batchPreview.charLength} chars)
              </span>
              {batchPreview.remainingCount > 0 && (
                <span className="text-amber-300">{batchPreview.remainingCount} more after</span>
              )}
            </div>
            <a
              href={batchPreview.url}
              target="_blank"
              rel="noopener noreferrer"
              onClick={handleMarkBatchSent}
              className="w-full py-2.5 px-4 bg-emerald-600 hover:bg-emerald-500 text-white text-xs sm:text-sm font-bold rounded-xl shadow-md shadow-emerald-600/20 transition-all cursor-pointer active:scale-[0.99] flex items-center justify-center space-x-2"
            >
              <ExternalLink className="w-4 h-4" />
              <span>Send {batchPreview.batchCount} to Cashew</span>
            </a>
          </div>
        ) : (
          <button
            type="button"
            onClick={handlePrepareCashewBatch}
            disabled={isSyncingCashew || !!loadError}
            className="w-full py-2.5 px-4 bg-emerald-600 hover:bg-emerald-500 disabled:bg-slate-800 disabled:text-slate-500 text-white text-xs sm:text-sm font-bold rounded-xl shadow-md shadow-emerald-600/20 transition-all cursor-pointer active:scale-[0.99] flex items-center justify-center space-x-2"
          >
            <Send className="w-4 h-4" />
            <span>{isSyncingCashew ? 'Preparing...' : 'Sync to Cashew'}</span>
          </button>
        )}
      </div>
    </div>
  );
};
