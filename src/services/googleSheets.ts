import type { LogEntry, Tag, CategoryMapperData } from '../types';

const BASE_URL = 'https://sheets.googleapis.com/v4/spreadsheets';

export class ConventionError extends Error {
  details?: string;
  constructor(message: string, details?: string) {
    super(message);
    this.name = 'ConventionError';
    this.details = details;
  }
}

// Generate random vibrant hex color for new custom tags added from app
export const generateRandomHexColor = (): string => {
  const letters = '0123456789ABCDEF';
  let color = '#';
  for (let i = 0; i < 6; i++) {
    color += letters[Math.floor(Math.random() * 16)];
  }
  return color;
};

// Validate tag name: single word, lowercase letters and hyphens only
export const isValidTagName = (name: string): boolean => {
  return /^[a-z]+(-[a-z]+)*$/.test(name.trim());
};

export const formatTagsString = (tags: string[]): string => {
  return tags
    .map((t) => t.trim().toLowerCase().replace(/\s+/g, '-'))
    .filter(Boolean)
    .join(', ');
};

export const parseTagsString = (tagsStr: string): string[] => {
  if (!tagsStr) return [];
  return tagsStr
    .split(',')
    .map((t) => t.trim().toLowerCase().replace(/\s+/g, '-'))
    .filter(Boolean);
};

const tabsCache = new Map<string, { titles: string[]; fetchedAt: number }>();
const validatedSheetsCache = new Set<string>();
const TABS_CACHE_TTL_MS = 5 * 60 * 1000;

export const clearSheetsSessionCache = () => {
  tabsCache.clear();
  validatedSheetsCache.clear();
};

// Fetch Workbook Metadata (cached in memory for 5 min to avoid redundant quota reads)
export const fetchWorkbookMetadata = async (
  spreadsheetId: string,
  token: string,
  forceRefresh = false
) => {
  const cached = tabsCache.get(spreadsheetId);
  if (!forceRefresh && cached && Date.now() - cached.fetchedAt < TABS_CACHE_TTL_MS) {
    return cached.titles;
  }

  const response = await fetch(`${BASE_URL}/${spreadsheetId}?fields=sheets.properties.title`, {
    headers: { Authorization: `Bearer ${token}` },
  });

  if (!response.ok) {
    const err = await response.json();
    throw new Error(err.error?.message || 'Failed to access Google Spreadsheet. Verify Spreadsheet ID.');
  }

  const data = await response.json();
  const titles: string[] = (data.sheets || []).map((s: any) => s.properties?.title || '');
  tabsCache.set(spreadsheetId, { titles, fetchedAt: Date.now() });
  return titles;
};

// Ensure Year Sheet exists (e.g. LifeLogger_2026). Row 1 MUST be [Date | Activities | Description]
export const ensureYearSheetExists = async (spreadsheetId: string, sheetYear: string, token: string) => {
  const existingTabs = await fetchWorkbookMetadata(spreadsheetId, token);

  if (!existingTabs.includes(sheetYear)) {
    const addSheetRes = await fetch(`${BASE_URL}/${spreadsheetId}:batchUpdate`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        requests: [
          {
            addSheet: {
              properties: { title: sheetYear },
            },
          },
        ],
      }),
    });

    if (!addSheetRes.ok) {
      const err = await addSheetRes.json();
      throw new Error(`Failed to auto-create sheet tab '${sheetYear}': ${err.error?.message || ''}`);
    }
    tabsCache.delete(spreadsheetId);

    const yearMatch = sheetYear.match(/\d{4}/);
    const year = yearMatch ? parseInt(yearMatch[0], 10) : new Date().getFullYear();

    const datesRows: string[][] = [['Date', 'Activities', 'Description']];
    const isLeapYear = (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
    const totalDays = isLeapYear ? 366 : 365;

    const startDate = new Date(year, 0, 1);
    for (let i = 0; i < totalDays; i++) {
      const current = new Date(startDate);
      current.setDate(startDate.getDate() + i);
      const yearStr = current.getFullYear();
      const monthStr = String(current.getMonth() + 1).padStart(2, '0');
      const dayStr = String(current.getDate()).padStart(2, '0');
      datesRows.push([`${yearStr}-${monthStr}-${dayStr}`, '', '']);
    }

    const range = encodeURIComponent(`'${sheetYear}'!A1:C${datesRows.length}`);
    await fetch(`${BASE_URL}/${spreadsheetId}/values/${range}?valueInputOption=USER_ENTERED`, {
      method: 'PUT',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ values: datesRows }),
    });
  }
};

// Validate Row 1 Headers and complete chronological date sequence in LifeLogger_YYYY
export const validateSheetHeaders = async (
  spreadsheetId: string,
  sheetYear: string,
  token: string,
  forceValidate = false
) => {
  const cacheKey = `${spreadsheetId}:${sheetYear}`;
  if (!forceValidate && validatedSheetsCache.has(cacheKey)) {
    return;
  }

  // Fetch Row 1 headers AND column A dates to verify complete calendar continuity
  const range = encodeURIComponent(`'${sheetYear}'!A1:C370`);
  const response = await fetch(`${BASE_URL}/${spreadsheetId}/values/${range}?valueRenderOption=UNFORMATTED_VALUE`, {
    headers: { Authorization: `Bearer ${token}` },
  });

  if (!response.ok) return;

  const data = await response.json();
  const allRows: any[][] = data.values || [];
  const headers = allRows[0] || [];

  const colA = String(headers[0] || '').trim();
  const colB = String(headers[1] || '').trim();
  const colC = String(headers[2] || '').trim();

  if (colA !== 'Date' || colB !== 'Activities' || colC !== 'Description') {
    throw new ConventionError(
      `Sheet '${sheetYear}' violates workspace conventions!`,
      `Row 1 headers MUST be exact strings: Date | Activities | Description. Found: [${headers.join(' | ') || 'Empty'}]. Please fix Row 1 or delete sheet tab.`
    );
  }

  // Validate complete chronological date sequence from Jan 1 to Dec 31
  const yearMatch = sheetYear.match(/\d{4}/);
  if (yearMatch) {
    const yr = parseInt(yearMatch[0], 10);
    const isLeap = (yr % 4 === 0 && yr % 100 !== 0) || yr % 400 === 0;
    const expectedDays = isLeap ? 366 : 365;

    // Check if total data rows match the calendar days
    const dateRows = allRows.slice(1); // skip header row
    if (dateRows.length < expectedDays) {
      throw new ConventionError(
        `Incomplete dates in '${sheetYear}'!`,
        `Expected ${expectedDays} calendar days for ${yr}, but found only ${dateRows.length} rows. Please verify all dates from ${yr}-01-01 to ${yr}-12-31 are present.`
      );
    }

    const startDate = new Date(yr, 0, 1);
    for (let i = 0; i < expectedDays; i++) {
      const cur = new Date(startDate);
      cur.setDate(startDate.getDate() + i);
      const expectedY = cur.getFullYear();
      const expectedM = String(cur.getMonth() + 1).padStart(2, '0');
      const expectedD = String(cur.getDate()).padStart(2, '0');
      const expectedDateStr = `${expectedY}-${expectedM}-${expectedD}`;

      const actualRow = dateRows[i];
      const actualRawDate = actualRow && actualRow[0] ? String(actualRow[0]).trim() : '';
      const actualNormalized = normalizeDateString(actualRawDate);

      if (actualNormalized !== expectedDateStr) {
        throw new ConventionError(
          `Date sequence error in '${sheetYear}' at Row ${i + 2}!`,
          `Expected date '${expectedDateStr}', but found '${actualRawDate || 'Empty'}'. All rows must be in exact chronological order without missing or swapped dates.`
        );
      }
    }
  }

  validatedSheetsCache.add(cacheKey);
};

// FETCH LIVE TAGS FROM GOOGLE SHEETS 'TagsMaster' TAB DIRECTLY (No headers - Reads A1:C200)
export const fetchTags = async (spreadsheetId: string, token: string): Promise<Tag[]> => {
  try {
    const range = encodeURIComponent("'TagsMaster'!A1:C200");
    const response = await fetch(`${BASE_URL}/${spreadsheetId}/values/${range}`, {
      headers: { Authorization: `Bearer ${token}` },
    });

    if (!response.ok) {
      console.warn('TagsMaster tab not found or unreadable.');
      return [];
    }

    const data = await response.json();
    const rows = data.values || [];

    const parsedTags: Tag[] = rows
      .map((row: any[]) => {
        const name = (row[0] || '').trim().toLowerCase().replace(/\s+/g, '-');
        let rawColor = (row[1] || '').trim();
        if (rawColor && !rawColor.startsWith('#')) {
          rawColor = `#${rawColor}`;
        }
        const color = rawColor || '#8B5CF6';
        const description = (row[2] || '').trim();

        return { name, color: color === '#' ? '#8B5CF6' : color, description };
      })
      .filter((tag: Tag) => tag.name.length > 0);

    return parsedTags;
  } catch (error) {
    console.error('Error fetching live tags from TagsMaster:', error);
    return [];
  }
};

// Append a new custom tag directly to 'TagsMaster' sheet in Google Sheets
export const appendTagToMaster = async (spreadsheetId: string, tag: Tag, token: string): Promise<void> => {
  try {
    const range = encodeURIComponent("'TagsMaster'!A:C");
    const body = {
      values: [[tag.name, tag.color, tag.description || '']],
    };

    const response = await fetch(`${BASE_URL}/${spreadsheetId}/values/${range}:append?valueInputOption=USER_ENTERED`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(body),
    });

    if (!response.ok) {
      const err = await response.json();
      throw new Error(err.error?.message || 'Failed to append new tag to TagsMaster');
    }
  } catch (error) {
    console.error('Error appending tag to TagsMaster:', error);
    throw error;
  }
};

// Overwrite / Update the entire TagsMaster sheet with the updated list of tags
export const updateAllTagsInMaster = async (spreadsheetId: string, tags: Tag[], token: string): Promise<void> => {
  try {
    const range = encodeURIComponent("'TagsMaster'!A1:C200");
    // Clear existing tags
    await fetch(`${BASE_URL}/${spreadsheetId}/values/${range}:clear`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
      },
    });

    if (tags.length === 0) return;

    const body = {
      values: tags.map((t) => [t.name, t.color, t.description || '']),
    };

    const updateRange = encodeURIComponent(`'TagsMaster'!A1:C${tags.length}`);
    const response = await fetch(`${BASE_URL}/${spreadsheetId}/values/${updateRange}?valueInputOption=USER_ENTERED`, {
      method: 'PUT',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(body),
    });

    if (!response.ok) {
      const err = await response.json();
      throw new Error(err.error?.message || 'Failed to update TagsMaster');
    }
  } catch (error) {
    console.error('Error updating TagsMaster:', error);
    throw error;
  }
};

// Normalize date string to YYYY-MM-DD from any formula output, serial number, or date format
export const normalizeDateString = (input: any): string => {
  if (input === null || input === undefined) return '';
  const str = String(input).trim();
  if (!str) return '';

  // 1. Serial Date Number (e.g. 46023 - Google Sheets days since 1899-12-30)
  if (/^\d{5}(\.\d+)?$/.test(str)) {
    const serial = parseFloat(str);
    const utcDays = serial - 25569;
    const date = new Date(utcDays * 86400 * 1000);
    if (!isNaN(date.getTime())) {
      const y = date.getUTCFullYear();
      const m = String(date.getUTCMonth() + 1).padStart(2, '0');
      const d = String(date.getUTCDate()).padStart(2, '0');
      return `${y}-${m}-${d}`;
    }
  }

  // 2. YYYY-MM-DD or YYYY/MM/DD or YYYY.MM.DD
  const ymdMatch = str.match(/^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})/);
  if (ymdMatch) {
    const y = ymdMatch[1];
    const m = ymdMatch[2].padStart(2, '0');
    const d = ymdMatch[3].padStart(2, '0');
    return `${y}-${m}-${d}`;
  }

  // 3. D/M/YYYY or DD/MM/YYYY (or M/D/YYYY if second part > 12)
  const dmyMatch = str.match(/^(\d{1,2})[-/.](\d{1,2})[-/.](\d{4})/);
  if (dmyMatch) {
    const p1 = parseInt(dmyMatch[1], 10);
    const p2 = parseInt(dmyMatch[2], 10);
    const y = dmyMatch[3];

    let day = p1;
    let month = p2;
    if (p2 > 12 && p1 <= 12) {
      month = p1;
      day = p2;
    }
    const m = String(month).padStart(2, '0');
    const d = String(day).padStart(2, '0');
    return `${y}-${m}-${d}`;
  }

  // 4. Fallback: Standard Date parsing (e.g., "Jan 1, 2026")
  const parsed = new Date(str);
  if (!isNaN(parsed.getTime())) {
    const y = parsed.getFullYear();
    const m = String(parsed.getMonth() + 1).padStart(2, '0');
    const d = String(parsed.getDate()).padStart(2, '0');
    return `${y}-${m}-${d}`;
  }

  return str;
};

// Fetch Log Entries from current year sheet (e.g. LifeLogger_2026)
export const fetchLogEntries = async (spreadsheetId: string, sheetYear: string, token: string): Promise<LogEntry[]> => {
  try {
    await ensureYearSheetExists(spreadsheetId, sheetYear, token);
    await validateSheetHeaders(spreadsheetId, sheetYear, token);

    const range = encodeURIComponent(`'${sheetYear}'!A2:C370`);
    const response = await fetch(`${BASE_URL}/${spreadsheetId}/values/${range}?valueRenderOption=UNFORMATTED_VALUE`, {
      headers: { Authorization: `Bearer ${token}` },
    });

    if (!response.ok) {
      const err = await response.json();
      throw new Error(err.error?.message || `Failed to fetch logs from sheet ${sheetYear}`);
    }

    const data = await response.json();
    const rows = data.values || [];

    const entries: LogEntry[] = [];

    rows.forEach((row: any[], index: number) => {
      const rawDate = row[0] ? String(row[0]).trim() : '';
      if (!rawDate) return;

      const normalized = normalizeDateString(rawDate);
      const activitiesStr = row[1] ? String(row[1]).trim() : '';
      const description = row[2] ? String(row[2]).trim() : '';

      entries.push({
        date: normalized,
        activities: parseTagsString(activitiesStr),
        description,
        rowIndex: index + 2,
      });
    });

    return entries;
  } catch (error) {
    console.error('Error fetching log entries:', error);
    throw error;
  }
};

// Update row for a specific date in LifeLogger_YYYY sheet
export const updateLogEntry = async (
  spreadsheetId: string,
  sheetYear: string,
  entry: LogEntry,
  token: string
): Promise<void> => {
  try {
    await ensureYearSheetExists(spreadsheetId, sheetYear, token);
    await validateSheetHeaders(spreadsheetId, sheetYear, token);

    const fetchRange = encodeURIComponent(`'${sheetYear}'!A2:C370`);
    const fetchRes = await fetch(`${BASE_URL}/${spreadsheetId}/values/${fetchRange}?valueRenderOption=UNFORMATTED_VALUE`, {
      headers: { Authorization: `Bearer ${token}` },
    });

    if (!fetchRes.ok) {
      const err = await fetchRes.json();
      throw new Error(err.error?.message || `Failed to fetch sheet ${sheetYear}`);
    }

    const data = await fetchRes.json();
    const rows: any[][] = data.values || [];

    const targetDate = normalizeDateString(entry.date);
    let rowIndex = -1;

    for (let i = 0; i < rows.length; i++) {
      const rawDate = rows[i][0] ? String(rows[i][0]).trim() : '';
      if (normalizeDateString(rawDate) === targetDate) {
        rowIndex = i + 2; // +2 because row A2 is index 0
        break;
      }
    }

    // If not found in existing rows, append at the end (rows.length + 2)
    if (rowIndex === -1) {
      rowIndex = rows.length + 2;
    }

    const updateRange = encodeURIComponent(`'${sheetYear}'!A${rowIndex}:C${rowIndex}`);
    const body = {
      values: [[entry.date, formatTagsString(entry.activities), entry.description]],
    };

    const response = await fetch(
      `${BASE_URL}/${spreadsheetId}/values/${updateRange}?valueInputOption=USER_ENTERED`,
      {
        method: 'PUT',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(body),
      }
    );

    if (!response.ok) {
      const err = await response.json();
      throw new Error(err.error?.message || 'Failed to update log entry in Google Sheet');
    }
  } catch (error) {
    console.error('Error updating log entry:', error);
    throw error;
  }
};

const CATEGORY_MAPPER_TAB = 'CategoryMapper';
const CATEGORY_MAPPER_HEADERS = [
  'vendor',
  'is_indexed',
  'category',
  'title',
  'description',
  'frequency',
  'last_seen',
];

const parseBooleanCell = (val: any): boolean => {
  if (typeof val === 'boolean') return val;
  const str = String(val ?? '').trim().toLowerCase();
  return str === 'true' || str === '1' || str === 'yes';
};

// Fetch CategoryMapper strictly from existing 'CategoryMapper' sheet tab (throws if missing)
export const fetchCategoryMapper = async (
  spreadsheetId: string,
  token: string
): Promise<CategoryMapperData> => {
  const range = encodeURIComponent(`'${CATEGORY_MAPPER_TAB}'!A1:G2000`);
  const response = await fetch(
    `${BASE_URL}/${spreadsheetId}/values/${range}?valueRenderOption=UNFORMATTED_VALUE`,
    {
      headers: { Authorization: `Bearer ${token}` },
    }
  );

  if (!response.ok) {
    const err = await response.json().catch(() => ({}));
    const msg = err.error?.message || '';
    if (response.status === 400 || msg.includes('Unable to parse range')) {
      throw new ConventionError(
        `Missing '${CATEGORY_MAPPER_TAB}' sheet tab!`,
        `Please create a tab named '${CATEGORY_MAPPER_TAB}' manually with Row 1 headers: ${CATEGORY_MAPPER_HEADERS.join(' | ')}`
      );
    }
    throw new Error(msg || `Failed to read '${CATEGORY_MAPPER_TAB}' sheet.`);
  }

  const data = await response.json();
  const rows: any[][] = data.values || [];
  const headers = (rows[0] || []).map((h: any) => String(h || '').trim());

  const headersMatch = CATEGORY_MAPPER_HEADERS.every(
    (expected, idx) => headers[idx] === expected
  );

  if (!headersMatch) {
    throw new ConventionError(
      `Invalid '${CATEGORY_MAPPER_TAB}' headers!`,
      `Row 1 MUST be exact: ${CATEGORY_MAPPER_HEADERS.join(' | ')}. Found: [${headers.join(' | ') || 'Empty'}].`
    );
  }

  const result: CategoryMapperData = {};
  for (let i = 1; i < rows.length; i++) {
    const row = rows[i];
    const vendor = String(row[0] || '').trim();
    if (!vendor) continue;

    const rawLastSeen = row[6];
    const lastSeen = normalizeDateString(rawLastSeen) || String(rawLastSeen || '').trim();

    result[vendor] = {
      is_indexed: parseBooleanCell(row[1]),
      category: String(row[2] || '').trim(),
      title: String(row[3] || '').trim(),
      description: String(row[4] || '').trim(),
      frequency: Number(row[5]) || 1,
      last_seen: lastSeen,
    };
  }

  return result;
};

// Save CategoryMapper back to existing 'CategoryMapper' sheet tab (throws if missing)
export const saveCategoryMapper = async (
  spreadsheetId: string,
  mapperData: CategoryMapperData,
  token: string
): Promise<void> => {
  const clearRange = encodeURIComponent(`'${CATEGORY_MAPPER_TAB}'!A2:G2000`);
  const clearRes = await fetch(`${BASE_URL}/${spreadsheetId}/values/${clearRange}:clear`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
    },
  });

  if (!clearRes.ok) {
    const err = await clearRes.json().catch(() => ({}));
    const msg = err.error?.message || '';
    if (clearRes.status === 400 || msg.includes('Unable to parse range')) {
      throw new ConventionError(
        `Missing '${CATEGORY_MAPPER_TAB}' sheet tab!`,
        `Please create a tab named '${CATEGORY_MAPPER_TAB}' manually with Row 1 headers: ${CATEGORY_MAPPER_HEADERS.join(' | ')}`
      );
    }
    throw new Error(msg || `Failed to clear '${CATEGORY_MAPPER_TAB}' rows.`);
  }

  const entries = Object.entries(mapperData);
  if (entries.length === 0) return;

  const values = entries.map(([vendor, m]) => [
    vendor,
    Boolean(m.is_indexed),
    m.category || '',
    m.title || '',
    m.description || '',
    Number(m.frequency) || 1,
    m.last_seen || '',
  ]);

  const updateRange = encodeURIComponent(`'${CATEGORY_MAPPER_TAB}'!A2:G${entries.length + 1}`);
  const updateRes = await fetch(
    `${BASE_URL}/${spreadsheetId}/values/${updateRange}?valueInputOption=RAW`,
    {
      method: 'PUT',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ values }),
    }
  );

  if (!updateRes.ok) {
    const err = await updateRes.json().catch(() => ({}));
    throw new Error(err.error?.message || `Failed to save '${CATEGORY_MAPPER_TAB}' sheet.`);
  }
};

const APP_CONFIG_TAB = 'AppConfig';
const APP_CONFIG_HEADERS = ['key', 'value'];

// Fetch AppConfig key-value pairs strictly from existing 'AppConfig' sheet tab
export const fetchAppConfig = async (
  spreadsheetId: string,
  token: string
): Promise<Record<string, string>> => {
  const range = encodeURIComponent(`'${APP_CONFIG_TAB}'!A1:B200`);
  const response = await fetch(
    `${BASE_URL}/${spreadsheetId}/values/${range}?valueRenderOption=UNFORMATTED_VALUE`,
    {
      headers: { Authorization: `Bearer ${token}` },
    }
  );

  if (!response.ok) {
    const err = await response.json().catch(() => ({}));
    const msg = err.error?.message || '';
    if (response.status === 400 || msg.includes('Unable to parse range')) {
      throw new ConventionError(
        `Missing '${APP_CONFIG_TAB}' sheet tab!`,
        `Please create a tab named '${APP_CONFIG_TAB}' manually with Row 1 headers: ${APP_CONFIG_HEADERS.join(' | ')}`
      );
    }
    throw new Error(msg || `Failed to read '${APP_CONFIG_TAB}' sheet.`);
  }

  const data = await response.json();
  const rows: any[][] = data.values || [];
  const headers = (rows[0] || []).map((h: any) => String(h || '').trim());

  if (headers[0] !== 'key' || headers[1] !== 'value') {
    throw new ConventionError(
      `Invalid '${APP_CONFIG_TAB}' headers!`,
      `Row 1 MUST be exact: key | value. Found: [${headers.join(' | ') || 'Empty'}].`
    );
  }

  const configMap: Record<string, string> = {};
  for (let i = 1; i < rows.length; i++) {
    const k = String(rows[i][0] || '').trim();
    if (!k) continue;
    configMap[k] = String(rows[i][1] ?? '');
  }
  return configMap;
};

// Update only the two sync pointer timestamps ('mapper_last_ts' | 'cashew_last_ts') in 'AppConfig'
export const saveAppConfigValue = async (
  spreadsheetId: string,
  key: 'mapper_last_ts' | 'cashew_last_ts',
  value: string,
  token: string
): Promise<void> => {
  const range = encodeURIComponent(`'${APP_CONFIG_TAB}'!A1:B200`);
  const response = await fetch(
    `${BASE_URL}/${spreadsheetId}/values/${range}?valueRenderOption=UNFORMATTED_VALUE`,
    {
      headers: { Authorization: `Bearer ${token}` },
    }
  );

  if (!response.ok) {
    const err = await response.json().catch(() => ({}));
    throw new Error(err.error?.message || `Failed to read '${APP_CONFIG_TAB}' sheet.`);
  }

  const data = await response.json();
  const rows: any[][] = data.values || [];

  let targetRow = -1;
  for (let i = 1; i < rows.length; i++) {
    if (String(rows[i][0] || '').trim() === key) {
      targetRow = i + 1;
      break;
    }
  }

  if (targetRow === -1) {
    throw new ConventionError(
      `Missing '${key}' in '${APP_CONFIG_TAB}' sheet!`,
      `Please add '${key}' manually to Column A in '${APP_CONFIG_TAB}'.`
    );
  }

  const updateRange = encodeURIComponent(`'${APP_CONFIG_TAB}'!B${targetRow}`);
  const updateRes = await fetch(
    `${BASE_URL}/${spreadsheetId}/values/${updateRange}?valueInputOption=RAW`,
    {
      method: 'PUT',
      keepalive: true,
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ values: [[value]] }),
    }
  );

  if (!updateRes.ok) {
    const err = await updateRes.json().catch(() => ({}));
    throw new Error(err.error?.message || `Failed to update '${key}' in '${APP_CONFIG_TAB}'.`);
  }
};
