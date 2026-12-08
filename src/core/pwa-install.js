/**
 * PWA install prompt controller (Android/Chrome beforeinstallprompt + iOS Safari guide).
 * Never auto-prompts; waits for explicit user action on the Settings install card.
 */

export function isStandaloneMode(
  win = typeof window !== 'undefined' ? window : null,
  nav = typeof navigator !== 'undefined' ? navigator : null,
) {
  try {
    if (nav && nav.standalone === true) {
      return true;
    }
    if (win && typeof win.matchMedia === 'function') {
      if (win.matchMedia('(display-mode: standalone)').matches) {
        return true;
      }
    }
  } catch {
    // ignore unsupported environments
  }
  return false;
}

export function isIosDeviceForPwa(nav = typeof navigator !== 'undefined' ? navigator : null) {
  if (!nav) return false;
  const ua = String(nav.userAgent || '');
  if (/iPhone|iPad|iPod/i.test(ua)) return true;
  return /Macintosh/i.test(ua) && Number(nav.maxTouchPoints) > 1;
}

export function createPwaInstallController({
  win = typeof window !== 'undefined' ? window : null,
  nav = typeof navigator !== 'undefined' ? navigator : null,
} = {}) {
  let deferredPrompt = null;
  let installed = false;
  let listenersBound = false;
  const listeners = new Set();

  function notify() {
    const snap = getState();
    for (const fn of listeners) {
      try {
        fn(snap);
      } catch {
        // isolate subscriber errors
      }
    }
  }

  function getState() {
    const standalone = installed || isStandaloneMode(win, nav);
    const isIos = isIosDeviceForPwa(nav);
    let mode = 'unsupported';
    if (standalone) {
      mode = 'installed';
    } else if (deferredPrompt) {
      mode = 'prompt';
    } else if (isIos) {
      mode = 'ios_guide';
    }
    return {
      isStandalone: standalone,
      canPromptInstall: !standalone && Boolean(deferredPrompt),
      isIos,
      mode,
    };
  }

  function onBeforeInstallPrompt(ev) {
    if (!ev) return;
    if (typeof ev.preventDefault === 'function') {
      ev.preventDefault();
    }
    deferredPrompt = ev;
    notify();
  }

  function onAppInstalled() {
    deferredPrompt = null;
    installed = true;
    notify();
  }

  function initListeners() {
    if (listenersBound || !win || typeof win.addEventListener !== 'function') {
      return;
    }
    listenersBound = true;
    win.addEventListener('beforeinstallprompt', onBeforeInstallPrompt);
    win.addEventListener('appinstalled', onAppInstalled);
  }

  async function promptInstall() {
    if (!deferredPrompt || typeof deferredPrompt.prompt !== 'function') {
      return {
        ok: false,
        outcome: 'unavailable',
        message: '当前浏览器不支持一键安装，请用 Chrome / Safari 打开',
      };
    }
    const promptEvt = deferredPrompt;
    deferredPrompt = null;
    try {
      await promptEvt.prompt();
      const choice = await promptEvt.userChoice;
      if (choice?.outcome === 'accepted') {
        installed = true;
        notify();
        return { ok: true, outcome: 'accepted', message: '已安装' };
      }
      notify();
      return { ok: false, outcome: 'dismissed', message: '已取消' };
    } catch {
      notify();
      return { ok: false, outcome: 'error', message: '已取消' };
    }
  }

  function subscribe(fn) {
    if (typeof fn !== 'function') return () => {};
    listeners.add(fn);
    return () => {
      listeners.delete(fn);
    };
  }

  function destroy() {
    if (listenersBound && win && typeof win.removeEventListener === 'function') {
      win.removeEventListener('beforeinstallprompt', onBeforeInstallPrompt);
      win.removeEventListener('appinstalled', onAppInstalled);
      listenersBound = false;
    }
    listeners.clear();
  }

  return {
    initListeners,
    getState,
    promptInstall,
    subscribe,
    destroy,
  };
}

export const pwaInstallController = createPwaInstallController();
