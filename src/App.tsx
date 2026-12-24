import { useState, useEffect, useRef, useCallback } from 'react';
import { Header } from './components/Header';
import { DateSelector } from './components/DateSelector';
import { TagSelector } from './components/TagSelector';
import { LogForm } from './components/LogForm';
import { LogHistory } from './components/LogHistory';
import { DocsView } from './components/DocsView';
import { TagsView } from './components/TagsView';
import { YearVisualsView } from './components/YearVisualsView';
import { CategoryMapperView } from './components/CategoryMapperView';
import { CashewSyncView } from './components/CashewSyncView';
import { ErrorModal } from './components/ErrorModal';
import type { AppConfig, LogEntry, Tag } from './types';
import { extractSpreadsheetId } from './utils/urlParser';
import { getLocalDateString } from './utils/dateUtils';
import {
  initGoogleAuth,
  requestGoogleLogin,
  getStoredAccessToken,
  logoutGoogle,
  fetchGoogleUserProfile,
} from './services/googleAuth';
import type { GoogleUserProfile } from './services/googleAuth';
import {
  fetchTags,
  fetchLogEntries,
  updateLogEntry,
  appendTagToMaster,
  updateAllTagsInMaster,
  fetchAppConfig,
  clearSheetsSessionCache,
  ConventionError,
} from './services/googleSheets';
import { Calendar, History, BookOpen, AlertTriangle } from 'lucide-react';

import { FloatingAiButton } from './components/FloatingAiButton';
import { DailyQuote } from './components/DailyQuote';

type TabType = 'log' | 'history' | 'docs' | 'tags' | 'visuals' | 'mapper' | 'cashew-sync';

const TAB_HASH_MAP: Record<TabType, string> = {
  log: '#/',
  history: '#/timeline',
  docs: '#/hub',
  tags: '#/tags',
  visuals: '#/visuals',
  mapper: '#/mapper',
  'cashew-sync': '#/cashew-sync',
};

const getTabFromHash = (): TabType => {
  const hash = window.location.hash.toLowerCase();
  if (!hash || hash === '#' || hash === '#/') return 'log';
  if (hash.startsWith('#/timeline') || hash.includes('history')) return 'history';
  if (hash.startsWith('#/tags') || hash.includes('tag')) return 'tags';
  if (hash.startsWith('#/visuals') || hash.includes('visual')) return 'visuals';
  if (hash.startsWith('#/cashew-sync')) return 'cashew-sync';
  if (hash.startsWith('#/mapper') || hash.includes('mapper')) return 'mapper';
  if (hash.startsWith('#/hub') || hash.includes('guide') || hash.includes('doc') || hash.includes('setting')) return 'docs';
  return 'log';
};

const HARDCODED_CLIENT_ID = '695101244362-8pt7gjspk7g10m3ep59o6mohsgk916tv.apps.googleusercontent.com';

const getInitialSpreadsheetId = (): string => {
  const stored = localStorage.getItem('life_logger_sheet_id');
  if (stored) return extractSpreadsheetId(stored);
  const envVal = import.meta.env.VITE_GOOGLE_SPREADSHEET_ID;
  if (envVal) return extractSpreadsheetId(envVal);
  return '';
};

const getInitialYear = (): string => {
  const stored = localStorage.getItem('life_logger_sheet_year');
  if (stored) {
    const match = stored.match(/\d{4}/);
    if (match) return match[0];
  }
  return new Date().getFullYear().toString();
};

const initialYear = getInitialYear();

const DEFAULT_CONFIG: AppConfig = {
  spreadsheetId: getInitialSpreadsheetId(),
  clientId: HARDCODED_CLIENT_ID,
  sheetYear: `LifeLogger_${initialYear}`,
  tagMasterSheet: 'TagsMaster',
};

export default function App() {
  const [config, setConfig] = useState<AppConfig>(DEFAULT_CONFIG);
  const [selectedYear, setSelectedYear] = useState<string>(initialYear);
  const [geminiApiKey, setGeminiApiKey] = useState<string>(
    localStorage.getItem('life_logger_gemini_api_key') || ''
  );
  const [accessToken, setAccessToken] = useState<string | null>(getStoredAccessToken());
  const [activeTab, setActiveTab] = useState<TabType>(getTabFromHash());

  // Sync tab → URL hash
  const navigateToTab = useCallback((tab: TabType) => {
    setActiveTab(tab);
    const targetHash = TAB_HASH_MAP[tab];
    if (window.location.hash !== targetHash) {
      window.location.hash = targetHash;
    }
  }, []);

  // Listen for browser Back/Forward hash changes
  useEffect(() => {
    const onHashChange = () => setActiveTab(getTabFromHash());
    window.addEventListener('hashchange', onHashChange);
    return () => window.removeEventListener('hashchange', onHashChange);
  }, []);

  // Touch swipe to change day on Daily Log
  const touchStartRef = useRef<{ x: number; y: number } | null>(null);

  const handleTouchStart = useCallback((e: React.TouchEvent) => {
    touchStartRef.current = { x: e.touches[0].clientX, y: e.touches[0].clientY };
  }, []);

  const handleSwipeDay = useCallback((direction: -1 | 1) => {
    setSelectedDate((prev) => {
      const parts = prev.split('-');
      const d = new Date(parseInt(parts[0], 10), parseInt(parts[1], 10) - 1, parseInt(parts[2], 10));
      d.setDate(d.getDate() + direction);
      // Clamp within the active year
      const yr = parseInt(selectedYear, 10);
      const minDate = new Date(yr, 0, 1);
      const maxDate = new Date(yr, 11, 31);
      if (d < minDate) return prev;
      if (d > maxDate) return prev;
      return getLocalDateString(d);
    });
  }, [selectedYear]);

  const handleTouchEnd = useCallback((e: React.TouchEvent) => {
    if (!touchStartRef.current) return;
    const deltaX = e.changedTouches[0].clientX - touchStartRef.current.x;
    const deltaY = e.changedTouches[0].clientY - touchStartRef.current.y;
    touchStartRef.current = null;
    // Only count horizontal swipes > 60px that are clearly horizontal
    if (Math.abs(deltaX) > 60 && Math.abs(deltaX) > Math.abs(deltaY) * 1.5) {
      if (deltaX < 0) {
        // Swiped left → next day
        handleSwipeDay(1);
      } else {
        // Swiped right → previous day
        handleSwipeDay(-1);
      }
    }
  }, [handleSwipeDay]);

  const [selectedDate, setSelectedDate] = useState<string>(getLocalDateString());
  const [selectedTags, setSelectedTags] = useState<string[]>([]);
  const [description, setDescription] = useState<string>('');
  const [userName, setUserName] = useState<string>(
    localStorage.getItem('life_logger_user_name') || ''
  );
  const [userProfile, setUserProfile] = useState<GoogleUserProfile | null>(() => {
    try {
      const stored = localStorage.getItem('life_logger_user_profile');
      return stored ? JSON.parse(stored) : null;
    } catch {
      return null;
    }
  });

  const [tags, setTags] = useState<Tag[]>([]);
  const [logs, setLogs] = useState<LogEntry[]>([]);
  const [appConfig, setAppConfig] = useState<Record<string, string>>({});
  const [isLoading, setIsLoading] = useState<boolean>(false);
  const [isSaving, setIsSaving] = useState<boolean>(false);
  const [toast, setToast] = useState<{ message: string; type: 'success' | 'error' } | null>(null);
  const [isTagModalOpen, setIsTagModalOpen] = useState(false);

  // Unified Error Modal State
  const [errorModal, setErrorModal] = useState<{
    title: string;
    message: string;
    details?: string;
  } | null>(null);

  const showToast = (message: string, type: 'success' | 'error' = 'success') => {
    setToast({ message, type });
    setTimeout(() => setToast(null), 3000);
  };

  const handleLoginClick = () => {
    requestGoogleLogin(HARDCODED_CLIENT_ID, (token) => {
      setAccessToken(token);
      showToast('Authenticated with Google!');
    });
  };

  // Save config changes
  const handleSaveConfig = (newConfig: AppConfig, apiKey?: string) => {
    const cleanId = extractSpreadsheetId(newConfig.spreadsheetId);
    const updatedConfig = { ...newConfig, spreadsheetId: cleanId, clientId: HARDCODED_CLIENT_ID };
    setConfig(updatedConfig);
    localStorage.setItem('life_logger_sheet_id', cleanId);
    localStorage.setItem('life_logger_client_id', HARDCODED_CLIENT_ID);
    if (apiKey !== undefined) {
      setGeminiApiKey(apiKey);
      localStorage.setItem('life_logger_gemini_api_key', apiKey);
    }
    showToast('Configuration updated!');
  };

  const handleYearChange = (newYear: string) => {
    setSelectedYear(newYear);
    const newSheetYear = `LifeLogger_${newYear}`;
    const updatedConfig = { ...config, sheetYear: newSheetYear };
    setConfig(updatedConfig);
    localStorage.setItem('life_logger_sheet_year', newSheetYear);

    const parts = selectedDate.split('-');
    if (parts[0] !== newYear) {
      setSelectedDate(`${newYear}-${parts[1] || '01'}-${parts[2] || '01'}`);
    }
    showToast(`Switched to ${newYear} sheet!`);
  };

  // Initialize Google Auth GIS Client on mount
  useEffect(() => {
    initGoogleAuth(HARDCODED_CLIENT_ID, (token) => {
      setAccessToken(token);
      showToast('Authenticated with Google!');
    });
  }, []);

  useEffect(() => {
    if (accessToken) {
      fetchGoogleUserProfile(accessToken).then((profile) => {
        if (profile) {
          setUserProfile(profile);
          if (profile.given_name || profile.name) {
            setUserName(profile.given_name || profile.name || '');
          }
        }
      });
    } else {
      setUserProfile(null);
    }
  }, [accessToken]);

  // Load live tags and logs when authenticated
  const loadSheetData = async () => {
    if (!accessToken || !config.spreadsheetId) return;
    setIsLoading(true);
    setErrorModal(null);
    try {
      const [fetchedTags, fetchedLogs, fetchedAppConfig] = await Promise.all([
        fetchTags(config.spreadsheetId, accessToken),
        fetchLogEntries(config.spreadsheetId, config.sheetYear, accessToken),
        fetchAppConfig(config.spreadsheetId, accessToken).catch(() => ({})),
      ]);
      setTags(fetchedTags);
      setLogs(fetchedLogs);
      setAppConfig(fetchedAppConfig);
    } catch (error: any) {
      console.error('Data load error:', error);
      if (error instanceof ConventionError) {
        setErrorModal({
          title: 'Workspace Convention Error',
          message: error.message,
          details: error.details,
        });
      } else {
        const errMsg = error?.message || '';
        // If 401 Unauthorized or invalid token, trigger automatic seamless token refresh
        if (errMsg.includes('401') || errMsg.includes('Request had invalid authentication credentials') || errMsg.includes('UNAUTHENTICATED')) {
          console.warn('Authentication token expired or rejected by Google. Initiating auto-refresh...');
          requestGoogleLogin(HARDCODED_CLIENT_ID, (freshToken) => {
            setAccessToken(freshToken);
            showToast('Re-authenticated with Google!');
          });
          return;
        }

        setErrorModal({
          title: 'Google Sheet Sync Failed',
          message: error.message || 'Unable to read data from Google Sheet. Verify your Spreadsheet URL/ID.',
          details: 'Ensure your sheet URL is valid and your Google account has access to the sheet.',
        });
      }
    } finally {
      setIsLoading(false);
    }
  };

  useEffect(() => {
    if (accessToken && config.spreadsheetId) {
      loadSheetData();
    }
  }, [accessToken, config.spreadsheetId, config.sheetYear]);

  // Whenever selected date changes, find and prefill existing log entry
  useEffect(() => {
    const existing = logs.find((l) => l.date === selectedDate);
    if (existing) {
      setSelectedTags(existing.activities || []);
      setDescription(existing.description || '');
    } else {
      setSelectedTags([]);
      setDescription('');
    }
  }, [selectedDate, logs]);

  const handleToggleTag = (tagName: string) => {
    setSelectedTags((prev) =>
      prev.includes(tagName)
        ? prev.filter((t) => t !== tagName)
        : [...prev, tagName]
    );
  };

  const handleAddCustomTag = async (newTag: Tag) => {
    setTags((prev) => [...prev, newTag]);
    if (accessToken && config.spreadsheetId) {
      try {
        await appendTagToMaster(config.spreadsheetId, newTag, accessToken);
        showToast(`Added #${newTag.name} to Tag Master sheet!`);
      } catch (error) {
        console.error('Failed to sync new tag to Tag Master:', error);
      }
    }
  };

  const handleUpdateTag = async (oldName: string, updatedTag: Tag) => {
    const updatedList = tags.map((t) => (t.name === oldName ? updatedTag : t));
    setTags(updatedList);
    if (accessToken && config.spreadsheetId) {
      try {
        await updateAllTagsInMaster(config.spreadsheetId, updatedList, accessToken);
        showToast(`Updated #${updatedTag.name} in TagsMaster!`);
      } catch (error) {
        console.error('Failed to update tag in TagsMaster:', error);
      }
    }
  };

  const handleDeleteTag = async (tagName: string) => {
    const updatedList = tags.filter((t) => t.name !== tagName);
    setTags(updatedList);
    if (accessToken && config.spreadsheetId) {
      try {
        await updateAllTagsInMaster(config.spreadsheetId, updatedList, accessToken);
        showToast(`Deleted #${tagName} from TagsMaster!`);
      } catch (error) {
        console.error('Failed to delete tag from TagsMaster:', error);
      }
    }
  };

  const handleSaveLog = async () => {
    if (!accessToken) {
      showToast('Please click Google Login first!', 'error');
      handleLoginClick();
      return;
    }

    if (!config.spreadsheetId) {
      setErrorModal({
        title: 'Missing Spreadsheet URL',
        message: 'Please paste your Google Sheet URL in the Guide & Settings tab before saving logs.',
      });
      navigateToTab('docs');      return;
    }

    setIsSaving(true);
    try {
      const entryToSave: LogEntry = {
        date: selectedDate,
        activities: selectedTags,
        description,
      };

      await updateLogEntry(
        config.spreadsheetId,
        config.sheetYear,
        entryToSave,
        accessToken
      );

      setLogs((prev) => {
        const index = prev.findIndex((l) => l.date === selectedDate);
        if (index >= 0) {
          const updated = [...prev];
          updated[index] = { ...updated[index], ...entryToSave };
          return updated;
        } else {
          return [...prev, entryToSave];
        }
      });

      if ('vibrate' in navigator) {
        navigator.vibrate(50);
      }

      showToast(`Saved log for ${selectedDate}!`);
    } catch (error: any) {
      console.error('Save error:', error);
      setErrorModal({
        title: 'Save Failed',
        message: error.message || 'Failed to save log entry to Google Sheet.',
      });
    } finally {
      setIsSaving(false);
    }
  };

  const handleSelectHistoryEntry = (entry: LogEntry) => {
    setSelectedDate(entry.date);
    navigateToTab('log');
  };

  const savedEntry = logs.find((l) => l.date === selectedDate);
  const currentEntryHasData = Boolean(
    savedEntry &&
      (savedEntry.activities || []).length > 0 &&
      (savedEntry.description || '').trim().length > 0
  );

  return (
    <div className="min-h-screen bg-slate-950 text-slate-100 flex flex-col font-sans pb-32 overflow-x-hidden max-w-[100vw]">
      {/* Clean Ultra-Minimal Top Header */}
      <Header
        isAuthenticated={!!accessToken}
        onLogin={handleLoginClick}
        onLogout={() => {
          logoutGoogle();
          setAccessToken(null);
          showToast('Signed out of Google');
        }}
        onRefresh={loadSheetData}
        isSyncing={isLoading}
      />

      {/* Main Content Area */}
      <main className="flex-1 max-w-xl w-full mx-auto pt-24 p-4">
        {/* Banner if Google Spreadsheet URL missing */}
        {!config.spreadsheetId && (
          <div
            onClick={() => navigateToTab('docs')}
            className="bg-slate-900 border border-indigo-500/30 rounded-xl p-4 mb-4 text-xs text-slate-200 flex items-center space-x-3 cursor-pointer hover:border-indigo-500/50 hover:bg-slate-900/90 transition-all shadow-md active:scale-[0.99]"
          >
            <div className="w-9 h-9 rounded-lg bg-indigo-500/10 border border-indigo-500/20 flex items-center justify-center shrink-0">
              <AlertTriangle className="w-4.5 h-4.5 text-indigo-400" />
            </div>
            <div>
              <h3 className="text-sm font-bold text-white">Spreadsheet URL Required</h3>
              <p className="text-xs text-slate-400 font-medium mt-0.5">
                Tap here to open the <span className="text-indigo-400 font-semibold underline">Guide & Settings</span> tab and paste your Google Sheet URL.
              </p>
            </div>
          </div>
        )}

        {/* Tab 1: Daily Log Entry with Day Swipe Navigation */}
        {activeTab === 'log' && (
          <div
            className="animate-in fade-in duration-200 touch-pan-y"
            onTouchStart={handleTouchStart}
            onTouchEnd={handleTouchEnd}
          >
            <DateSelector
              selectedDate={selectedDate}
              userName={userName}
              selectedYear={selectedYear}
              onDateChange={setSelectedDate}
            />

            <LogForm
              selectedDate={selectedDate}
              description={description}
              selectedTags={selectedTags}
              availableTags={tags}
              onChangeDescription={setDescription}
              onToggleTag={handleToggleTag}
              onOpenTagModal={() => setIsTagModalOpen(true)}
              onSave={handleSaveLog}
              isSaving={isSaving}
              hasExistingData={currentEntryHasData}
            />

            <DailyQuote />

            {/* Tag Selector Modal Popup when triggered from LogForm header */}
            {isTagModalOpen && (
              <div className="fixed inset-0 z-50 bg-black/80 backdrop-blur-sm flex items-center justify-center p-4 animate-in fade-in duration-150">
                <div className="w-full max-w-md my-auto relative">
                  <button
                    onClick={() => setIsTagModalOpen(false)}
                    className="absolute -top-3 -right-3 z-10 w-8 h-8 rounded-full bg-slate-800 hover:bg-slate-700 text-white font-bold text-xs shadow-xl border border-slate-700 flex items-center justify-center cursor-pointer transition-transform active:scale-95"
                    title="Close Tag Selector"
                  >
                    ✕
                  </button>
                  <TagSelector
                    availableTags={tags}
                    selectedTags={selectedTags}
                    recentLogs={logs}
                    onToggleTag={handleToggleTag}
                  />
                </div>
              </div>
            )}
          </div>
        )}

        {/* Tab 2: History Feed */}
        {activeTab === 'history' && (
          <div className="fixed top-20 bottom-20 left-0 right-0 max-w-xl mx-auto px-4 flex flex-col overflow-hidden z-10 pt-2">
            <LogHistory
              entries={logs}
              availableTags={tags}
              selectedYear={selectedYear}
              onSelectEntry={handleSelectHistoryEntry}
            />
          </div>
        )}

        {/* Tab 3: App Hub & Settings (formerly Guide) */}
        {activeTab === 'docs' && (
          <DocsView
            config={config}
            geminiApiKey={geminiApiKey}
            selectedYear={selectedYear}
            userProfile={userProfile}
            onOpenTagManager={() => navigateToTab('tags')}
            onOpenVisuals={() => navigateToTab('visuals')}
            onOpenMapper={() => navigateToTab('cashew-sync')}
            onYearChange={handleYearChange}
            onSaveConfig={handleSaveConfig}
          />
        )}

        {/* Tab 4: TagsMaster Manager (Linked from Hub / Navigation) */}
        {activeTab === 'tags' && (
          <TagsView
            availableTags={tags}
            logs={logs}
            onAddCustomTag={handleAddCustomTag}
            onUpdateTag={handleUpdateTag}
            onDeleteTag={handleDeleteTag}
            onBack={() => navigateToTab('docs')}
          />
        )}

        {/* Tab 5: Year Visuals & Analytics (Linked from Hub / Navigation) */}
        {activeTab === 'visuals' && (
          <YearVisualsView
            logs={logs}
            availableTags={tags}
            selectedYear={selectedYear}
            onBack={() => navigateToTab('docs')}
          />
        )}

        {/* Tab 6: Cashew Sync Dashboard */}
        {activeTab === 'cashew-sync' && (
          <CashewSyncView
            spreadsheetId={config.spreadsheetId}
            accessToken={accessToken}
            appConfig={appConfig}
            onOpenMapper={() => navigateToTab('mapper')}
            onBack={() => navigateToTab('docs')}
            showToast={showToast}
          />
        )}

        {/* Tab 7: Category Mapper (Google Sheet Sync) */}
        {activeTab === 'mapper' && (
          <CategoryMapperView
            spreadsheetId={config.spreadsheetId}
            accessToken={accessToken}
            onBack={() => navigateToTab('cashew-sync')}
            showToast={showToast}
          />
        )}
      </main>

      {/* Floating AI Voice Log Assistant Button (Daily Log tab only) */}
      {activeTab === 'log' && (
        <FloatingAiButton
          availableTags={tags}
          accessToken={accessToken}
          geminiApiKey={geminiApiKey}
          aiSystemPrompt={appConfig.ai_system_prompt}
          geminiModel={appConfig.gemini_model}
          onPrefillLog={(aiTags, aiDescription) => {
            setSelectedTags(aiTags);
            setDescription(aiDescription);
          }}
          showToast={showToast}
        />
      )}

      {/* Native Mobile Rigid Bottom Navigation Bar (Matched h-20 height with Header) */}
      <nav className="fixed bottom-0 left-0 right-0 z-40 h-20 bg-slate-900/95 backdrop-blur-lg border-t border-slate-800 px-3 shadow-2xl flex items-center">
        <div className="grid grid-cols-3 max-w-md mx-auto w-full items-center text-center gap-2 h-full py-2">
          <button
            onClick={() => navigateToTab('log')}
            className={`flex flex-col items-center justify-center py-2 rounded-2xl transition-all cursor-pointer ${
              activeTab === 'log'
                ? 'bg-indigo-500/15 border border-indigo-500/30 text-indigo-300 font-bold shadow-sm'
                : 'text-slate-400 hover:text-slate-200 hover:bg-slate-800/50'
            }`}
          >
            <Calendar className={`w-5 h-5 mb-1 ${activeTab === 'log' ? 'text-indigo-400' : ''}`} />
            <span className="text-xs font-semibold tracking-tight">Daily Log</span>
          </button>

          <button
            onClick={() => navigateToTab('history')}
            className={`flex flex-col items-center justify-center py-2 rounded-2xl transition-all cursor-pointer ${
              activeTab === 'history'
                ? 'bg-indigo-500/15 border border-indigo-500/30 text-indigo-300 font-bold shadow-sm'
                : 'text-slate-400 hover:text-slate-200 hover:bg-slate-800/50'
            }`}
          >
            <History className={`w-5 h-5 mb-1 ${activeTab === 'history' ? 'text-indigo-400' : ''}`} />
            <span className="text-xs font-semibold tracking-tight">Timeline</span>
          </button>

          <button
            onClick={() => navigateToTab('docs')}
            className={`flex flex-col items-center justify-center py-2 rounded-2xl transition-all cursor-pointer ${
              activeTab === 'docs' || activeTab === 'tags' || activeTab === 'visuals' || activeTab === 'mapper' || activeTab === 'cashew-sync'
                ? 'bg-indigo-500/15 border border-indigo-500/30 text-indigo-300 font-bold shadow-sm'
                : 'text-slate-400 hover:text-slate-200 hover:bg-slate-800/50'
            }`}
          >
            <BookOpen className={`w-5 h-5 mb-1 ${activeTab === 'docs' || activeTab === 'tags' || activeTab === 'visuals' || activeTab === 'mapper' || activeTab === 'cashew-sync' ? 'text-indigo-400' : ''}`} />
            <span className="text-xs font-semibold tracking-tight">Hub</span>
          </button>
        </div>
      </nav>

      {/* Reusable Error Modal (Unified Error Pop-up) */}
      {errorModal && (
        <ErrorModal
          title={errorModal.title}
          message={errorModal.message}
          details={errorModal.details}
          onClose={() => setErrorModal(null)}
          onOpenDocs={() => navigateToTab('docs')}
          onRetry={() => {
            clearSheetsSessionCache();
            loadSheetData();
          }}
        />
      )}

      {/* Floating Toast Notification (Restyled to Match Slate Theme) */}
      {toast && (
        <div className="fixed bottom-24 left-1/2 -translate-x-1/2 z-50 animate-in slide-in-from-bottom duration-200 max-w-[90vw]">
          <div
            className={`px-4 py-2.5 rounded-full text-xs font-semibold shadow-2xl border backdrop-blur-md whitespace-nowrap transition-all ${
              toast.type === 'error'
                ? 'bg-rose-950/90 border-rose-800 text-rose-200'
                : 'bg-slate-900/95 border-slate-800 text-slate-200 shadow-indigo-950/20'
            }`}
          >
            <span>{toast.message}</span>
          </div>
        </div>
      )}
    </div>
  );
}
