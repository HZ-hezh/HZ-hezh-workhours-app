import './styles/app.css';
import { formatLocalDate } from './core/date.js';
import {
  purgeOrphanPhotos,
  hasInitializedProfiles,
  listProfiles,
  getActiveProfile,
  detectLegacySingleUserData,
  createUserProfile,
  switchUserProfile,
  deleteUserProfile,
  setActiveDbName,
} from './core/storage.js';
import { createAppStore } from './state/app-state.js';
import {
  escapeHtml,
  showToast,
  setVisible,
  openSheet,
  openConfirmDialog,
  formatChineseWeekday,
} from './ui/components.js';
import { renderHomeTab } from './ui/home-tab.js';
import { renderCalendarTab } from './ui/calendar-tab.js';
import { renderSettingsTab } from './ui/settings-tab.js';
import { pwaInstallController } from './core/pwa-install.js';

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

/**
 * First-run modal prompting user to create their initial person profile by name only.
 * Only shown on a clean install with zero legacy records; existing users migrate automatically.
 */
function openFirstRunProfileModal() {
  return new Promise((resolve) => {
    const backdrop = document.createElement('div');
    backdrop.className = 'modal-backdrop';
    backdrop.dataset.testid = 'first-run-profile-modal';

    const modal = document.createElement('div');
    modal.className = 'modal';
    modal.setAttribute('role', 'dialog');
    modal.setAttribute('aria-modal', 'true');
    modal.innerHTML = `
      <h3>选择或新建使用人</h3>
      <p>多人共用手机时，每人单独保存打卡记录、照片与设置，互不串数据。只需填写名字，无需账号密码。</p>
      <div class="form-row">
        <label class="form-label" for="first-profile-name">使用人名字</label>
        <input id="first-profile-name" type="text" class="input" placeholder="如：张三" maxlength="20" data-testid="first-profile-name-input" />
      </div>
      <div class="modal-actions">
        <button type="button" class="btn btn-primary btn-block" data-testid="btn-first-profile-confirm">开始记工时</button>
      </div>
    `;

    backdrop.appendChild(modal);
    document.body.appendChild(backdrop);

    const inputEl = modal.querySelector('#first-profile-name');
    const confirmBtn = modal.querySelector('[data-testid="btn-first-profile-confirm"]');

    const submit = async () => {
      const name = (inputEl.value || '').trim() || '默认人员';
      confirmBtn.disabled = true;
      try {
        const profile = await createUserProfile(name, { activate: true, useLegacyDb: true });
        backdrop.remove();
        resolve(profile);
      } catch (err) {
        confirmBtn.disabled = false;
        showToast(err?.message || '新建使用人失败', 'error');
      }
    };

    confirmBtn.addEventListener('click', submit);
    inputEl.addEventListener('keydown', (ev) => {
      if (ev.key === 'Enter') submit();
    });
    window.setTimeout(() => inputEl?.focus?.(), 40);
  });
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
        <div class="app-header-left">
          <h1 class="app-title" data-role="header-title">打卡记工时</h1>
          <div class="app-subtitle" data-role="header-subtitle"></div>
        </div>
        <div class="app-header-actions">
          <button type="button" class="btn btn-ghost btn-sm header-profile-btn" data-role="profile-switcher" data-testid="btn-profile-switcher" aria-label="切换使用人">人员</button>
          <button type="button" class="btn btn-ghost btn-sm header-refresh-btn" data-role="header-refresh" data-testid="btn-header-refresh" aria-label="刷新最新数据">刷新</button>
        </div>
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

  const shellEl = rootEl.querySelector('.app-shell');
  const headerTitleEl = rootEl.querySelector('[data-role="header-title"]');
  const headerSubtitleEl = rootEl.querySelector('[data-role="header-subtitle"]');
  const headerProfileBtn = rootEl.querySelector('[data-role="profile-switcher"]');
  const headerRefreshBtn = rootEl.querySelector('[data-role="header-refresh"]');
  const pwaBannerEl = rootEl.querySelector('[data-testid="pwa-update-banner"]');
  const mainEl = rootEl.querySelector('[data-role="tab-content"]');
  const tabBtns = Array.from(rootEl.querySelectorAll('.tab-btn'));

  async function reloadActiveProfileData({ syncWorkerName = null } = {}) {
    await purgeOrphanPhotos().catch(() => {});
    await store.reloadFromDb();
    if (
      typeof syncWorkerName === 'string' &&
      syncWorkerName.trim() &&
      !(store.getState().settings?.workerName || '').trim()
    ) {
      await store.updateSettings({ workerName: syncWorkerName.trim() }).catch(() => {});
    }
    lastSettingsSnapshot = null;
    renderActiveTab(true);
  }

  function openProfileManagerSheet() {
    let sheetRef = null;
    const bodyEl = document.createElement('div');
    bodyEl.style.display = 'flex';
    bodyEl.style.flexDirection = 'column';
    bodyEl.style.gap = '14px';

    const renderList = () => {
      const profiles = listProfiles();
      const active = getActiveProfile();

      bodyEl.innerHTML = `
        <div class="settings-hint">每人使用独立本地数据库，切换人员后仅显示该人的打卡记录、照片与设置，互不串数据。</div>
        <div class="settings-card" data-role="profile-list-card"></div>
        <div class="settings-card">
          <div class="form-row">
            <label class="form-label" for="new-profile-name">新建人员（仅需名字）</label>
            <div style="display:flex;gap:8px;min-width:0;">
              <input id="new-profile-name" type="text" class="input" placeholder="如：李四" maxlength="20" data-testid="new-profile-name-input" />
              <button type="button" class="btn btn-primary btn-sm" style="flex-shrink:0;" data-testid="btn-add-profile">新建并切换</button>
            </div>
          </div>
        </div>
      `;

      const listCard = bodyEl.querySelector('[data-role="profile-list-card"]');
      if (profiles.length === 0) {
        listCard.innerHTML = `<div class="empty-state" style="padding:12px;">暂无人员，请在下方新建使用人</div>`;
      } else {
        for (const prof of profiles) {
          const isCurrent = active && active.id === prof.id;
          const row = document.createElement('div');
          row.className = 'list-row';
          row.dataset.testid = 'profile-list-row';
          row.dataset.profileName = prof.name;
          row.innerHTML = `
            <div style="min-width:0;display:flex;align-items:center;gap:8px;">
              <strong style="font-size:15px;">${escapeHtml(prof.name)}</strong>
              ${isCurrent ? '<span class="tag tag-gps">当前</span>' : ''}
            </div>
            <div style="display:flex;align-items:center;gap:6px;flex-shrink:0;">
              ${
                !isCurrent
                  ? `<button type="button" class="btn btn-primary btn-sm" data-action="switch-profile" data-testid="btn-switch-profile">切换</button>`
                  : ''
              }
              <button type="button" class="btn btn-danger btn-sm" data-action="delete-profile" data-testid="btn-delete-profile">删除</button>
            </div>
          `;

          const switchBtn = row.querySelector('[data-action="switch-profile"]');
          if (switchBtn) {
            switchBtn.addEventListener('click', async () => {
              if (store.getState().saving) return;
              try {
                switchBtn.disabled = true;
                await switchUserProfile(prof.id);
                await reloadActiveProfileData();
                showToast(`已切换为「${prof.name}」`, 'success', 2400);
                sheetRef?.close();
              } catch (err) {
                switchBtn.disabled = false;
                showToast(err?.message || '切换人员失败', 'error');
              }
            });
          }

          row.querySelector('[data-action="delete-profile"]').addEventListener('click', async () => {
            const ok = await openConfirmDialog({
              title: `删除人员「${prof.name}」`,
              message: `确定永久删除「${prof.name}」的全部本地打卡记录、照片和设置吗？此操作不可撤销，不会影响其他人的数据。`,
              confirmText: '确认删除',
              cancelText: '取消',
              danger: true,
            });
            if (!ok) return;
            try {
              const res = await deleteUserProfile(prof.id);
              showToast(`已删除「${prof.name}」的数据`, 'success', 2600);
              if (res.needsSetup) {
                sheetRef?.close();
                const created = await openFirstRunProfileModal();
                await reloadActiveProfileData({ syncWorkerName: created.name });
                return;
              }
              await reloadActiveProfileData();
              renderList();
            } catch (err) {
              showToast(err?.message || '删除人员失败', 'error');
            }
          });

          listCard.appendChild(row);
        }
      }

      const nameInp = bodyEl.querySelector('#new-profile-name');
      const addBtn = bodyEl.querySelector('[data-testid="btn-add-profile"]');
      const handleCreate = async () => {
        const name = (nameInp.value || '').trim();
        if (!name) {
          showToast('请先输入使用人名字', 'warning');
          return;
        }
        addBtn.disabled = true;
        try {
          const created = await createUserProfile(name, { activate: true });
          await reloadActiveProfileData({ syncWorkerName: created.name });
          showToast(`已新建并切换为「${created.name}」`, 'success', 2400);
          sheetRef?.close();
        } catch (err) {
          addBtn.disabled = false;
          showToast(err?.message || '新建人员失败', 'error');
        }
      };

      addBtn.addEventListener('click', handleCreate);
      nameInp.addEventListener('keydown', (ev) => {
        if (ev.key === 'Enter') handleCreate();
      });
    };

    renderList();
    sheetRef = openSheet({
      title: '切换 / 管理使用人',
      bodyEl,
    });
    return sheetRef;
  }

  window.__openProfileSwitcher = openProfileManagerSheet;
  headerProfileBtn.addEventListener('click', openProfileManagerSheet);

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
    const activeProfile = getActiveProfile();
    shellEl.dataset.activeTab = activeTab;
    headerTitleEl.textContent = TAB_TITLES[activeTab] || '打卡记工时';
    headerSubtitleEl.textContent = `${todayDate} ${formatChineseWeekday(todayDate, true)}`;
    headerProfileBtn.textContent = activeProfile ? `${activeProfile.name} ▾` : '选择人员 ▾';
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

  const switchToTab = (nextTab) => {
    if (!nextTab || nextTab === activeTab) return;
    activeTab = nextTab;
    lastSettingsSnapshot = null;
    renderActiveTab(true);
    window.scrollTo({ top: 0, behavior: 'instant' });
  };

  const tabBarEl = rootEl.querySelector('.tab-bar');
  const scrubPill = document.createElement('div');
  scrubPill.className = 'tab-scrub-pill';
  scrubPill.setAttribute('aria-hidden', 'true');
  tabBarEl?.prepend(scrubPill);

  let scrubActive = false;
  let scrubLongPressTimer = null;
  let scrubStartX = 0;
  let scrubStartY = 0;
  let scrubMoved = false;
  let suppressTabClickUntil = 0;

  const getTabIndexAtClientX = (clientX) => {
    if (!tabBarEl) return -1;
    const rect = tabBarEl.getBoundingClientRect();
    if (rect.width <= 0) return -1;
    const rel = Math.max(0, Math.min(rect.width - 0.01, clientX - rect.left));
    const idx = Math.floor((rel / rect.width) * tabBtns.length);
    return Math.max(0, Math.min(tabBtns.length - 1, idx));
  };

  const positionScrubPill = (clientX, snapToIndex = -1) => {
    if (!tabBarEl || !scrubPill) return;
    const rect = tabBarEl.getBoundingClientRect();
    const count = tabBtns.length || 3;
    const slotW = (rect.width - 16) / count;
    let leftPx;
    if (snapToIndex >= 0) {
      leftPx = 8 + snapToIndex * slotW;
    } else {
      const raw = clientX - rect.left - slotW / 2;
      leftPx = Math.max(8, Math.min(rect.width - 8 - slotW, raw));
    }
    scrubPill.style.width = `${slotW}px`;
    scrubPill.style.transform = `translate3d(${leftPx}px, 0, 0)`;
  };

  const beginScrub = (clientX) => {
    if (scrubActive || !tabBarEl) return;
    scrubActive = true;
    tabBarEl.classList.add('tab-bar-scrubbing');
    positionScrubPill(clientX);
    try {
      navigator.vibrate?.(10);
    } catch {
      // ignore
    }
  };

  const moveScrub = (clientX) => {
    if (!scrubActive) return;
    positionScrubPill(clientX);
    const idx = getTabIndexAtClientX(clientX);
    const targetTab = tabBtns[idx]?.dataset.tab;
    if (targetTab && targetTab !== activeTab) {
      switchToTab(targetTab);
      try {
        navigator.vibrate?.(6);
      } catch {
        // ignore
      }
    }
  };

  const endScrub = (clientX) => {
    if (scrubLongPressTimer !== null) {
      window.clearTimeout(scrubLongPressTimer);
      scrubLongPressTimer = null;
    }
    if (!scrubActive || !tabBarEl) return;
    const idx = getTabIndexAtClientX(clientX);
    if (idx >= 0) {
      positionScrubPill(clientX, idx);
      const targetTab = tabBtns[idx]?.dataset.tab;
      if (targetTab && targetTab !== activeTab) {
        switchToTab(targetTab);
      }
    }
    scrubActive = false;
    suppressTabClickUntil = Date.now() + 300;
    tabBarEl.classList.remove('tab-bar-scrubbing');
  };

  if (tabBarEl) {
    // Touch support (iOS & Android)
    tabBarEl.addEventListener(
      'touchstart',
      (ev) => {
        if (ev.touches.length !== 1) return;
        const t = ev.touches[0];
        scrubStartX = t.clientX;
        scrubStartY = t.clientY;
        scrubMoved = false;
        if (scrubLongPressTimer !== null) window.clearTimeout(scrubLongPressTimer);
        scrubLongPressTimer = window.setTimeout(() => {
          scrubLongPressTimer = null;
          beginScrub(scrubStartX);
        }, 180);
      },
      { passive: true },
    );

    tabBarEl.addEventListener(
      'touchmove',
      (ev) => {
        if (ev.touches.length !== 1) return;
        const t = ev.touches[0];
        const dx = Math.abs(t.clientX - scrubStartX);
        const dy = Math.abs(t.clientY - scrubStartY);
        if (!scrubActive && dx > 10 && dx > dy) {
          if (scrubLongPressTimer !== null) {
            window.clearTimeout(scrubLongPressTimer);
            scrubLongPressTimer = null;
          }
          scrubMoved = true;
          beginScrub(t.clientX);
        }
        if (scrubActive) {
          ev.preventDefault();
          scrubMoved = true;
          moveScrub(t.clientX);
        }
      },
      { passive: false },
    );

    tabBarEl.addEventListener('touchend', (ev) => {
      const t = ev.changedTouches?.[0];
      endScrub(t ? t.clientX : scrubStartX);
    });
    tabBarEl.addEventListener('touchcancel', () => endScrub(scrubStartX));

    // Mouse / Pointer support (Desktop Chrome/Edge mobile emulation & trackpad)
    let mouseDownOnBar = false;
    tabBarEl.addEventListener('mousedown', (ev) => {
      if (ev.button !== 0) return;
      mouseDownOnBar = true;
      scrubStartX = ev.clientX;
      scrubStartY = ev.clientY;
      scrubMoved = false;
      if (scrubLongPressTimer !== null) window.clearTimeout(scrubLongPressTimer);
      scrubLongPressTimer = window.setTimeout(() => {
        scrubLongPressTimer = null;
        if (mouseDownOnBar) beginScrub(scrubStartX);
      }, 180);
    });

    window.addEventListener('mousemove', (ev) => {
      if (!mouseDownOnBar) return;
      const dx = Math.abs(ev.clientX - scrubStartX);
      const dy = Math.abs(ev.clientY - scrubStartY);
      if (!scrubActive && dx > 10 && dx > dy) {
        if (scrubLongPressTimer !== null) {
          window.clearTimeout(scrubLongPressTimer);
          scrubLongPressTimer = null;
        }
        scrubMoved = true;
        beginScrub(ev.clientX);
      }
      if (scrubActive) {
        ev.preventDefault();
        scrubMoved = true;
        moveScrub(ev.clientX);
      }
    });

    window.addEventListener('mouseup', (ev) => {
      if (!mouseDownOnBar) return;
      mouseDownOnBar = false;
      endScrub(ev.clientX);
    });
  }

  for (const btn of tabBtns) {
    btn.addEventListener('click', () => {
      if (Date.now() < suppressTabClickUntil || scrubMoved) {
        scrubMoved = false;
        return;
      }
      switchToTab(btn.dataset.tab);
    });
  }

  store.subscribe(() => {
    renderActiveTab(false);
  });

  // Listen to beforeinstallprompt (store without auto-prompting) & appinstalled
  pwaInstallController.initListeners();
  window.__pwaInstallController = pwaInstallController;
  pwaInstallController.subscribe(() => {
    if (activeTab === 'settings') {
      lastSettingsSnapshot = null;
      renderActiveTab(true);
    }
  });

  // Multi-person profile boot & zero-loss legacy migration
  let createdInitialProfile = null;
  try {
    if (!hasInitializedProfiles()) {
      const legacy = await detectLegacySingleUserData();
      if (legacy.hasData) {
        await createUserProfile(legacy.workerName || '默认人员', {
          activate: true,
          useLegacyDb: true,
        });
      } else {
        createdInitialProfile = await openFirstRunProfileModal();
      }
    } else {
      const active = getActiveProfile();
      if (active?.dbName) {
        await setActiveDbName(active.dbName);
      }
    }
  } catch (err) {
    console.error('Failed to initialize user profiles:', err);
  }

  try {
    await purgeOrphanPhotos().catch(() => {});
    await store.init();
    if (
      createdInitialProfile?.name &&
      !(store.getState().settings?.workerName || '').trim()
    ) {
      await store.updateSettings({ workerName: createdInitialProfile.name }).catch(() => {});
    }
  } catch (err) {
    console.error('Failed to initialize app store:', err);
    showToast('本地数据初始化失败，请重试刷新页面', 'error', 4500);
  }

  renderActiveTab(true);
  registerPwaUpdateWatcher(store);
}

bootstrap();
