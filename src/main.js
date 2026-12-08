import './styles/app.css';
import { formatLocalDate } from './core/date.js';
import { purgeOrphanPhotos } from './core/storage.js';
import { createAppStore } from './state/app-state.js';
import {
  escapeHtml,
  showToast,
  setVisible,
  openConfirmDialog,
  formatChineseWeekday,
} from './ui/components.js';
import { renderHomeTab } from './ui/home-tab.js';
import { renderCalendarTab } from './ui/calendar-tab.js';
import { renderSettingsTab } from './ui/settings-tab.js';

const TABS = Object.freeze([
  {
    key: 'home',
    label: '打卡',
    icon: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="9"/><polyline points="12 7 12 12 15.5 14"/></svg>`,
  },
  {
    key: 'calendar',
    label: '日历',
    icon: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3" y="4" width="18" height="18" rx="2"/><line x1="16" y1="2" x2="16" y2="6"/><line x1="8" y1="2" x2="8" y2="6"/><line x1="3" y1="10" x2="21" y2="10"/></svg>`,
  },
  {
    key: 'settings',
    label: '设置',
    icon: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09a1.65 1.65 0 0 0-1-1.51 1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09a1.65 1.65 0 0 0 1.51-1 1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33h.01a1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51h.01a1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82v.01a1.65 1.65 0 0 0 1.51 1H21a2 2 0 1 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z"/></svg>`,
  },
]);

const TAB_TITLES = {
  home: '打卡记工时',
  calendar: '工时日历',
  settings: '设置',
};

async function registerPwaUpdateWatcher(store) {
  try {
    const mod = await import('virtual:pwa-register');
    if (typeof mod?.registerSW === 'function') {
      const updateSW = mod.registerSW({
        immediate: true,
        onNeedRefresh() {
          store.notifyPwaUpdateAvailable(updateSW);
        },
        onOfflineReady() {
          // App cached cleanly for offline use; no intrusive banner needed.
        },
      });
    }
  } catch {
    // Running outside Vite PWA plugin context; safely ignore.
  }
}

async function bootstrap() {
  const rootEl = document.getElementById('app');
  if (!rootEl) {
    return;
  }

  const store = createAppStore();
  window.__workhoursStore = store;

  let activeTab = 'home';
  let lastSettingsSnapshot = null;
  let refreshing = false;

  // Mount static 3-Tab shell
  rootEl.innerHTML = `
    <div class="app-shell">
      <header class="app-header">
        <div>
          <h1 class="app-title" data-role="header-title">打卡记工时</h1>
          <div class="app-subtitle" data-role="header-subtitle"></div>
        </div>
        <button type="button" class="btn btn-ghost btn-sm header-refresh-btn" data-role="header-refresh" data-testid="btn-header-refresh" aria-label="刷新最新数据">刷新</button>
      </header>
      <div class="pwa-banner" data-testid="pwa-update-banner" hidden style="display:none;">
        <span>发现新版本，点击刷新更新</span>
        <div style="display:flex;gap:6px;flex-shrink:0;">
          <button type="button" class="btn btn-sm" data-action="pwa-refresh">立即更新</button>
          <button type="button" class="btn btn-ghost btn-sm" data-action="pwa-dismiss">稍后</button>
        </div>
      </div>
      <main class="app-main" data-role="tab-content"></main>
      <nav class="tab-bar" aria-label="主导航">
        ${TABS.map(
          (t) => `
            <button
              type="button"
              class="tab-btn${t.key === activeTab ? ' active' : ''}"
              data-tab="${t.key}"
              data-testid="tab-${t.key}"
              aria-current="${t.key === activeTab ? 'page' : 'false'}"
            >
              ${t.icon}
              <span>${escapeHtml(t.label)}</span>
            </button>
          `,
        ).join('')}
      </nav>
    </div>
  `;

  const headerTitleEl = rootEl.querySelector('[data-role="header-title"]');
  const headerSubtitleEl = rootEl.querySelector('[data-role="header-subtitle"]');
  const headerRefreshBtn = rootEl.querySelector('[data-role="header-refresh"]');
  const pwaBannerEl = rootEl.querySelector('[data-testid="pwa-update-banner"]');
  const mainEl = rootEl.querySelector('[data-role="tab-content"]');
  const tabBtns = Array.from(rootEl.querySelectorAll('.tab-btn'));

  headerRefreshBtn.addEventListener('click', async () => {
    if (refreshing || store.getState().saving) return;
    if (store.hasPendingDraft) {
      const proceed = await openConfirmDialog({
        title: '确认刷新数据',
        message: '当前有正在编辑的弹窗或未提交内容。刷新将重新读取本机已保存记录，不会清空任何数据，是否继续？',
        confirmText: '继续刷新',
      });
      if (!proceed) return;
    }

    refreshing = true;
    headerRefreshBtn.disabled = true;
    headerRefreshBtn.textContent = '刷新中…';
    try {
      await store.reloadFromDb();
      lastSettingsSnapshot = null;
      renderActiveTab(true);
      showToast('已刷新最新数据', 'success', 2000);
    } catch {
      showToast('刷新失败，请稍后重试', 'error');
    } finally {
      refreshing = false;
      headerRefreshBtn.disabled = false;
      headerRefreshBtn.textContent = '刷新';
    }
  });

  pwaBannerEl.querySelector('[data-action="pwa-refresh"]').addEventListener('click', () => {
    store.triggerPwaUpdate();
  });

  pwaBannerEl.querySelector('[data-action="pwa-dismiss"]').addEventListener('click', () => {
    store.dismissPwaUpdateBanner();
  });

  function updateShellHeaderAndBanner(state) {
    const todayDate = state.todayDate || formatLocalDate(new Date(state.nowMs || Date.now()));
    headerTitleEl.textContent = TAB_TITLES[activeTab] || '打卡记工时';
    headerSubtitleEl.textContent = `${todayDate} ${formatChineseWeekday(todayDate, true)}`;
    setVisible(headerRefreshBtn, activeTab === 'home' || activeTab === 'calendar');
    setVisible(pwaBannerEl, Boolean(state.showPwaUpdateBanner));

    for (const btn of tabBtns) {
      const isCurrent = btn.dataset.tab === activeTab;
      btn.classList.toggle('active', isCurrent);
      btn.setAttribute('aria-current', isCurrent ? 'page' : 'false');
    }
  }

  function renderActiveTab(force = false) {
    const state = store.getState();
    updateShellHeaderAndBanner(state);

    if (activeTab === 'home') {
      renderHomeTab(mainEl, store);
      return;
    }

    if (activeTab === 'calendar') {
      renderCalendarTab(mainEl, store);
      return;
    }

    if (activeTab === 'settings') {
      const settingsChanged =
        force ||
        !lastSettingsSnapshot ||
        lastSettingsSnapshot.settings !== state.settings ||
        lastSettingsSnapshot.dayOverrides !== state.dayOverrides ||
        lastSettingsSnapshot.locations !== state.locations ||
        lastSettingsSnapshot.photoStats !== state.photoStats ||
        lastSettingsSnapshot.records !== state.records;

      if (settingsChanged) {
        lastSettingsSnapshot = {
          settings: state.settings,
          dayOverrides: state.dayOverrides,
          locations: state.locations,
          photoStats: state.photoStats,
          records: state.records,
        };
        renderSettingsTab(mainEl, store);
      }
    }
  }

  for (const btn of tabBtns) {
    btn.addEventListener('click', () => {
      const nextTab = btn.dataset.tab;
      if (!nextTab || nextTab === activeTab) return;
      activeTab = nextTab;
      lastSettingsSnapshot = null;
      renderActiveTab(true);
      window.scrollTo({ top: 0, behavior: 'instant' });
    });
  }

  store.subscribe(() => {
    renderActiveTab(false);
  });

  try {
    await purgeOrphanPhotos().catch(() => {});
    await store.init();
  } catch (err) {
    console.error('Failed to initialize app store:', err);
    showToast('本地数据初始化失败，请重试刷新页面', 'error', 4500);
  }

  renderActiveTab(true);
  registerPwaUpdateWatcher(store);
}

bootstrap();
