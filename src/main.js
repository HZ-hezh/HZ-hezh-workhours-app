import './styles/app.css';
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
import { deriveRecordStatus, getRecordSegments, RECORD_STATUS } from './core/status.js';
import { createAppStore } from './state/app-state.js';
import {
  escapeHtml,
  showToast,
  setVisible,
  openSheet,
  openConfirmDialog,
} from './ui/components.js';
import { renderHomeTab, punchToday } from './ui/home-tab.js';
import { pwaInstallController } from './core/pwa-install.js';

import { icons } from './ui/icons.js';
import { animateNavigation, animateNewProfile, bindDock } from './ui/motion.js';

const TABS = [
  { key: 'calendar', label: '日历', icon: icons.cal },
  { key: 'home', label: '打卡', icon: icons.camera },
  { key: 'settings', label: '设置', icon: icons.gear },
];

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
  let syncDock = () => {};
  const panels = new Map();
  let destination = 'home';
  let renderCalendarTab, renderSettingsTab;
  let navigationId = 0;
  let refreshing = false;

  // Mount static 3-Tab shell
  rootEl.innerHTML = `
    <div class="app-shell">
      <div class="page-content">
        <header class="app-header">
          <button type="button" class="round-btn prev" data-role="back" aria-label="返回打卡">${icons.next}</button>
          <h1>设置</h1>
          <button type="button" class="profile-btn" data-testid="btn-profile-switcher" data-role="profile-switcher" aria-label="切换使用人">
            ${icons.person}<span></span>${icons.down}
          </button>
          <button type="button" class="round-btn" data-role="header-refresh" data-testid="btn-header-refresh" aria-label="刷新最新数据">${icons.refresh}</button>
        </header>
      <div class="pwa-banner" data-testid="pwa-update-banner" hidden style="display:none;">
        <span>发现新版本，点击刷新更新</span>
        <div style="display:flex;gap:6px;flex-shrink:0;">
          <button type="button" class="btn btn-sm" data-action="pwa-refresh">立即更新</button>
          <button type="button" class="btn btn-ghost btn-sm" data-action="pwa-dismiss">稍后</button>
        </div>
      </div>
      <main class="app-main" data-role="tab-content"></main>
      </div>
      <nav class="tab-bar" aria-label="主导航">
        ${TABS.map(
          (t) => `
            <button
              type="button"
              class="tab-btn${t.key === activeTab ? ' active' : ''}"
              aria-label="${t.label}"
              data-tab="${t.key}"
              data-testid="tab-${t.key}"
              aria-current="${t.key === activeTab ? 'page' : 'false'}"
            >
              <span class="tab-icon">${t.icon}<span class="tab-label" aria-hidden="true"></span></span>
            </button>
          `,
        ).join('')}
      </nav>
    </div>
  `;

  const shellEl = rootEl.querySelector('.app-shell');
  const pageEl = rootEl.querySelector('.page-content');
  const headerProfileBtn = rootEl.querySelector('[data-role="profile-switcher"]');
  const headerRefreshBtn = rootEl.querySelector('[data-role="header-refresh"]');
  const pwaBannerEl = rootEl.querySelector('[data-testid="pwa-update-banner"]');
  let mainEl = rootEl.querySelector('[data-role="tab-content"]');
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
    panels.clear();
    renderActiveTab();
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
        <button class="add-person" aria-expanded="false"><b>+</b>添加人员</button>
        <div class="settings-card new-person" hidden>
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
      const toggle = bodyEl.querySelector('.add-person');
      const form = bodyEl.querySelector('.new-person');
      toggle.onclick = () => {
        form.hidden = !form.hidden;
        toggle.setAttribute('aria-expanded', String(!form.hidden));
        if (!form.hidden) {
          if (!matchMedia('(prefers-reduced-motion: reduce)').matches) {
            form.animate([{ opacity: 0, transform: 'scale(.93)' }, { opacity: 1, transform: 'none' }], 360);
            sheetRef.sheetEl.animate([{ transform: 'translateY(100px)' }, { transform: 'none' }], 360);
          }
          nameInp.focus();
        }
      };
      const handleCreate = async () => {
        if (addBtn.disabled) return;
        const start = addBtn.getBoundingClientRect();
        const name = (nameInp.value || '').trim();
        if (!name) {
          showToast('请先输入使用人名字', 'warning');
          return;
        }
        addBtn.disabled = true;
        try {
          const created = await createUserProfile(name, { activate: true });
          await reloadActiveProfileData({ syncWorkerName: created.name });
          animateNewProfile(start, headerProfileBtn, created.name);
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
    headerRefreshBtn.setAttribute('aria-busy', 'true');
    try {
      await store.reloadFromDb();
      panels.clear();
      renderActiveTab();
      showToast('已刷新最新数据', 'success', 2000);
    } catch {
      showToast('刷新失败，请稍后重试', 'error');
    } finally {
      refreshing = false;
      headerRefreshBtn.disabled = false;
      headerRefreshBtn.removeAttribute('aria-busy');
    }
  });

  pwaBannerEl.querySelector('[data-action="pwa-refresh"]').addEventListener('click', () => {
    store.triggerPwaUpdate();
  });

  pwaBannerEl.querySelector('[data-action="pwa-dismiss"]').addEventListener('click', () => {
    store.dismissPwaUpdateBanner();
  });

  function updatePageLight() {
    const hour = new Date(store.getNowMs()).getHours();
    document.documentElement.dataset.light = hour < 6 || hour >= 18 ? 'night'
      : hour < 11 ? 'morning' : 'noon';
  }
  updatePageLight();
  setInterval(updatePageLight, 60000);
  document.addEventListener('visibilitychange', updatePageLight);

  function updateShellHeaderAndBanner(state) {
    updatePageLight();
    const record = state.recordsByDate?.[state.todayDate];
    document.documentElement.dataset.punch = state.activeScan?.activeCount > 0 ? 'active'
      : record && deriveRecordStatus(record, store.getNowMs()) === RECORD_STATUS.COMPLETE ? 'complete' : 'idle';
    shellEl.dataset.activeTab = activeTab;
    const name = getActiveProfile()?.name || '选择人员';
    headerProfileBtn.querySelector('span').textContent = name;
    headerProfileBtn.setAttribute('aria-label', `切换使用人，当前${name}`);
    setVisible(pwaBannerEl, Boolean(state.showPwaUpdateBanner));

    for (const btn of tabBtns) {
      const isCurrent = btn.dataset.tab === activeTab;
      if (btn.dataset.tab === 'home') {
        const inProgress = state.activeScan?.activeCount > 0;
        const today = state.recordsByDate?.[state.todayDate];
        const complete = today && deriveRecordStatus(today, store.getNowMs()) === RECORD_STATUS.COMPLETE;
        const segments = today ? getRecordSegments(today) : [];
        const canAppend = complete || (segments.at(-1)?.clockOut && segments.some(seg => seg.deferredOut));
        const action = state.activeScan?.hasConflict ? '修复班次冲突'
          : inProgress ? '下班打卡' : canAppend ? '第 ' + (segments.length + 1) + ' 段打卡' : '上班打卡';
        btn.setAttribute('aria-label', isCurrent ? action : '返回打卡');
        btn.querySelector('.tab-label').textContent = action;
      }
      btn.classList.toggle('active', isCurrent);
      btn.setAttribute('aria-current', isCurrent ? 'page' : 'false');
    }
    syncDock();
  }

  function renderActiveTab() {
    updateShellHeaderAndBanner(store.getState());
    if (activeTab === 'home') renderHomeTab(mainEl, store);
    else if (activeTab === 'calendar') renderCalendarTab(mainEl, store);
    else renderSettingsTab(mainEl, store);
  }

  const navigate = async (nextTab, button) => {
    if (destination === nextTab) return;
    destination = nextTab;
    const id = ++navigationId;
    const icon = button.querySelector('.tab-icon').getBoundingClientRect();
    const origin = { x: icon.left + icon.width / 2, y: icon.top + icon.height / 2 };
    try {
      if (nextTab === 'calendar' && !renderCalendarTab) {
        ({ renderCalendarTab } = await import('./ui/calendar-tab.js'));
      } else if (nextTab === 'settings' && !renderSettingsTab) {
        ({ renderSettingsTab } = await import('./ui/settings-tab.js'));
      }
    } catch {
      if (navigationId === id) {
        destination = activeTab;
        showToast('页面加载失败，请刷新后重试', 'error');
      }
      return;
    }
    if (navigationId !== id) return;
    if (document.querySelector('.sheet-backdrop, .modal-backdrop')) {
      destination = activeTab;
      return;
    }
    if (nextTab === activeTab) return;
    const previous = activeTab;
    if (previous !== 'home') panels.set(previous, mainEl);
    const cached = panels.get(nextTab);
    panels.delete(nextTab);
    const incoming = cached || mainEl.cloneNode(false);
    animateNavigation(pageEl, origin, previous, nextTab, () => {
      activeTab = nextTab;
      mainEl = incoming;
      pageEl.append(mainEl);
      if (cached) updateShellHeaderAndBanner(store.getState());
      else renderActiveTab();
      window.scrollTo({ top: 0, behavior: 'instant' });
    });
  };

  const homeButton = tabBtns.find((btn) => btn.dataset.tab === 'home');
  rootEl.querySelector('[data-role="back"]').onclick = () => navigate('home', homeButton);
  syncDock = bindDock(rootEl.querySelector('.tab-bar'), (btn, tap) => {
    if (document.querySelector('.sheet-backdrop, .modal-backdrop')) return;
    const next = btn.dataset.tab;
    const punch = tap && next === 'home' && activeTab === 'home' && destination === 'home';
    navigate(next, btn);
    if (punch) punchToday(store);
  });

  store.subscribe(() => {
    panels.clear();
    renderActiveTab();
  });

  // Listen to beforeinstallprompt (store without auto-prompting) & appinstalled
  pwaInstallController.initListeners();
  window.__pwaInstallController = pwaInstallController;
  pwaInstallController.subscribe(() => {
    panels.delete('settings');
    if (activeTab === 'settings') {
      panels.clear();
      renderActiveTab();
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

  renderActiveTab();
  registerPwaUpdateWatcher(store);

  // Prepare the calendar off-screen after startup. Store changes invalidate panels.
  window.requestIdleCallback?.(async () => {
    if (activeTab !== 'home' || destination !== 'home') return;
    try {
      ({ renderCalendarTab } = await import('./ui/calendar-tab.js'));
      if (activeTab === 'home' && !panels.has('calendar')) {
        const calendar = mainEl.cloneNode(false);
        renderCalendarTab(calendar, store);
        panels.set('calendar', calendar);
      }
    } catch {
      // Navigation retries loading if the connection was interrupted.
    }
  });
}

bootstrap();
