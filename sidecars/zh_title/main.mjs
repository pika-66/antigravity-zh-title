import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';

const POLL_MS = 3000;
const RELOAD_MS = 1500;
const TRANSLATE_PACING_MS = 150;
const MAX_CONSECUTIVE_FAILURES = 3;
const RETRY_COOLDOWN_MS = 60_000;

const DEFAULT_STATE = {
  enabled: true,
  translateExistingOnStart: true,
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
  const text = String(rawText || '')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/[。.]+$/, '')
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
 * Translate an English title to Simplified Chinese via Google Translate GTX endpoint.
 */
export async function translateToZh(title) {
  const url =
    'https://translate.googleapis.com/translate_a/single?client=gtx&sl=en&tl=zh-CN&dt=t&q=' +
    encodeURIComponent(title);
  const res = await fetch(url, { signal: AbortSignal.timeout(6000) });
  if (!res.ok) {
    throw new Error(`Translate HTTP ${res.status}`);
  }
  const data = await res.json();
  const joined = Array.isArray(data?.[0]) ? data[0].map((seg) => seg?.[0] || '').join('') : '';
  const cleaned = cleanTranslatedTitle(joined);
  if (!cleaned) {
    throw new Error('Empty or non-Chinese translation result');
  }
  return cleaned;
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
    throw new Error(`UpdateConversationAnnotations HTTP ${res.status}: ${body.slice(0, 120)}`);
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
  let lastDbStamp = '';
  let lastScanAt = 0;
  let lastError = null;
  let scanInFlight = null;

  const persist = () => saveState(statePath, state);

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

      let converted = 0;
      const now = Date.now();
      for (const row of rows) {
        const id = row.conversation_id;
        const originalTitle = String(row.title || '').trim();
        if (!id || state.history[id] || !shouldTranslateTitle(originalTitle)) {
          continue;
        }
        const failInfo = failures.get(id);
        if (failInfo && (failInfo.count >= MAX_CONSECUTIVE_FAILURES || now < failInfo.nextRetryAt)) {
          continue;
        }

        try {
          const zhTitle = await translateToZh(originalTitle);
          await renameConversation(id, zhTitle);
          state.history[id] = {
            originalTitle,
            zhTitle,
            translatedAt: Date.now(),
            reverted: false,
          };
          failures.delete(id);
          persist();
          converted++;
          lastError = null;
          await delay(TRANSLATE_PACING_MS);
        } catch (err) {
          const prevCount = failInfo?.count || 0;
          failures.set(id, {
            count: prevCount + 1,
            nextRetryAt: Date.now() + RETRY_COOLDOWN_MS,
          });
          lastError = err?.message || String(err);
          console.error('[agy-zh-title] translate/rename failed:', id, lastError);
        }
      }

      lastDbStamp = getDbStamp(dbPath);
      return { skipped: false, converted, total: Object.keys(state.history).length };
    })().finally(() => {
      scanInFlight = null;
    });

    return scanInFlight;
  };

  const setEnabled = (enabled) => {
    state.enabled = Boolean(enabled);
    persist();
    if (state.enabled) {
      void scanAndTranslate({ force: true });
    }
    return getPublicState();
  };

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
    const zhTitle = item.zhTitle || (await translateToZh(item.originalTitle));
    await renameConversation(conversationId, zhTitle);
    item.zhTitle = zhTitle;
    item.translatedAt = Date.now();
    item.reverted = false;
    persist();
    lastDbStamp = getDbStamp(dbPath);
    return { ok: true, state: getPublicState() };
  };

  const getPublicState = () => {
    const entries = Object.entries(state.history)
      .map(([conversationId, item]) => ({ conversationId, ...item }))
      .sort((a, b) => (b.translatedAt || 0) - (a.translatedAt || 0));
    const activeCount = entries.filter((e) => !e.reverted).length;
    return {
      enabled: state.enabled,
      dbPath,
      statePath,
      lastScanAt,
      lastError,
      activeCount,
      totalCount: entries.length,
      items: entries,
    };
  };

  return {
    getPublicState,
    setEnabled,
    scanAndTranslate,
    revertTitle,
    reapplyTitle,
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
    .controls { display: flex; align-items: center; gap: 8px; margin-top: 10px; }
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
  <p class="sub">自动将英文会话标题翻译为自然简洁的中文。手动重命名或已恢复英文的会话不会被覆盖。</p>
  <div class="card">
    <div class="row">
      <label class="toggle">
        <input id="enabledToggle" type="checkbox" />
        <span>自动将新英文会话标题转为中文</span>
      </label>
      <span id="statusPill" class="status-pill">读取中</span>
    </div>
    <div class="controls">
      <button id="scanBtn" class="btn primary" type="button">立即扫描并转换</button>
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
      const pill = document.getElementById('statusPill');
      pill.textContent = data.enabled ? '自动转换中' : '已暂停';
      pill.className = 'status-pill ' + (data.enabled ? 'on' : 'off');
      document.getElementById('summaryText').textContent = '已转换 ' + (data.activeCount || 0) + ' 条（累计 ' + (data.totalCount || 0) + ' 条）';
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
        return '<div class="item">' +
          '<div class="item-main">' +
            '<div class="item-zh ' + (it.reverted ? 'reverted' : '') + '">' + esc(it.zhTitle) + '</div>' +
            '<div class="item-en">原英文：' + esc(it.originalTitle) + '</div>' +
          '</div>' +
          '<button class="btn" data-action="' + action + '" data-id="' + esc(it.conversationId) + '"' + (busy ? ' disabled' : '') + '>' + btnText + '</button>' +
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
    document.getElementById('list').addEventListener('click', async (e) => {
      const btn = e.target.closest('button[data-action][data-id]');
      if (!btn) return;
      btn.disabled = true;
      try {
        const endpoint = btn.dataset.action === 'revert' ? './api/revert' : './api/reapply';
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
    app.api('/api/settings', (data = {}) => controller.setEnabled(data.enabled), 'POST');
    app.api('/api/scan', () => controller.scanAndTranslate({ force: true, ignoreEnabled: true }), 'POST');
    app.api('/api/revert', (data = {}) => controller.revertTitle(data.conversationId), 'POST');
    app.api('/api/reapply', (data = {}) => controller.reapplyTitle(data.conversationId), 'POST');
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
