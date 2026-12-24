import type { CategoryMapperData } from '../types';
import {
  fetchCategoryMapper,
  saveCategoryMapper,
  saveAppConfigValue,
} from './googleSheets';

const GMAIL_API_BASE = 'https://gmail.googleapis.com/gmail/v1/users/me';
const CASHEW_APP_LINK_BASE = 'https://cashewapp.web.app/addTransaction?JSON=';

export interface ParserRule {
  type: 'debit' | 'credit';
  pattern: string;
  flags?: string;
  amountGroup: number;
  vendorGroup: number;
  dateGroup?: number;
}

export interface ParsedEmailTransaction {
  messageId: string;
  internalDateMs: number;
  amount: number; // negative for debit, positive for credit
  vendor: string;
  dateIso: string; // YYYY-MM-DDTHH:mm:ss
}

export interface GmailToMapperResult {
  totalEmailsChecked: number;
  parsedTransactions: number;
  newVendorsAdded: number;
  updatedVendors: number;
  newLastTs: number;
}

export interface CashewBatchPreview {
  totalPending: number;
  batchCount: number;
  remainingCount: number;
  batchLastTs: number;
  url: string;
  charLength: number;
}

const decodeBase64Url = (data: string): string => {
  const normalized = data.replace(/-/g, '+').replace(/_/g, '/');
  const padded = normalized + '='.repeat((4 - (normalized.length % 4)) % 4);
  const binary = atob(padded);
  const bytes = Uint8Array.from(binary, (c) => c.charCodeAt(0));
  return new TextDecoder().decode(bytes);
};

const stripHtml = (html: string): string => {
  return html
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/\s+/g, ' ')
    .trim();
};

const extractEmailBody = (payload: any): string => {
  if (!payload) return '';
  if (payload.body?.data) {
    const decoded = decodeBase64Url(payload.body.data);
    return payload.mimeType === 'text/html' ? stripHtml(decoded) : decoded;
  }
  if (Array.isArray(payload.parts)) {
    for (const part of payload.parts) {
      if (part.mimeType === 'text/plain' && part.body?.data) {
        return decodeBase64Url(part.body.data);
      }
    }
    for (const part of payload.parts) {
      const nested = extractEmailBody(part);
      if (nested) return nested;
    }
  }
  return '';
};

const formatLocalIsoDateTime = (ms: number): string => {
  const d = new Date(ms);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(
    d.getHours()
  )}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
};

const formatLocalDateOnly = (ms: number): string => {
  return formatLocalIsoDateTime(ms).slice(0, 10);
};

export const formatReadablePointer = (ms: number): string => {
  const d = new Date(ms);
  const pad = (n: number, len = 2) => String(n).padStart(len, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(
    d.getHours()
  )}:${pad(d.getMinutes())}:${pad(d.getSeconds())}.${pad(d.getMilliseconds(), 3)}`;
};

export const parsePointerTimestamp = (raw?: string): number => {
  if (!raw) return 0;
  const trimmed = String(raw).trim();
  if (!trimmed) return 0;
  const asNum = Number(trimmed);
  if (!isNaN(asNum)) {
    // Handle Google Sheets serial date-time if formatted as date in Sheets
    if (asNum > 0 && asNum < 100000) {
      return Math.round((asNum - 25569) * 86400 * 1000);
    }
    return asNum;
  }
  const normalized = trimmed.includes(' ') && !trimmed.includes('T')
    ? trimmed.replace(' ', 'T')
    : trimmed;
  const parsed = new Date(normalized).getTime();
  return isNaN(parsed) ? 0 : parsed;
};

const parseParserRules = (rawRulesJson?: string): ParserRule[] => {
  if (!rawRulesJson || !rawRulesJson.trim()) {
    throw new Error(
      'Missing "parser_rules" in AppConfig sheet. Add your JSON regex rules array to AppConfig.'
    );
  }
  const parsed = JSON.parse(rawRulesJson);
  if (!Array.isArray(parsed) || parsed.length === 0) {
    throw new Error('"parser_rules" in AppConfig must be a non-empty JSON array.');
  }
  return parsed;
};

const fetchLabeledMessagesAfter = async (
  labelName: string,
  afterTsMs: number,
  accessToken: string
): Promise<Array<{ id: string; internalDateMs: number; body: string }>> => {
  if (!labelName || !labelName.trim()) {
    throw new Error('Missing "gmail_label" in AppConfig sheet.');
  }

  const afterSec = Math.max(0, Math.floor(afterTsMs / 1000) - 10);
  const query = `label:"${labelName.trim()}" after:${afterSec}`;

  const messageIds: string[] = [];
  let pageToken: string | undefined = undefined;

  do {
    const params = new URLSearchParams({
      q: query,
      maxResults: '100',
    });
    if (pageToken) params.set('pageToken', pageToken);

    const listRes = await fetch(`${GMAIL_API_BASE}/messages?${params.toString()}`, {
      headers: { Authorization: `Bearer ${accessToken}` },
    });

    if (!listRes.ok) {
      const err = await listRes.json().catch(() => ({}));
      throw new Error(
        err.error?.message ||
          'Failed to list Gmail messages. Re-sign in if gmail.readonly permission was not granted yet.'
      );
    }

    const listData = await listRes.json();
    if (Array.isArray(listData.messages)) {
      listData.messages.forEach((m: any) => {
        if (m.id) messageIds.push(m.id);
      });
    }
    pageToken = listData.nextPageToken;
  } while (pageToken);

  const detailed: Array<{ id: string; internalDateMs: number; body: string }> = [];
  const CHUNK_SIZE = 10;
  for (let i = 0; i < messageIds.length; i += CHUNK_SIZE) {
    const chunk = messageIds.slice(i, i + CHUNK_SIZE);
    const results = await Promise.all(
      chunk.map(async (id) => {
        const msgRes = await fetch(`${GMAIL_API_BASE}/messages/${id}?format=full`, {
          headers: { Authorization: `Bearer ${accessToken}` },
        });
        if (!msgRes.ok) return null;

        const msg = await msgRes.json();
        const internalDateMs = Number(msg.internalDate) || 0;
        if (internalDateMs <= afterTsMs) return null;

        const body = extractEmailBody(msg.payload);
        return { id, internalDateMs, body };
      })
    );
    results.forEach((item) => {
      if (item) detailed.push(item);
    });
  }

  detailed.sort((a, b) => a.internalDateMs - b.internalDateMs);
  return detailed;
};

const parseMessageWithRules = (
  msg: { id: string; internalDateMs: number; body: string },
  rules: ParserRule[]
): ParsedEmailTransaction | null => {
  for (const rule of rules) {
    const regex = new RegExp(rule.pattern, rule.flags || 'is');
    const match = msg.body.match(regex);
    if (!match) continue;

    const rawAmount = (match[rule.amountGroup] || '').replace(/,/g, '').trim();
    const numericAmount = parseFloat(rawAmount);
    if (isNaN(numericAmount) || numericAmount <= 0) continue;

    const vendor = (match[rule.vendorGroup] || '').replace(/\s+/g, ' ').trim();
    if (!vendor) continue;

    let dateIso = formatLocalIsoDateTime(msg.internalDateMs);
    if (rule.dateGroup && match[rule.dateGroup]) {
      const parsedDate = new Date(match[rule.dateGroup].trim());
      if (!isNaN(parsedDate.getTime())) {
        dateIso = formatLocalIsoDateTime(parsedDate.getTime());
      }
    }

    return {
      messageId: msg.id,
      internalDateMs: msg.internalDateMs,
      amount: rule.type === 'debit' ? -Math.abs(numericAmount) : Math.abs(numericAmount),
      vendor,
      dateIso,
    };
  }
  return null;
};

// Step 1: Fetch Gmail alerts after mapper_last_ts, update CategoryMapper sheet & advance mapper_last_ts
export const syncGmailToMapper = async (
  spreadsheetId: string,
  accessToken: string,
  appConfig: Record<string, string>
): Promise<GmailToMapperResult> => {
  const rules = parseParserRules(appConfig.parser_rules);
  const currentLastTs = parsePointerTimestamp(appConfig.mapper_last_ts);
  const messages = await fetchLabeledMessagesAfter(
    appConfig.gmail_label || '',
    currentLastTs,
    accessToken
  );

  if (messages.length === 0) {
    return {
      totalEmailsChecked: 0,
      parsedTransactions: 0,
      newVendorsAdded: 0,
      updatedVendors: 0,
      newLastTs: currentLastTs,
    };
  }

  const mapperData: CategoryMapperData = await fetchCategoryMapper(spreadsheetId, accessToken);

  let parsedCount = 0;
  let newVendors = 0;
  let updatedVendors = 0;

  for (const msg of messages) {
    const tx = parseMessageWithRules(msg, rules);
    if (!tx) continue;

    parsedCount++;
    const seenDate = formatLocalDateOnly(msg.internalDateMs);

    if (mapperData[tx.vendor]) {
      mapperData[tx.vendor] = {
        ...mapperData[tx.vendor],
        frequency: (mapperData[tx.vendor].frequency || 0) + 1,
        last_seen: seenDate,
      };
      updatedVendors++;
    } else {
      mapperData[tx.vendor] = {
        is_indexed: false,
        category: '',
        title: '',
        description: '',
        frequency: 1,
        last_seen: seenDate,
      };
      newVendors++;
    }
  }

  const newestTs = messages[messages.length - 1].internalDateMs;
  if (parsedCount > 0) {
    await saveCategoryMapper(spreadsheetId, mapperData, accessToken);
  }
  await saveAppConfigValue(
    spreadsheetId,
    'mapper_last_ts',
    formatReadablePointer(newestTs),
    accessToken
  );

  return {
    totalEmailsChecked: messages.length,
    parsedTransactions: parsedCount,
    newVendorsAdded: newVendors,
    updatedVendors,
    newLastTs: newestTs,
  };
};

// Step 3: Fetch pending transactions after cashew_last_ts, resolve against CategoryMapper, and pack within char limit
export const buildCashewBatch = async (
  spreadsheetId: string,
  accessToken: string,
  appConfig: Record<string, string>
): Promise<CashewBatchPreview> => {
  const rules = parseParserRules(appConfig.parser_rules);
  const currentLastTs = parsePointerTimestamp(appConfig.cashew_last_ts);
  const charLimit = Number(appConfig.cashew_char_limit) || 6000;
  const fallbackCategory = appConfig.cashew_fallback_category || 'Unknown Transaction';
  const fallbackTitle = appConfig.cashew_fallback_title || 'Unknown';

  const messages = await fetchLabeledMessagesAfter(
    appConfig.gmail_label || '',
    currentLastTs,
    accessToken
  );

  if (messages.length === 0) {
    return {
      totalPending: 0,
      batchCount: 0,
      remainingCount: 0,
      batchLastTs: currentLastTs,
      url: '',
      charLength: 0,
    };
  }

  const mapperData: CategoryMapperData = await fetchCategoryMapper(spreadsheetId, accessToken);

  const pendingItems: Array<{
    internalDateMs: number;
    payload: { amount: string; title: string; category: string; date: string };
  }> = [];

  for (const msg of messages) {
    const tx = parseMessageWithRules(msg, rules);
    if (!tx) continue;

    const mapping = mapperData[tx.vendor];

    const isMapped = Boolean(mapping && mapping.is_indexed && mapping.category);
    pendingItems.push({
      internalDateMs: msg.internalDateMs,
      payload: {
        amount: String(tx.amount),
        title: isMapped && mapping!.title ? mapping!.title : tx.vendor || fallbackTitle,
        category: isMapped ? mapping!.category : fallbackCategory,
        date: tx.dateIso,
      },
    });
  }

  if (pendingItems.length === 0) {
    const newestTs = messages[messages.length - 1].internalDateMs;
    return {
      totalPending: 0,
      batchCount: 0,
      remainingCount: 0,
      batchLastTs: newestTs,
      url: '',
      charLength: 0,
    };
  }

  const packed: Array<{ amount: string; title: string; category: string; date: string }> = [];
  let batchLastTs = currentLastTs;

  for (const item of pendingItems) {
    const candidate = [...packed, item.payload];
    const encoded = encodeURIComponent(JSON.stringify({ transactions: candidate }));
    const candidateUrl = `${CASHEW_APP_LINK_BASE}${encoded}`;

    if (candidateUrl.length > charLimit && packed.length > 0) {
      break;
    }
    packed.push(item.payload);
    batchLastTs = item.internalDateMs;
  }

  const finalUrl = `${CASHEW_APP_LINK_BASE}${encodeURIComponent(
    JSON.stringify({ transactions: packed })
  )}`;

  return {
    totalPending: pendingItems.length,
    batchCount: packed.length,
    remainingCount: pendingItems.length - packed.length,
    batchLastTs,
    url: finalUrl,
    charLength: finalUrl.length,
  };
};
