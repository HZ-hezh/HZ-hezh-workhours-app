import { createReviewVortex, snapshotReview, smooth } from './punch-vortex.js';

const HOLD_DELAY = 220;
const TRAVEL_MS = 1200;
const RIPPLE_MS = 2450;
const RELEASE_MS = 1550;
const clamp = (p) => Math.max(0, Math.min(1, p));
const px = (value) => Math.max(0, value).toFixed(1) + 'px';
const chargeColors = ['#72cbae10', '#4aaf8738', '#91dbba55', '#f1fff0be', '#c7f9dc4a'];
const inColors = ['#39a98429', '#087e6199', '#3dc39bcc', '#ebfff1f4', '#9cebc78a'];
const outColors = ['#93bba824', '#588d7c60', '#a6d1b9ad', '#f5fff8e0', '#d1f0dd68'];
let stopSuccess = null;

function createField(shell, dockIcon, background = '') {
  const { left, width } = shell.getBoundingClientRect();
  const height = innerHeight;
  const box = dockIcon.getBoundingClientRect();
  const x = box.left - left + box.width / 2;
  const y = box.top + box.height / 2;
  const origin = 'circle at ' + x + 'px ' + y + 'px';
  const radius = Math.hypot(Math.max(x, width - x), Math.max(y, height - y));
  const field = document.createElement('div');
  const base = document.createElement('div');
  const wave = document.createElement('div');
  const wake = document.createElement('div');
  const glow = document.createElement('div');
  const veil = document.createElement('div');
  field.className = 'punch-field';
  field.setAttribute('aria-hidden', 'true');
  Object.assign(field.style, { left: left + 'px', width: width + 'px', height: height + 'px' });
  base.style.backgroundImage = background || 'none';
  base.style.backgroundColor = background ? '#fafafa' : 'transparent';
  const ellipse = (size) => 'ellipse ' + size + ' at ' + x + 'px ' + y + 'px';
  glow.style.backgroundImage = 'radial-gradient(' + ellipse('170px 120px') + ',#38bf9370,#a9efd344 58%,transparent 85%)';
  veil.style.backgroundImage = 'radial-gradient(ellipse at 22% 82%,#20c09066,transparent 55%),' +
    'radial-gradient(ellipse at 76% 40%,#d5ffee99,transparent 60%)';
  for (const layer of [wave, wake, glow, veil]) layer.style.opacity = 0;
  field.append(base, veil, wake, wave, glow);
  shell.prepend(field);

  let targets = [];
  function clearTargets() {
    for (const { el, translate, scale } of targets) {
      el.style.translate = translate;
      el.style.scale = scale;
    }
    targets = [];
  }

  return {
    viewport: { left, width, height },
    prepareTargets() {
      clearTargets();
      targets = [...shell.querySelectorAll('.app-header,.punch-date,.punch-time,.punch-status,' +
        '.punch-place,.punch-stats,.punch-tools,.tab-btn:not([data-tab="home"])')].map((el) => {
        const rect = el.getBoundingClientRect();
        const dx = rect.left - left + rect.width / 2 - x;
        const dy = rect.top + rect.height / 2 - y;
        const d = Math.hypot(dx, dy);
        const strength = el.classList.contains('punch-time') ? 17.2
          : el.classList.contains('tab-btn') ? 11.5 : 13.5;
        return { el, d, dx: dx / Math.max(1, d), dy: dy / Math.max(1, d), strength,
          translate: el.style.translate, scale: el.style.scale };
      });
    },
    fade(p) {
      base.style.opacity = 1 - p;
    },
    draw(t, power, colors, release) {
      const p = 1 - (1 - t) ** (release ? 1.35 : 1.13);
      const r = p * (radius + (release ? 216 : 180));
      const spread = release ? 82 + 46 * p : 44 + 36 * p;
      const trail = spread * (release ? 1.03 : 1.05);
      const lead = spread * (release ? .49 : .60);
      const a = r - trail;
      const fade = smooth(t / (release ? .065 : .09)) * smooth((1 - t) / (release ? .16 : .22));
      const waveStops = release ? [.77, .46, .13, .10, .52] : [.75, .44, .12, .10, .55];
      const offsets = [r - trail * waveStops[0], r - trail * waveStops[1], r - trail * waveStops[2],
        r + lead * waveStops[3], r + lead * waveStops[4]];
      wave.style.backgroundImage = 'radial-gradient(' + origin + ',transparent ' + px(a) +
        ',' + colors.map((color, i) => color + ' ' + px(offsets[i])).join(',') +
        ',transparent ' + px(r + lead) + ')';
      const s = release ? [100, 78, 43, 12, 29] : [85, 68, 42, 8, 24];
      wake.style.backgroundImage = 'radial-gradient(' + origin + ',transparent ' + px(a - s[0]) +
        ',#49b18b18 ' + px(a - s[1]) + ',#63cb9e67 ' + px(a - s[2]) + ',#e5fff09c ' +
        px(a - s[3]) + ',transparent ' + px(a + s[4]) + ')';
      wave.style.opacity = fade * power * (release ? 1 : .62);
      wake.style.opacity = fade * power * (release ? .86 * smooth(t / .14) : .28);
      if (release) {
        const solid = px(r - trail * .97);
        const edge = px(r + lead * .95);
        base.style.maskImage = 'radial-gradient(' + origin + ',transparent ' + solid + ',#000 ' + edge + ')';
        base.style.webkitMaskImage = base.style.maskImage;
        glow.style.opacity = .67 * (1 - t) ** 5;
        veil.style.opacity = fade * .17;
        veil.style.maskImage = 'radial-gradient(' + origin + ',#000,transparent ' + edge + ')';
        veil.style.webkitMaskImage = veil.style.maskImage;
      }
      for (const item of targets) {
        const delta = (item.d - r) / (spread * (release ? .69 : .74));
        const amplitude = smooth(1 - Math.abs(delta) / 1.8) * Math.exp(-.85 * delta ** 2) *
          Math.min(1, t * 17) * power * (release ? 1 : .28);
        const shift = item.strength * amplitude;
        item.el.style.translate = amplitude < .001 ? item.translate :
          (item.dx * shift).toFixed(2) + 'px ' + (item.dy * shift).toFixed(2) + 'px';
        item.el.style.scale = amplitude < .001 ? item.scale : (1 + .02 * amplitude).toFixed(4);
      }
    },
    dispose() {
      clearTargets();
      field.remove();
    },
  };
}

function releaseField(field, shell, dockIcon, held, reduced) {
  const start = performance.now();
  const duration = held ? RELEASE_MS : 320;
  const colors = document.documentElement.dataset.punch === 'active' ? inColors : outColors;
  const impact = dockIcon.animate([
    { scale: .94 }, { scale: 1.065, offset: .38 }, { scale: 1 },
  ], { duration: 330, easing: 'cubic-bezier(.18,.75,.32,1)' });
  const controller = new AbortController();
  let frame;
  function finish() {
    cancelAnimationFrame(frame);
    controller.abort();
    impact.cancel();
    field.dispose();
    if (stopSuccess === finish) stopSuccess = null;
  }
  function tick(now) {
    if (reduced.matches || shell.dataset.activeTab !== 'home') return finish();
    const t = clamp((now - start) / duration);
    if (t === 1) return finish();
    if (held) field.draw(t, 1, colors, true);
    else field.fade(1 - (1 - t) ** 2);
    frame = requestAnimationFrame(tick);
  }
  if (held) field.prepareTargets();
  stopSuccess = finish;
  window.addEventListener('resize', finish, { signal: controller.signal });
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) finish();
  }, { signal: controller.signal });
  frame = requestAnimationFrame(tick);
}

export function bindPunchConfirmation({ sheet, button, photo, submit }) {
  const shell = document.querySelector('.app-shell[data-active-tab="home"]');
  const dockIcon = shell?.querySelector('[data-tab="home"] .tab-icon');
  const capture = sheet.backdropEl;
  const reduced = matchMedia('(prefers-reduced-motion: reduce)');
  const listeners = new AbortController();
  const { signal } = listeners;
  let gesture = null;
  let pendingTimer;
  let warmTimer;
  let frame;
  let generation = 0;
  let texture = null;
  let motion = null;
  let ripple = null;
  let disposed = false;
  let saving = false;
  let interrupted = false;
  let confirmPointer = false;
  let savingField = null;

  stopSuccess?.();

  function warm() {
    const version = ++generation;
    texture = null;
    clearTimeout(warmTimer);
    if (!dockIcon || !photo() || reduced.matches || disposed || motion) return;
    warmTimer = setTimeout(async () => {
      try {
        const next = await snapshotReview(sheet, button);
        if (version === generation && !disposed) texture = next;
      } catch {
        // The gesture can still use the live surface when SVG rasterization fails.
      }
    }, 55);
  }
  // Mutations of the live review, including a replaced preview, invalidate its
  // texture. The observer never watches the animation layers or footer styling.
  const observer = new MutationObserver(warm);
  observer.observe(sheet.bodyEl, { subtree: true, childList: true, characterData: true, attributes: true });
  for (const name of ['input', 'change', 'scroll', 'load']) {
    sheet.bodyEl.addEventListener(name, warm, { signal, capture: true });
  }

  function restore() {
    clearTimeout(pendingTimer);
    cancelAnimationFrame(frame);
    const previous = gesture;
    gesture = null;
    if (previous?.id != null && capture.hasPointerCapture(previous.id)) {
      capture.releasePointerCapture(previous.id);
    }
    button.classList.remove('punch-press');
    button.style.removeProperty('--hold');
    motion?.dispose();
    ripple?.dispose();
    motion = ripple = null;
  }

  function render(p) {
    if (motion) motion.render(p);
    else if (reduced.matches) button.style.setProperty('--hold', p * 100 + '%');
  }

  function reverse(immediate = false) {
    if (!gesture) return;
    clearTimeout(pendingTimer);
    cancelAnimationFrame(frame);
    const g = gesture;
    g.phase = 'returning';
    if (g.id != null && capture.hasPointerCapture(g.id)) capture.releasePointerCapture(g.id);
    ripple?.dispose();
    ripple = null;
    if (immediate || reduced.matches || g.p <= 0) return restore();
    const start = performance.now();
    const from = g.p;
    function back(now) {
      g.p = clamp(from - (now - start) / TRAVEL_MS);
      render(g.p);
      if (g.p > 0) frame = requestAnimationFrame(back);
      else {
        restore();
        if (!texture) warm();
      }
    }
    frame = requestAnimationFrame(back);
  }

  function step(g, now) {
    g.p = clamp(g.p + (g.inside ? 1 : -1) * Math.max(0, now - g.last) / TRAVEL_MS);
    g.last = Math.max(g.last, now);
  }

  function activate(g) {
    if (gesture !== g || g.phase !== 'pending') return;
    clearTimeout(pendingTimer);
    g.phase = 'holding';
    button.classList.remove('punch-press');
    if (!reduced.matches && dockIcon) {
      ripple = createField(shell, dockIcon);
      ripple.prepareTargets();
      motion = createReviewVortex({ sheet, button, dockIcon, viewport: ripple.viewport, texture });
    }
    g.last = g.started = performance.now();
    let rippleLast = -Infinity;
    function tick(now) {
      step(g, now);
      render(g.p);
      if (ripple && now - rippleLast >= 32) {
        rippleLast = now;
        const t = ((now - g.started) % RIPPLE_MS) / RIPPLE_MS;
        const intensity = smooth((g.p - .12) / .7) * (g.inside ? 1 : .4);
        ripple.draw(t, intensity, chargeColors, false);
      }
      frame = requestAnimationFrame(tick);
    }
    frame = requestAnimationFrame(tick);
  }

  async function commit(held) {
    if (saving || disposed) return;
    saving = true;
    interrupted = false;
    cancelAnimationFrame(frame);
    ripple?.dispose();
    ripple = null;
    button.classList.remove('punch-press');
    button.style.removeProperty('--hold');
    if (!reduced.matches && dockIcon) {
      savingField = createField(shell, dockIcon, getComputedStyle(shell).backgroundImage);
    }

    let saved;
    try {
      saved = await submit();
    } finally {
      if (!saved) {
        savingField?.dispose();
        savingField = null;
        saving = false;
        reverse(interrupted);
        if (!gesture) restore();
        warm();
      }
    }
    if (!saved || disposed) return;
    if (savingField && !held && !interrupted) {
      const timing = { duration: 220, easing: 'cubic-bezier(.22,.75,.25,1)', fill: 'forwards' };
      const animation = sheet.sheetEl.animate([
        { transform: 'translateY(0) scale(1)', opacity: 1 },
        { transform: 'translateY(42px) scale(.86)', opacity: 0 },
      ], timing);
      capture.animate([{ backgroundColor: getComputedStyle(capture).backgroundColor },
        { backgroundColor: 'transparent' }], timing);
      await animation.finished.catch(() => {});
    }
    const field = savingField;
    savingField = null;
    sheet.close();
    if (field && !interrupted && !reduced.matches && shell.dataset.activeTab === 'home') {
      releaseField(field, shell, dockIcon, held, reduced);
    } else field?.dispose();
  }

  function begin(event) {
    if (disposed || saving || gesture || button.disabled || capture.inert) return false;
    const g = { id: event?.pointerId, key: event?.key, x: event?.clientX, y: event?.clientY,
      p: 0, phase: 'pending', inside: true, outside: false };
    gesture = g;
    if (!photo() || !dockIcon) return true;
    button.classList.add('punch-press');
    pendingTimer = setTimeout(() => activate(g), HOLD_DELAY);
    return true;
  }

  function move(event) {
    const g = gesture;
    if (!g || g.id !== event.pointerId || !['pending', 'holding'].includes(g.phase)) return;
    const distance = Math.hypot(event.clientX - g.x, event.clientY - g.y);
    if (g.phase === 'holding') step(g, performance.now());
    if (g.inside && distance > 29) {
      g.inside = false;
      g.outside = true;
    } else if (!g.inside && distance < 21) {
      g.inside = true;
      if (g.phase === 'pending') activate(g);
    }
  }

  function release() {
    const g = gesture;
    if (g.phase === 'holding') step(g, performance.now());
    const held = g.phase === 'holding' && g.inside && g.p === 1;
    const tap = g.phase === 'pending' && g.inside && !g.outside;
    if (!held && !tap) return reverse();
    clearTimeout(pendingTimer);
    g.phase = 'saving';
    if (g.id != null && capture.hasPointerCapture(g.id)) capture.releasePointerCapture(g.id);
    if (held) render(1);
    void commit(held);
  }

  function abort() {
    if (saving) {
      interrupted = true;
      savingField?.dispose();
      savingField = null;
    }
    restore();
  }

  capture.addEventListener('pointerdown', () => { confirmPointer = false; }, { capture: true, signal });
  capture.addEventListener('click', (event) => {
    if (confirmPointer && event.target === capture && event.detail > 0) {
      event.stopImmediatePropagation();
    }
  }, { capture: true, signal });
  button.addEventListener('pointerdown', (event) => {
    if (!event.isPrimary || event.button !== 0 || !begin(event)) return;
    event.preventDefault();
    confirmPointer = true;
    capture.setPointerCapture(event.pointerId);
  }, { signal });
  capture.addEventListener('pointermove', move, { signal });
  capture.addEventListener('pointerup', (event) => {
    if (gesture?.id !== event.pointerId || !['pending', 'holding'].includes(gesture.phase)) return;
    move(event);
    release();
  }, { signal });
  for (const type of ['pointercancel', 'lostpointercapture']) {
    capture.addEventListener(type, (event) => {
      if (gesture?.id === event.pointerId && ['pending', 'holding'].includes(gesture.phase)) reverse();
    }, { signal });
  }
  document.addEventListener('pointerdown', (event) => {
    if (gesture?.id != null && gesture.id !== event.pointerId &&
        ['pending', 'holding'].includes(gesture.phase)) reverse();
  }, { capture: true, signal });
  button.addEventListener('contextmenu', (event) => event.preventDefault(), { signal });
  button.addEventListener('click', (event) => {
    if (event.detail === 0 && begin()) release();
  }, { signal });
  button.addEventListener('keydown', (event) => {
    if (event.key !== 'Enter' && event.key !== ' ') return;
    event.preventDefault();
    if (!event.repeat) begin(event);
  }, { signal });
  document.addEventListener('keyup', (event) => {
    if (gesture?.key === event.key && ['pending', 'holding'].includes(gesture.phase)) {
      event.preventDefault();
      release();
    }
  }, { signal });
  window.addEventListener('blur', abort, { signal });
  window.addEventListener('resize', () => { abort(); warm(); }, { signal });
  reduced.addEventListener('change', () => { abort(); warm(); }, { signal });
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) abort();
  }, { signal });

  warm();
  return {
    isActive: () => Boolean(gesture) || saving,
    dispose() {
      disposed = true;
      observer.disconnect();
      listeners.abort();
      clearTimeout(warmTimer);
      savingField?.dispose();
      texture = null;
      restore();
    },
  };
}
