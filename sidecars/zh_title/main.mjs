import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

const POLL_MS = 3000;
const RELOAD_MS = 1500;
const TRANSLATE_PACING_MS = 150;
const MAX_CONSECUTIVE_FAILURES = 3;
const RETRY_COOLDOWN_MS = 60_000;
const BATCH_TRANSLATE_LIMIT = 15;
const AGY_TIMEOUT_MS = 45_000;
const MAGPIE_TIMEOUT_MS = 20_000;
const MAGPIE_BASE_URL = (process.env.AGY_ZH_TITLE_MAGPIE_URL || 'http://127.0.0.1:3425/v1').replace(/\/+$/, '');

export const ALLOWED_MODELS = [
  'gemini-3.8-flash-low',
  'gemini-3.8-flash-medium',
  'gemini-3.8-flash-high',
  'gpt-oss-120b-medium',
  'magpie:group/smart-split',
];

export const DEFAULT_MODEL = ALLOWED_MODELS.includes(process.env.AGY_ZH_TITLE_MODEL)
  ? process.env.AGY_ZH_TITLE_MODEL
  : 'gemini-3.8-flash-low';

const DEFAULT_STATE = {
  enabled: true,
  translateExistingOnStart: true,
  model: DEFAULT_MODEL,
  history: {},
};

/**
 * Determine whether a conversation title is an English-only auto-generated title
 * that should be translated to Simplified Chinese.
 */
export function shouldTranslateTitle(rawTitle) {
  const title = String(rawTitle || '').trim();
  if (title.length < 3) return false;
  if (/^(new conversation|untitled|loading\.{0,3})$/i.test(title)) return false;
  if (/[\u4e00-\u9fff]/.test(title)) return false;
  return /[A-Za-z]{2,}/.test(title);
}

/**
 * Normalize translated output by collapsing whitespace and stripping trailing
 * sentence punctuation while verifying CJK output was returned.
 */
export function cleanTranslatedTitle(rawText) {
  const firstLine = String(rawText || '')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find(Boolean) || '';
  const text = firstLine
    .replace(/^["'“”‘’`《》【】\[\]]+|["'“”‘’`《》【】\[\]]+$/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/[。.!！?？]+$/, '')
    .trim();
  if (!text || !/[\u4e00-\u9fff]/.test(text)) return null;
  return text;
}

/**
 * Resolve Antigravity's `conversation_summaries.db` location from sidecar data dir
 * or standard app data defaults.
 */
export function resolveSummaryDbPath(
  dataDir = process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR,
  appDataDir = process.env.ANTIGRAVITY_APP_DATA_DIR,
) {
  if (dataDir) {
    const root = path.resolve(dataDir);
    for (let dir = root; dir !== path.dirname(dir); dir = path.dirname(dir)) {
      if (path.basename(dir) === 'sidecar_data') {
        const candidate = path.join(path.dirname(dir), 'conversation_summaries.db');
        if (fs.existsSync(candidate)) return candidate;
      }
    }
    const direct = path.join(root, 'conversation_summaries.db');
    if (fs.existsSync(direct)) return direct;
  }

  if (appDataDir) {
    const candidate = path.join(path.resolve(appDataDir), 'conversation_summaries.db');
    if (fs.existsSync(candidate)) return candidate;
  }

  return path.join(os.homedir(), '.gemini', 'antigravity', 'conversation_summaries.db');
}

function resolveStatePath() {
  if (process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR) {
    return path.join(path.resolve(process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR), 'state.json');
  }
  return path.join(os.homedir(), '.gemini', 'config', 'agy-zh-title', 'state.json');
}

function normalizeModel(model) {
  return ALLOWED_MODELS.includes(model) ? model : DEFAULT_MODEL;
}

function loadState(statePath) {
  try {
    if (!fs.existsSync(statePath)) {
      return { ...DEFAULT_STATE, history: {} };
    }
    const parsed = JSON.parse(fs.readFileSync(statePath, 'utf8'));
    return {
      enabled: typeof parsed.enabled === 'boolean' ? parsed.enabled : true,
      translateExistingOnStart:
        typeof parsed.translateExistingOnStart === 'boolean' ? parsed.translateExistingOnStart : true,
      model: normalizeModel(parsed.model),
      history: parsed.history && typeof parsed.history === 'object' ? parsed.history : {},
    };
  } catch {
    return { ...DEFAULT_STATE, history: {} };
  }
}

function saveState(statePath, state) {
  fs.mkdirSync(path.dirname(statePath), { recursive: true });
  const tmpPath = `${statePath}.tmp`;
  fs.writeFileSync(tmpPath, JSON.stringify(state, null, 2), 'utf8');
  fs.renameSync(tmpPath, statePath);
}

/**
 * Locate the local Antigravity CLI (`agy`) binary so sidecar background
 * processes can invoke subscription models reliably even with a minimal PATH.
 */
export function resolveAgyBinary() {
  const candidates = [
    process.env.AGY_BIN,
    process.env.LOCALAPPDATA && path.join(process.env.LOCALAPPDATA, 'magpie-agy-cli', 'agy.exe'),
    process.env.LOCALAPPDATA && path.join(process.env.LOCALAPPDATA, 'Programs', 'Antigravity', 'agy.exe'),
    path.join(os.homedir(), '.gemini', 'antigravity', 'bin', process.platform === 'win32' ? 'agy.exe' : 'agy'),
  ].filter(Boolean);

  for (const candidate of candidates) {
    try {
      if (fs.existsSync(candidate)) return candidate;
    } catch {}
  }
  return process.platform === 'win32' ? 'agy.exe' : 'agy';
}

function ensureIsolatedWorkdir() {
  const dir = path.join(os.tmpdir(), 'agy-zh-title-workdir');
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

function parseAgyJsonOutput(stdout) {
  const raw = String(stdout || '').trim();
  if (!raw) {
    throw new Error('agy CLI 返回为空');
  }
  try {
    return JSON.parse(raw);
  } catch {
    const start = raw.indexOf('{');
    const end = raw.lastIndexOf('}');
    if (start >= 0 && end > start) {
      return JSON.parse(raw.slice(start, end + 1));
    }
    throw new Error(`agy CLI 返回格式异常: ${raw.slice(0, 120)}`);
  }
}

async function runAgyPrompt(prompt, { model = DEFAULT_MODEL, onTempConversation } = {}) {
  const bin = resolveAgyBinary();
  const safeModel = normalizeModel(model);
  const cwd = ensureIsolatedWorkdir();
  const args = [
    '-p',
    prompt,
    '--model',
    safeModel,
    '--disable-slash-commands',
    '--output-format',
    'json',
    '--print-timeout',
    '35s',
  ];

  let stdout = '';
  try {
    const res = await execFileAsync(bin, args, {
      cwd,
      timeout: AGY_TIMEOUT_MS,
      maxBuffer: 2 * 1024 * 1024,
      windowsHide: true,
      env: { ...process.env },
    });
    stdout = res.stdout;
  } catch (err) {
    const detail = String(err?.stderr || err?.stdout || err?.message || err).trim();
    throw new Error(`模型调用失败 (${safeModel}): ${detail.slice(0, 180)}`);
  }

  const parsed = parseAgyJsonOutput(stdout);
  if (parsed?.conversation_id && typeof onTempConversation === 'function') {
    onTempConversation(parsed.conversation_id);
  }
  if (parsed?.status && parsed.status !== 'SUCCESS') {
    throw new Error(`模型返回状态异常 (${safeModel}): ${parsed.status}`);
  }
  return String(parsed?.response || '').trim();
}

async function runMagpiePrompt(prompt, { model }) {
  const gatewayModel = String(model || '').replace(/^magpie:/, '');
  const headers = { 'Content-Type': 'application/json' };
  if (process.env.AGY_ZH_TITLE_MAGPIE_KEY) {
    headers.Authorization = `Bearer ${process.env.AGY_ZH_TITLE_MAGPIE_KEY}`;
  }
  let res;
  try {
    res = await fetch(`${MAGPIE_BASE_URL}/chat/completions`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        model: gatewayModel,
        reasoning_effort: 'none',
        temperature: 0.2,
        messages: [{ role: 'user', content: prompt }],
      }),
      signal: AbortSignal.timeout(MAGPIE_TIMEOUT_MS),
    });
  } catch (err) {
    throw new Error(`Magpie 网关连接失败 (${gatewayModel}): ${err?.message || err}`);
  }
  if (!res.ok) {
    const body = await res.text().catch(() => '');
    throw new Error(`Magpie 网关 HTTP ${res.status} (${gatewayModel}): ${body.slice(0, 140)}`);
  }
  const data = await res.json();
  const content = data?.choices?.[0]?.message?.content;
  if (!content) {
    throw new Error(`Magpie 网关返回内容为空 (${gatewayModel})`);
  }
  return String(content).trim();
}

async function runTranslationPrompt(prompt, options = {}) {
  const safeModel = normalizeModel(options.model);
  if (safeModel.startsWith('magpie:')) {
    return runMagpiePrompt(prompt, { model: safeModel });
  }
  return runAgyPrompt(prompt, { ...options, model: safeModel });
}

/**
 * Translate a single English conversation title to Simplified Chinese via
 * the configured Antigravity subscription model or local Magpie gateway.
 */
export async function translateToZh(title, options = {}) {
  const prompt = [
    '你是一个专业的软件开发对话标题翻译助手。',
    '请将下面这条英文会话标题翻译为自然、简洁、准确的简体中文标题。',
    '要求：',
    '1. 保留常见的技术专有名词、缩写、库名、产品名和代号（如 React、Docker、GitHub、API、MCP、SQLite、CSS、CLI 等）。',
    '2. 语言符合中文技术社区习惯，尽量精炼（一般 6~18 个字），不要加书名号、引号或末尾句号。',
    '3. 只输出最终中文标题本身，不要输出任何解释或前缀。',
    '',
    `英文标题：${title}`,
  ].join('\n');

  const response = await runTranslationPrompt(prompt, options);
  const cleaned = cleanTranslatedTitle(response);
  if (!cleaned) {
    throw new Error(`模型返回非中文结果: ${response.slice(0, 80)}`);
  }
  return cleaned;
}

/**
 * Translate multiple English titles in a single model call to reduce token
 * overhead and latency. Returns a Map<string, string> of id -> zhTitle.
 */
export async function translateBatchToZh(items, options = {}) {
  if (!items.length) return new Map();
  if (items.length === 1) {
    const zh = await translateToZh(items[0].title, options);
    return new Map([[items[0].id, zh]]);
  }

  const payload = Object.fromEntries(items.map((item) => [item.id, item.title]));
  const prompt = [
    '你是一个专业的软件开发对话标题翻译助手。',
    '请将下面 JSON 对象中每个 value（英文会话标题）翻译为自然、简洁、准确的简体中文标题。',
    '要求：',
    '1. 保留常见技术专有名词、缩写、库名、产品名和代号（如 React、Docker、GitHub、API、MCP、SQLite、CSS、CLI 等）。',
    '2. 语言符合中文技术社区习惯，尽量精炼，不要加引号或末尾句号。',
    '3. 严格只输出一个合法 JSON 对象，key 与输入完全一致，value 为对应中文标题，不要输出 Markdown 代码块或任何多余说明。',
    '',
    JSON.stringify(payload, null, 2),
  ].join('\n');

  const response = await runTranslationPrompt(prompt, options);
  const jsonText = response
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/\s*```$/i, '')
    .trim();

  const start = jsonText.indexOf('{');
  const end = jsonText.lastIndexOf('}');
  if (start < 0 || end <= start) {
    throw new Error('批量翻译返回非 JSON 格式');
  }
  const parsed = JSON.parse(jsonText.slice(start, end + 1));
  const result = new Map();
  for (const item of items) {
    const cleaned = cleanTranslatedTitle(parsed?.[item.id]);
    if (cleaned) {
      result.set(item.id, cleaned);
    }
  }
  return result;
}

/**
 * Update conversation title through Antigravity LanguageServerService RPC,
 * preserving existing annotations via `mergeAnnotations: true`.
 */
export async function renameConversation(conversationId, newTitle, options = {}) {
  const lsAddr = options.lsAddr || process.env.ANTIGRAVITY_LS_ADDRESS;
  const csrf = options.csrf || process.env.ANTIGRAVITY_CSRF_TOKEN;
  if (!lsAddr || !csrf) {
    throw new Error('Missing ANTIGRAVITY_LS_ADDRESS or ANTIGRAVITY_CSRF_TOKEN');
  }
  const res = await fetch(
    `http://${lsAddr}/exa.language_server_pb.LanguageServerService/UpdateConversationAnnotations`,
    {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-codeium-csrf-token': csrf,
      },
      body: JSON.stringify({
        cascadeIds: [conversationId],
        annotations: { title: newTitle },
        mergeAnnotations: true,
      }),
      signal: AbortSignal.timeout(6000),
    },
  );
  if (!res.ok) {
    const body = await res.text().catch(() => '');
    const err = new Error(`UpdateConversationAnnotations HTTP ${res.status}: ${body.slice(0, 120)}`);
    err.status = res.status;
    err.notFound = res.status === 404 || /not_found/i.test(body);
    throw err;
  }
}

function getDbStamp(dbPath) {
  const parts = [];
  for (const file of [dbPath, `${dbPath}-wal`]) {
    try {
      const st = fs.statSync(file);
      parts.push(`${st.mtimeMs}:${st.size}`);
    } catch {
      parts.push('missing');
    }
  }
  return parts.join('|');
}

function readTopLevelConversations(dbPath) {
  if (!fs.existsSync(dbPath)) return [];
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    return db
      .prepare(
        `SELECT conversation_id, title, last_modified_time
         FROM conversation_summaries
         WHERE nesting_depth = 0
           AND (parent_conversation_id = '' OR parent_conversation_id IS NULL)
         ORDER BY last_modified_time DESC`,
      )
      .all();
  } finally {
    db.close();
  }
}

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function createController() {
  const statePath = resolveStatePath();
  const dbPath = resolveSummaryDbPath();
  let state = loadState(statePath);
  const failures = new Map();
  const ignoredTempIds = new Set();
  let lastDbStamp = '';
  let lastScanAt = 0;
  let lastError = null;
  let scanInFlight = null;
  let retranslateAllInFlight = null;

  const persist = () => saveState(statePath, state);
  const rememberTempId = (tempId) => {
    if (!tempId) return;
    ignoredTempIds.add(tempId);
    if (ignoredTempIds.size > 500) {
      const oldest = ignoredTempIds.values().next().value;
      ignoredTempIds.delete(oldest);
    }
  };

  const applyTranslatedTitle = async (id, originalTitle, zhTitle, modelUsed) => {
    await renameConversation(id, zhTitle);
    state.history[id] = {
      originalTitle,
      zhTitle,
      model: modelUsed,
      translatedAt: Date.now(),
      reverted: false,
    };
    failures.delete(id);
    persist();
    lastError = null;
  };

  const recordFailure = (id, err) => {
    const prevCount = failures.get(id)?.count || 0;
    failures.set(id, {
      count: prevCount + 1,
      nextRetryAt: Date.now() + RETRY_COOLDOWN_MS,
    });
    lastError = err?.message || String(err);
    console.error('[agy-zh-title] translate/rename failed:', id, lastError);
  };

  const scanAndTranslate = async ({ force = false, ignoreEnabled = false } = {}) => {
    if (scanInFlight) return scanInFlight;

    scanInFlight = (async () => {
      if (!ignoreEnabled && !state.enabled) {
        return { skipped: true, reason: 'disabled', converted: 0 };
      }

      const stamp = getDbStamp(dbPath);
      if (!force && stamp === lastDbStamp) {
        return { skipped: true, reason: 'unchanged', converted: 0 };
      }
      lastDbStamp = stamp;
      lastScanAt = Date.now();

      let rows;
      try {
        rows = readTopLevelConversations(dbPath);
        lastError = null;
      } catch (err) {
        lastError = `读取会话数据库失败: ${err?.message || err}`;
        return { skipped: false, converted: 0, error: lastError };
      }

      const now = Date.now();
      const pending = [];
      for (const row of rows) {
        const id = row.conversation_id;
        const originalTitle = String(row.title || '').trim();
        if (!id || ignoredTempIds.has(id) || state.history[id] || !shouldTranslateTitle(originalTitle)) {
          continue;
        }
        const failInfo = failures.get(id);
        if (failInfo && (failInfo.count >= MAX_CONSECUTIVE_FAILURES || now < failInfo.nextRetryAt)) {
          continue;
        }
        pending.push({ id, title: originalTitle });
      }

      let converted = 0;
      const modelUsed = normalizeModel(state.model);
      for (let i = 0; i < pending.length; i += BATCH_TRANSLATE_LIMIT) {
        const chunk = pending.slice(i, i + BATCH_TRANSLATE_LIMIT);
        let translatedMap = null;
        if (chunk.length > 1) {
          try {
            translatedMap = await translateBatchToZh(chunk, {
              model: modelUsed,
              onTempConversation: rememberTempId,
            });
          } catch (err) {
            console.warn('[agy-zh-title] batch translate failed, falling back to single:', err?.message || err);
          }
        }

        for (const item of chunk) {
          try {
            const zhTitle =
              translatedMap?.get(item.id) ||
              (await translateToZh(item.title, {
                model: modelUsed,
                onTempConversation: rememberTempId,
              }));
            await applyTranslatedTitle(item.id, item.title, zhTitle, modelUsed);
            converted++;
            await delay(TRANSLATE_PACING_MS);
          } catch (err) {
            recordFailure(item.id, err);
          }
        }
      }

      lastDbStamp = getDbStamp(dbPath);
      return { skipped: false, converted, total: Object.keys(state.history).length };
    })().finally(() => {
      scanInFlight = null;
    });

    return scanInFlight;
  };

  const updateSettings = ({ enabled, model } = {}) => {
    if (typeof enabled === 'boolean') {
      state.enabled = enabled;
    }
    if (typeof model === 'string' && ALLOWED_MODELS.includes(model)) {
      state.model = model;
    }
    persist();
    if (state.enabled && enabled === true) {
      void scanAndTranslate({ force: true });
    }
    return getPublicState();
  };

  const setEnabled = (enabled) => updateSettings({ enabled: Boolean(enabled) });

  const revertTitle = async (conversationId) => {
    const item = state.history[conversationId];
    if (!item) return { ok: false, error: '未找到该会话的原始标题记录' };
    await renameConversation(conversationId, item.originalTitle);
    item.reverted = true;
    persist();
    lastDbStamp = getDbStamp(dbPath);
    return { ok: true, state: getPublicState() };
  };

  const reapplyTitle = async (conversationId) => {
    const item = state.history[conversationId];
    if (!item) return { ok: false, error: '未找到该会话的翻译记录' };
    const modelUsed = normalizeModel(state.model);
    const zhTitle =
      item.zhTitle ||
      (await translateToZh(item.originalTitle, {
        model: modelUsed,
        onTempConversation: rememberTempId,
      }));
    await renameConversation(conversationId, zhTitle);
    item.zhTitle = zhTitle;
    if (!item.model) item.model = modelUsed;
    item.translatedAt = Date.now();
    item.reverted = false;
    persist();
    lastDbStamp = getDbStamp(dbPath);
    return { ok: true, state: getPublicState() };
  };

  const retranslateTitle = async (conversationId) => {
    const item = state.history[conversationId];
    if (!item) return { ok: false, error: '未找到该会话的原始标题记录' };
    const modelUsed = normalizeModel(state.model);
    const zhTitle = await translateToZh(item.originalTitle, {
      model: modelUsed,
      onTempConversation: rememberTempId,
    });
    try {
      await renameConversation(conversationId, zhTitle);
    } catch (err) {
      if (err?.notFound) {
        delete state.history[conversationId];
        failures.delete(conversationId);
        persist();
        lastError = null;
        return { ok: true, removed: true, state: getPublicState() };
      }
      throw err;
    }
    item.zhTitle = zhTitle;
    item.model = modelUsed;
    item.translatedAt = Date.now();
    item.reverted = false;
    lastError = null;
    persist();
    lastDbStamp = getDbStamp(dbPath);
    return { ok: true, state: getPublicState() };
  };

  const isLegacyEntry = (item) =>
    Boolean(item && !item.reverted && item.originalTitle && !item.model);

  const pruneDeletedHistory = () => {
    let existingIds = null;
    try {
      const rows = readTopLevelConversations(dbPath);
      existingIds = new Set(rows.map((r) => r.conversation_id).filter(Boolean));
    } catch {
      return 0;
    }
    let removed = 0;
    for (const id of Object.keys(state.history)) {
      if (!existingIds.has(id)) {
        delete state.history[id];
        failures.delete(id);
        removed++;
      }
    }
    if (removed > 0) {
      persist();
    }
    return removed;
  };

  const retranslateAllLegacy = async () => {
    if (retranslateAllInFlight) return retranslateAllInFlight;

    retranslateAllInFlight = (async () => {
      pruneDeletedHistory();
      const targets = Object.entries(state.history)
        .filter(([, item]) => isLegacyEntry(item))
        .map(([id, item]) => ({ id, title: item.originalTitle }));

      if (!targets.length) {
        lastError = null;
        return { ok: true, converted: 0, totalTargets: 0, state: getPublicState() };
      }

      const modelUsed = normalizeModel(state.model);
      let converted = 0;
      let skippedDeleted = 0;
      let failed = 0;

      for (let i = 0; i < targets.length; i += BATCH_TRANSLATE_LIMIT) {
        const chunk = targets.slice(i, i + BATCH_TRANSLATE_LIMIT);
        let translatedMap = null;
        if (chunk.length > 1) {
          try {
            translatedMap = await translateBatchToZh(chunk, {
              model: modelUsed,
              onTempConversation: rememberTempId,
            });
          } catch (err) {
            console.warn('[agy-zh-title] bulk batch retranslate failed, falling back to single:', err?.message || err);
          }
        }

        for (const item of chunk) {
          try {
            const zhTitle =
              translatedMap?.get(item.id) ||
              (await translateToZh(item.title, {
                model: modelUsed,
                onTempConversation: rememberTempId,
              }));
            await applyTranslatedTitle(item.id, item.title, zhTitle, modelUsed);
            converted++;
            await delay(TRANSLATE_PACING_MS);
          } catch (err) {
            if (err?.notFound) {
              delete state.history[item.id];
              failures.delete(item.id);
              persist();
              skippedDeleted++;
              lastError = null;
              continue;
            }
            failed++;
            recordFailure(item.id, err);
          }
        }
      }

      lastDbStamp = getDbStamp(dbPath);
      return {
        ok: failed === 0,
        converted,
        skippedDeleted,
        failed,
        totalTargets: targets.length,
        state: getPublicState(),
      };
    })().finally(() => {
      retranslateAllInFlight = null;
    });

    return retranslateAllInFlight;
  };

  const getPublicState = () => {
    const entries = Object.entries(state.history)
      .map(([conversationId, item]) => ({ conversationId, ...item }))
      .sort((a, b) => (b.translatedAt || 0) - (a.translatedAt || 0));
    const activeCount = entries.filter((e) => !e.reverted).length;
    const legacyCount = entries.filter((e) => isLegacyEntry(e)).length;
    return {
      enabled: state.enabled,
      model: normalizeModel(state.model),
      availableModels: ALLOWED_MODELS,
      dbPath,
      statePath,
      lastScanAt,
      lastError,
      activeCount,
      legacyCount,
      retranslatingAll: Boolean(retranslateAllInFlight),
      totalCount: entries.length,
      items: entries,
    };
  };

  return {
    getPublicState,
    setEnabled,
    updateSettings,
    scanAndTranslate,
    revertTitle,
    reapplyTitle,
    retranslateTitle,
    retranslateAllLegacy,
    hasInitialHistory: () => Object.keys(state.history).length > 0,
    shouldTranslateOnStart: () => state.enabled && state.translateExistingOnStart,
  };
}

const UI_HTML = `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>会话标题默认中文</title>
  <style>
    :root {
      color-scheme: light dark;
      --bg: var(--vscode-editor-background, #18191c);
      --card: var(--vscode-sideBar-background, rgba(255, 255, 255, 0.04));
      --fg: var(--vscode-foreground, #e5e7eb);
      --muted: var(--vscode-descriptionForeground, #9ca3af);
      --border: var(--vscode-panel-border, rgba(255, 255, 255, 0.1));
      --accent: #0d9488;
      --accent-hover: #0f766e;
      --btn-bg: rgba(127, 127, 127, 0.14);
    }
    @media (prefers-color-scheme: light) {
      :root {
        --bg: var(--vscode-editor-background, #f9fafb);
        --card: var(--vscode-sideBar-background, #ffffff);
        --fg: var(--vscode-foreground, #111827);
        --muted: var(--vscode-descriptionForeground, #6b7280);
        --border: var(--vscode-panel-border, rgba(0, 0, 0, 0.1));
        --btn-bg: rgba(0, 0, 0, 0.06);
      }
    }
    * { box-sizing: border-box; }
    body {
      margin: 0;
      padding: 16px;
      background: var(--bg);
      color: var(--fg);
      font-family: "Sarasa UI SC", system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", "Microsoft YaHei UI", sans-serif;
      font-size: 13px;
      line-height: 1.5;
    }
    h1 { margin: 0 0 6px; font-size: 16px; font-weight: 600; }
    .sub { color: var(--muted); margin: 0 0 14px; font-size: 12.5px; }
    .card {
      background: var(--card);
      border: 1px solid var(--border);
      border-radius: 10px;
      padding: 12px 14px;
      margin-bottom: 12px;
    }
    .row { display: flex; align-items: center; justify-content: space-between; gap: 10px; }
    .controls { display: flex; align-items: center; flex-wrap: wrap; gap: 8px; margin-top: 10px; }
    .model-row { display: flex; align-items: center; justify-content: space-between; gap: 10px; margin-top: 10px; }
    .select {
      border: 1px solid var(--border);
      background: var(--btn-bg);
      color: var(--fg);
      border-radius: 7px;
      padding: 4px 8px;
      font-size: 12px;
      font-family: inherit;
    }
    .item-actions { display: flex; align-items: center; gap: 6px; flex-shrink: 0; }
    .btn {
      border: 1px solid var(--border);
      background: var(--btn-bg);
      color: var(--fg);
      border-radius: 7px;
      padding: 5px 11px;
      font-size: 12px;
      cursor: pointer;
      font-family: inherit;
    }
    .btn:hover { opacity: 0.9; }
    .btn.primary {
      background: var(--accent);
      border-color: transparent;
      color: #ffffff;
    }
    .btn.primary:hover { background: var(--accent-hover); }
    .btn:disabled { opacity: 0.5; cursor: default; }
    .toggle {
      display: inline-flex;
      align-items: center;
      gap: 8px;
      cursor: pointer;
      user-select: none;
    }
    .toggle input { accent-color: var(--accent); width: 15px; height: 15px; cursor: pointer; }
    .status-pill {
      padding: 2px 9px;
      border-radius: 999px;
      font-size: 12px;
      border: 1px solid var(--border);
    }
    .status-pill.on { color: #14b8a6; border-color: rgba(20, 184, 166, 0.35); }
    .status-pill.off { color: var(--muted); }
    .meta { color: var(--muted); font-size: 11.5px; margin-top: 8px; }
    .err { color: #f87171; font-size: 12px; margin-top: 6px; }
    .list { display: flex; flex-direction: column; gap: 8px; margin-top: 10px; }
    .item {
      padding: 9px 11px;
      border: 1px solid var(--border);
      border-radius: 8px;
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 10px;
    }
    .item-main { min-width: 0; flex: 1; }
    .item-zh { font-weight: 500; word-break: break-word; }
    .item-en { color: var(--muted); font-size: 11.5px; word-break: break-word; margin-top: 2px; }
    .item-zh.reverted { opacity: 0.6; text-decoration: line-through; }
    .empty { color: var(--muted); font-size: 12px; padding: 6px 0; }
  </style>
</head>
<body>
  <h1>会话标题默认中文</h1>
  <p class="sub">使用 Gemini 3.8 Flash（订阅额度）自动将英文会话标题翻译为自然简洁的中文。手动重命名或已恢复英文的会话不会被覆盖。</p>
  <div class="card">
    <div class="row">
      <label class="toggle">
        <input id="enabledToggle" type="checkbox" />
        <span>自动将新英文会话标题转为中文</span>
      </label>
      <span id="statusPill" class="status-pill">读取中</span>
    </div>
    <div class="model-row">
      <span class="meta" style="margin:0;">翻译模型</span>
      <select id="modelSelect" class="select">
        <option value="gemini-3.8-flash-low">Gemini 3.8 Flash (Low · 订阅)</option>
        <option value="gemini-3.8-flash-medium">Gemini 3.8 Flash (Medium · 订阅)</option>
        <option value="gemini-3.8-flash-high">Gemini 3.8 Flash (High · 订阅)</option>
        <option value="gpt-oss-120b-medium">GPT-OSS 120B (Medium · 订阅)</option>
        <option value="magpie:group/smart-split">DeepSeek Routing Group (Magpie · 无思考)</option>
      </select>
    </div>
    <div class="controls">
      <button id="scanBtn" class="btn primary" type="button">立即扫描并转换</button>
      <button id="retranslateAllBtn" class="btn" type="button">全部旧标题一键重译</button>
      <span id="summaryText" class="meta" style="margin:0;"></span>
    </div>
    <div id="lastScanText" class="meta"></div>
    <div id="errorText" class="err" style="display:none;"></div>
  </div>
  <div class="card">
    <div class="row">
      <strong>转换历史</strong>
    </div>
    <div id="list" class="list"><div class="empty">暂无转换记录</div></div>
  </div>
  <script>
    function esc(s) {
      return String(s || '').replace(/[&<>"']/g, (c) => ({ '&':'&amp;', '<':'&lt;', '>':'&gt;', '"':'&quot;', "'":'&#39;' }[c]));
    }
    function fmtTime(ts) {
      if (!ts) return '尚未扫描';
      return new Date(ts).toLocaleString('zh-CN', { hour12: false });
    }
    let busy = false;
    function render(data) {
      const toggle = document.getElementById('enabledToggle');
      toggle.checked = Boolean(data.enabled);
      const modelSelect = document.getElementById('modelSelect');
      if (data.model && modelSelect.value !== data.model) {
        modelSelect.value = data.model;
      }
      const pill = document.getElementById('statusPill');
      pill.textContent = data.enabled ? '自动转换中' : '已暂停';
      pill.className = 'status-pill ' + (data.enabled ? 'on' : 'off');
      document.getElementById('summaryText').textContent = '已转换 ' + (data.activeCount || 0) + ' 条（累计 ' + (data.totalCount || 0) + ' 条）';
      const reAllBtn = document.getElementById('retranslateAllBtn');
      const legacyCount = Number(data.legacyCount || 0);
      const isRetranslating = Boolean(data.retranslatingAll) || busy;
      if (data.retranslatingAll) {
        reAllBtn.textContent = '批量重译中…';
        reAllBtn.disabled = true;
      } else if (legacyCount > 0) {
        reAllBtn.textContent = '全部旧标题一键重译 (' + legacyCount + ')';
        reAllBtn.disabled = isRetranslating;
      } else {
        reAllBtn.textContent = '旧标题已全部重译';
        reAllBtn.disabled = true;
      }
      document.getElementById('lastScanText').textContent = '最近扫描：' + fmtTime(data.lastScanAt);
      const errEl = document.getElementById('errorText');
      if (data.lastError) {
        errEl.style.display = 'block';
        errEl.textContent = data.lastError;
      } else {
        errEl.style.display = 'none';
      }
      const listEl = document.getElementById('list');
      const items = Array.isArray(data.items) ? data.items : [];
      if (!items.length) {
        listEl.innerHTML = '<div class="empty">暂无英文会话标题需要转换。</div>';
        return;
      }
      listEl.innerHTML = items.map((it) => {
        const btnText = it.reverted ? '重新转中文' : '恢复英文';
        const action = it.reverted ? 'reapply' : 'revert';
        const modelTag = it.model ? ' · ' + esc(it.model) : '';
        return '<div class="item">' +
          '<div class="item-main">' +
            '<div class="item-zh ' + (it.reverted ? 'reverted' : '') + '">' + esc(it.zhTitle) + '</div>' +
            '<div class="item-en">原英文：' + esc(it.originalTitle) + modelTag + '</div>' +
          '</div>' +
          '<div class="item-actions">' +
            '<button class="btn" data-action="retranslate" data-id="' + esc(it.conversationId) + '"' + (busy ? ' disabled' : '') + '>重译</button>' +
            '<button class="btn" data-action="' + action + '" data-id="' + esc(it.conversationId) + '"' + (busy ? ' disabled' : '') + '>' + btnText + '</button>' +
          '</div>' +
        '</div>';
      }).join('');
    }
    async function fetchState() {
      const res = await fetch('./api/state');
      if (res.ok) render(await res.json());
    }
    document.getElementById('enabledToggle').addEventListener('change', async (e) => {
      const res = await fetch('./api/settings', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ enabled: e.target.checked }),
      });
      if (res.ok) render(await res.json());
    });
    document.getElementById('modelSelect').addEventListener('change', async (e) => {
      const res = await fetch('./api/settings', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ model: e.target.value }),
      });
      if (res.ok) render(await res.json());
    });
    document.getElementById('scanBtn').addEventListener('click', async () => {
      const btn = document.getElementById('scanBtn');
      btn.disabled = true;
      busy = true;
      try {
        await fetch('./api/scan', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
        await fetchState();
      } finally {
        busy = false;
        btn.disabled = false;
      }
    });
    document.getElementById('retranslateAllBtn').addEventListener('click', async () => {
      const btn = document.getElementById('retranslateAllBtn');
      btn.disabled = true;
      btn.textContent = '3.8 批量重译中…';
      busy = true;
      try {
        const res = await fetch('./api/retranslate-all', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: '{}',
        });
        if (res.ok) {
          const out = await res.json();
          if (out.state) render(out.state);
          else await fetchState();
        } else {
          await fetchState();
        }
      } finally {
        busy = false;
        await fetchState();
      }
    });
    document.getElementById('list').addEventListener('click', async (e) => {
      const btn = e.target.closest('button[data-action][data-id]');
      if (!btn) return;
      btn.disabled = true;
      try {
        const endpoint =
          btn.dataset.action === 'revert'
            ? './api/revert'
            : btn.dataset.action === 'retranslate'
              ? './api/retranslate'
              : './api/reapply';
        const res = await fetch(endpoint, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ conversationId: btn.dataset.id }),
        });
        if (res.ok) {
          const out = await res.json();
          if (out.state) render(out.state);
          else await fetchState();
        }
      } finally {
        btn.disabled = false;
      }
    });
    fetchState();
    setInterval(fetchState, 3000);
  </script>
</body>
</html>`;

function installEpipeGuard(proc = process) {
  const isEpipe = (err) => err?.code === 'EPIPE';
  for (const stream of [proc.stdout, proc.stderr]) {
    stream?.on?.('error', (err) => {
      if (!isEpipe(err)) throw err;
    });
  }
  const onFatal = (err) => {
    if (isEpipe(err)) return;
    try {
      console.error('[agy-zh-title] fatal:', err);
    } catch {}
    proc.exit(1);
  };
  proc.on('uncaughtException', onFatal);
  proc.on('unhandledRejection', onFatal);
}

function watchSelfForReload(onChange) {
  const selfPath = fileURLToPath(import.meta.url);
  let lastMtime = 0;
  try {
    lastMtime = fs.statSync(selfPath).mtimeMs;
  } catch {}
  const timer = setInterval(() => {
    try {
      const nextMtime = fs.statSync(selfPath).mtimeMs;
      if (lastMtime && nextMtime !== lastMtime) {
        clearInterval(timer);
        onChange();
      }
      lastMtime = nextMtime;
    } catch {}
  }, RELOAD_MS);
  return () => clearInterval(timer);
}

const isMain = (() => {
  try {
    return Boolean(process.argv[1]) && fs.realpathSync(path.resolve(process.argv[1])) === fs.realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
})();

if (isMain) {
  installEpipeGuard();
  const controller = createController();

  if (process.env.ANTIGRAVITY_SIDECAR_WEB_PORT) {
    const { SidecarApp } = await import('sidecar_sdk');
    const app = new SidecarApp();
    app.page('/', () => UI_HTML);
    app.api('/api/state', () => controller.getPublicState(), 'GET');
    app.api('/api/settings', (data = {}) => controller.updateSettings(data), 'POST');
    app.api('/api/scan', () => controller.scanAndTranslate({ force: true, ignoreEnabled: true }), 'POST');
    app.api('/api/revert', (data = {}) => controller.revertTitle(data.conversationId), 'POST');
    app.api('/api/reapply', (data = {}) => controller.reapplyTitle(data.conversationId), 'POST');
    app.api('/api/retranslate', (data = {}) => controller.retranslateTitle(data.conversationId), 'POST');
    app.api('/api/retranslate-all', () => controller.retranslateAllLegacy(), 'POST');
    app.run();
  }

  if (process.env.ANTIGRAVITY_LS_ADDRESS || process.env.ANTIGRAVITY_SIDECAR_WEB_PORT) {
    if (controller.shouldTranslateOnStart() || !controller.hasInitialHistory()) {
      void controller.scanAndTranslate({ force: true });
    }
    const pollTimer = setInterval(() => {
      void controller.scanAndTranslate();
    }, POLL_MS);

    let stopping = false;
    const shutdown = (reason) => {
      if (stopping) return;
      stopping = true;
      clearInterval(pollTimer);
      stopWatching();
      console.log('[agy-zh-title] stopping:', reason);
      process.exit(0);
    };
    const stopWatching = watchSelfForReload(() => shutdown('source updated'));
    for (const sig of ['SIGTERM', 'SIGINT']) {
      process.once(sig, () => shutdown(sig));
    }
  }
}

export { createController };
