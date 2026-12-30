import { clamp, holdDelay, chargeMs, snapshotReview, createMelt } from './punch-melt.js';

let stopSuccess;
function celebrate(effect, gesture, background, reduced) {
  const listeners = new AbortController();
  function finish() {
    listeners.abort();
    effect.dispose();
    stopSuccess = null;
  }
  stopSuccess = finish;
  for (const [target, type] of [
    [window, 'resize'],
    [window, 'pointerdown'],
    [window, 'keydown'],
    [document, 'visibilitychange'],
    [reduced, 'change'],
  ]) {
    target.addEventListener(type, finish, { capture: true, signal: listeners.signal });
  }
  effect.success(gesture, background, finish);
}

export function bindPunchConfirmation({ sheet, button, submit }) {
  stopSuccess?.();
  const shell = document.querySelector('.app-shell[data-active-tab=home]');
  const dock = shell?.querySelector('[data-tab=home] .tab-icon');
  const reduced = matchMedia('(prefers-reduced-motion: reduce)');
  const listeners = new AbortController();
  const on = (el, type, handler, capture = false) =>
    el.addEventListener(type, handler, { capture, signal: listeners.signal });
  const { sheetEl, bodyEl, backdropEl } = sheet;
  let gesture, texture, frame, effect, warmTimer;
  let dirty = false;
  let saving = false,
    revision = 0;
  function warm() {
    if (listeners.signal.aborted) return;
    if (gesture || saving) {
      dirty = true;
      return;
    }
    dirty = false;
    clearTimeout(warmTimer);
    texture = null;
    const current = ++revision;
    if (!dock || reduced.matches) return;
    warmTimer = setTimeout(async () => {
      const image = await snapshotReview(sheet).catch(() => null);
      if (current === revision) texture = image;
    }, 30);
  }
  const observer = new MutationObserver(warm);
  observer.observe(bodyEl, { subtree: true, childList: true, attributes: true, characterData: true });
  observer.observe(sheetEl.querySelector('.sheet-header'), { subtree: true, childList: true });
  for (const type of ['input', 'change', 'scroll', 'load']) on(bodyEl, type, warm, true);
  warm();

  function reset() {
    cancelAnimationFrame(frame);
    effect?.dispose();
    effect = null;
    gesture = null;
    backdropEl.classList.remove('punch-holding');
    button.classList.remove('punch-press');
    button.style.removeProperty('--hold');
    if (dirty) warm();
  }
  function advance(g, now) {
    now = Math.max(g.last, now);
    const dt = Math.max(0, now - Math.max(g.last, g.down + holdDelay));
    g.last = now;
    g.elapsed = now - g.down - holdDelay;
    if (g.elapsed < 0) return;
    if (!g.started) {
      g.started = true;
      button.classList.remove('punch-press');
      if (!reduced.matches && dock) {
        effect = createMelt(shell, dock, sheet, texture);
        effect.start(g);
      }
    }
    g.p = clamp(g.p + (dt / chargeMs) * (g.inside ? 1 : -1));
    if (effect) effect.paint(g, g.p);
    else button.style.setProperty('--hold', g.p * 100 + '%');
  }
  function tick(now) {
    const g = gesture;
    advance(g, now);
    if (g.returning && !g.p) return reset();
    frame = requestAnimationFrame(tick);
  }
  function cancel() {
    const g = gesture;
    if (!g || saving || g.returning) return;
    if (!g.p || reduced.matches) return reset();
    g.last = performance.now();
    g.returning = g.left = true;
    g.inside = false;
    cancelAnimationFrame(frame);
    frame = requestAnimationFrame(tick);
  }
  function begin(event = {}) {
    if (gesture || saving || button.disabled || backdropEl.inert) return false;
    const now = performance.now();
    gesture = {
      id: event.pointerId,
      key: event.key,
      el: button,
      bounds: button.getBoundingClientRect(),
      inside: true,
      p: 0,
      down: now,
      last: now,
    };
    backdropEl.classList.add('punch-holding');
    button.classList.add('punch-press');
    frame = requestAnimationFrame(tick);
    return true;
  }
  function move(event) {
    const g = gesture;
    if (!g || g.id !== event.pointerId || g.returning || saving) return;
    const { left, right, top, bottom } = g.bounds;
    const inside =
      event.clientX >= left && event.clientX <= right && event.clientY >= top && event.clientY <= bottom;
    if (inside !== g.inside) {
      advance(g, performance.now());
      g.inside = inside;
      g.left = true;
    }
  }
  async function release(event) {
    const g = gesture;
    if (!g || g.returning || saving) return;
    if (event) move(event);
    advance(g, performance.now());
    if (!g.inside || (g.started ? g.p < 1 : g.left)) return cancel();
    saving = true;
    cancelAnimationFrame(frame);
    button.classList.remove('punch-press');
    const appearance = dock && !reduced.matches ? getComputedStyle(shell) : null;
    const background = appearance && (appearance.backgroundImage === 'none'
      ? appearance.backgroundColor
      : appearance.backgroundImage);
    let saved;
    try {
      saved = await submit();
    } finally {
      if (!saved) {
        saving = false;
        cancel();
        if (!gesture) warm();
      }
    }
    if (!saved || listeners.signal.aborted) return;
    const animate =
      gesture === g && background && !reduced.matches && shell.dataset.activeTab === 'home';
    // Transfer only the successful animation to the home screen before the sheet disposes.
    const success = animate && (effect || createMelt(shell, dock, sheet, null));
    if (success) effect = null;
    sheet.close();
    if (success) celebrate(success, g, background, reduced);
  }

  on(button, 'pointerdown', (event) => {
    if (!event.isPrimary || event.button !== 0 || !begin(event)) return;
    event.preventDefault();
    button.setPointerCapture(event.pointerId);
  });
  on(button, 'pointermove', move);
  on(button, 'pointerup', (e) => {
    if (gesture?.id === e.pointerId) release(e);
  });
  for (const type of ['pointercancel', 'lostpointercapture']) {
    on(button, type, (e) => {
      if (gesture?.id === e.pointerId) cancel();
    });
  }
  on(
    document,
    'pointerdown',
    (e) => {
      if (gesture && gesture.id !== e.pointerId) cancel();
    },
    true,
  );
  for (const type of ['contextmenu', 'selectstart', 'dragstart']) {
    on(
      backdropEl,
      type,
      (e) => {
        if (gesture || button.contains(e.target)) e.preventDefault();
      },
      true,
    );
  }
  on(
    backdropEl,
    'click',
    (e) => {
      if (gesture || saving) {
        e.preventDefault();
        e.stopImmediatePropagation();
      }
    },
    true,
  );
  on(button, 'click', (e) => {
    if (!e.detail && !e.pointerType && begin()) release();
  });
  on(button, 'keydown', (e) => {
    if (!['Enter', ' '].includes(e.key)) return;
    e.preventDefault();
    if (!e.repeat) begin(e);
  });
  on(document, 'keyup', (e) => {
    if (gesture?.key === e.key) release();
  });
  for (const [target, type] of [
    [window, 'blur'],
    [window, 'resize'],
    [reduced, 'change'],
  ])
    on(target, type, () => {
      dirty = true;
      reset();
    });
  on(document, 'visibilitychange', () => {
    if (document.hidden) reset();
  });
  return {
    isActive: () => Boolean(gesture || saving),
    dispose() {
      listeners.abort();
      observer.disconnect();
      clearTimeout(warmTimer);
      revision++;
      reset();
    },
  };
}
