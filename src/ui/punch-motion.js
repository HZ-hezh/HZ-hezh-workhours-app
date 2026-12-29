import { clamp, smooth, snapshotReview, createReviewVortex } from './punch-vortex.js';

const travel = 1200;
let stopSuccess;
function fieldFor(shell, dock, background = '') {
  shell.insertAdjacentHTML('afterbegin', '<div class="punch-field" aria-hidden="true"><div></div><div></div></div>');
  const field = shell.firstElementChild;
  const [base, wave] = field.children;
  base.style.backgroundImage = background;
  const box = dock.getBoundingClientRect(), bounds = field.getBoundingClientRect();
  const x = box.x + box.width / 2, y = box.y + box.height / 2;
  const origin = `circle at ${x - bounds.x}px ${y}px`;
  const max = Math.hypot(Math.max(x - bounds.x, bounds.right - x), Math.max(y, bounds.height - y));
  const targets = [...shell.querySelectorAll('.app-header,.punch-face > *,.punch-tools,.tab-btn:not([data-tab=home])')]
    .map(el => {
      const r = el.getBoundingClientRect(), dx = r.x + r.width / 2 - x, dy = r.y + r.height / 2 - y;
      const strength = el.matches('.punch-time') ? 17.2 : el.matches('.tab-btn') ? 11.5 : 13.5;
      return { el, dx, dy, strength, distance: Math.max(1, Math.hypot(dx, dy)) };
    });
  const release = Boolean(background);
  const colors = !release ? ['#72cbae10','#4aaf8738','#91dbba55','#f1fff0be','#c7f9dc4a']
    : shell.dataset.mode === '1' ? ['#39a98429','#087e6199','#3dc39bcc','#ebfff1f4','#9cebc78a']
      : ['#93bba824','#588d7c60','#a6d1b9ad','#f5fff8e0','#d1f0dd68'];
  const gradient = (stops, palette) => `radial-gradient(${origin},${stops.map((v,i) =>
    (palette[i] || 'transparent') + ' ' + Math.max(0,v).toFixed(1) + 'px').join(',')})`;
  return {
    draw(t, power = 1) {
      const p = 1 - (1 - t) ** (release ? 1.35 : 1.13);
      const radius = p * (max + (release ? 216 : 180));
      const spread = release ? 82 + 46 * p : 44 + 36 * p;
      const trail = spread * (release ? 1.03 : 1.05), lead = spread * (release ? .49 : .60);
      const a = radius - trail;
      const crest = gradient([a, radius - .77 * trail, radius - .46 * trail, radius - .13 * trail,
        radius + .1 * lead, radius + .52 * lead, radius + lead], [null, ...colors]);
      const wake = gradient([a - 100, a - 78, a - 43, a - 12, a + 29],
        [null, '#49b18b15', '#63cb9e58', '#e5fff086']);
      wave.style.backgroundImage = crest + ',' + wake;
      wave.style.opacity = power * smooth(t / .065) * smooth((1 - t) / .16) * (release ? 1 : .62);
      if (release) base.style.maskImage = gradient([radius - .97 * trail, radius + .95 * lead], [null,'black']);
      for (const { el, distance, dx, dy, strength } of targets) {
        const delta = (distance - radius) / (spread * .69);
        const amp = smooth(1 - Math.abs(delta) / 1.8) * Math.exp(-.85 * delta ** 2)
          * Math.min(1, t * 17) * power * (release ? 1 : .28);
        const shift = strength * amp / distance;
        el.style.translate = amp ? `${dx * shift}px ${dy * shift}px` : '';
        el.style.scale = amp ? 1 + .02 * amp : '';
      }
    },
    clear() {
      for (const { el } of targets) el.style.translate = el.style.scale = '';
      field.remove();
    },
    base,
  };
}

function celebrate(shell, dock, background, held, reduced) {
  const field = fieldFor(shell, dock, background);
  const impact = dock.animate([{scale:.94}, {scale:1.065,offset:.38}, {scale:1}], 330);
  const start = performance.now();
  let frame;
  function finish() {
    if (stopSuccess !== finish) return;
    cancelAnimationFrame(frame);
    impact.cancel();
    field.clear();
    window.removeEventListener('resize', finish);
    document.removeEventListener('visibilitychange', finish);
    stopSuccess = null;
  }
  function tick(now) {
    const t = clamp((now - start) / 1550);
    if (t === 1 || reduced.matches || shell.dataset.activeTab !== 'home') return finish();
    field.draw(t);
    frame = requestAnimationFrame(tick);
  }
  stopSuccess = finish;
  window.addEventListener('resize', finish);
  document.addEventListener('visibilitychange', finish);
  if (held) frame = requestAnimationFrame(tick);
  else field.base.animate([{opacity:1},{opacity:0}], {duration:320,easing:'ease-out'}).onfinish = finish;
}

export function bindPunchConfirmation({ sheet, button, photo, submit }) {
  stopSuccess?.();
  const shell = document.querySelector('.app-shell[data-active-tab=home]');
  const dock = shell?.querySelector('[data-tab=home] .tab-icon');
  const reduced = matchMedia('(prefers-reduced-motion: reduce)');
  const listeners = new AbortController();
  const on = (el, type, handler, capture = false) =>
    el.addEventListener(type, handler, { capture, signal: listeners.signal });
  const { sheetEl, bodyEl, backdropEl } = sheet;
  let gesture, texture, timer, frame, ripple, render, warmTimer;
  let saving = false, revision = 0;
  function warm() {
    if (gesture || saving) return;
    clearTimeout(warmTimer);
    texture = null;
    const current = ++revision;
    if (!dock || !photo() || reduced.matches) return;
    warmTimer = setTimeout(async () => {
      const image = await snapshotReview(sheet).catch(() => null);
      if (current === revision) texture = image;
    }, 30);
  }
  const observer = new MutationObserver(warm);
  observer.observe(bodyEl, { subtree:true, childList:true, attributes:true, characterData:true });
  for (const type of ['input','change','scroll','load']) on(bodyEl, type, warm, true);
  warm();

  function stopCharge() {
    clearTimeout(timer);
    cancelAnimationFrame(frame);
    ripple?.clear();
    ripple = null;
  }
  function reset() {
    stopCharge();
    if (dock) shell.style.backgroundImage = '';
    gesture = null;
    render?.(0);
    render = null;
    backdropEl.querySelector('.punch-vortex')?.remove();
    backdropEl.classList.remove('punch-holding');
    button.classList.remove('punch-press');
    button.style.removeProperty('--hold');
  }
  function advance(now) {
    const g = gesture;
    g.p = clamp(g.p + (g.inside ? 1 : -1) * Math.max(0, now - g.last) / travel);
    g.last = Math.max(now, g.last);
  }
  function tick(now) {
    const g = gesture;
    advance(now);
    if (g.returning && !g.p) return reset();
    render(g.p);
    if (ripple && now - g.waveTime >= 32) {
      g.waveTime = now;
      ripple.draw(((now - g.start) % 2450) / 2450, smooth((g.p - .12) / .7) * (g.inside ? 1 : .4));
    }
    frame = requestAnimationFrame(tick);
  }
  function activate() {
    clearTimeout(timer);
    button.classList.remove('punch-press');
    if (!reduced.matches) ripple = fieldFor(shell, dock);
    render = reduced.matches ? t => button.style.setProperty('--hold', t * 100 + '%')
      : createReviewVortex(sheet, button, dock, texture);
    gesture.start = gesture.last = performance.now();
    frame = requestAnimationFrame(tick);
  }
  function cancel() {
    if (!gesture || saving || gesture.returning) return;
    if (!gesture.p || reduced.matches) return reset();
    gesture.returning = true;
    gesture.inside = false;
    gesture.last = performance.now();
    stopCharge();
    frame = requestAnimationFrame(tick);
  }
  function begin(event = {}) {
    if (gesture || saving || button.disabled || backdropEl.inert) return false;
    gesture = { id:event.pointerId, key:event.key, x:event.clientX, y:event.clientY,
      p:0, inside:true, waveTime:-Infinity };
    backdropEl.classList.add('punch-holding');
    button.classList.add('punch-press');
    if (photo() && dock) timer = setTimeout(activate, 220);
    return true;
  }
  function move(event) {
    const g = gesture;
    if (g?.id !== event.pointerId || g.returning || saving) return;
    if (render) advance(performance.now());
    const distance = Math.hypot(event.clientX - g.x, event.clientY - g.y);
    if (distance > 29) g.left = true;
    if (!g.inside && distance < 21 && !render && photo() && dock) activate();
    g.inside = g.inside ? distance <= 29 : distance < 21;
  }
  async function release(event) {
    if (event) move(event);
    const g = gesture;
    if (!g || g.returning || saving) return;
    const held = Boolean(render);
    if (held && !event) advance(performance.now());
    if (!g.inside || (held ? g.p < 1 : g.left)) return cancel();
    saving = true;
    stopCharge();
    render?.(1);
    button.classList.remove('punch-press');
    const background = dock && !reduced.matches && getComputedStyle(shell).backgroundImage;
    if (background) shell.style.backgroundImage = background;
    let saved;
    try {
      saved = await submit();
    } finally {
      if (!saved) {
        if (dock) shell.style.backgroundImage = '';
        saving = false;
        cancel();
        warm();
      }
    }
    if (!saved || listeners.signal.aborted) return;
    if (!held && background && gesture) {
      const timing = { duration:220, easing:'cubic-bezier(.22,.75,.25,1)', fill:'forwards' };
      backdropEl.animate([{backgroundColor:'transparent'}], timing);
      await sheetEl.animate([{transform:'translateY(42px) scale(.86)',opacity:0}], timing).finished.catch(() => {});
    }
    const animate = gesture && background && !reduced.matches && shell.dataset.activeTab === 'home';
    sheet.close();
    if (animate) celebrate(shell, dock, background, held, reduced);
  }

  on(button, 'pointerdown', event => {
    if (!event.isPrimary || event.button !== 0 || !begin(event)) return;
    event.preventDefault();
    button.setPointerCapture(event.pointerId);
  });
  on(button, 'pointermove', move);
  on(button, 'pointerup', e => { if (gesture?.id === e.pointerId) release(e); });
  for (const type of ['pointercancel','lostpointercapture']) {
    on(button, type, e => { if (gesture?.id === e.pointerId) cancel(); });
  }
  on(document, 'pointerdown', e => { if (gesture && gesture.id !== e.pointerId) cancel(); }, true);
  for (const type of ['contextmenu','selectstart','dragstart']) {
    on(backdropEl, type, e => { if (gesture || button.contains(e.target)) e.preventDefault(); }, true);
  }
  on(button, 'click', e => { if (!e.detail && begin()) release(); });
  on(button, 'keydown', e => {
    if (!['Enter',' '].includes(e.key)) return;
    e.preventDefault();
    if (!e.repeat) begin(e);
  });
  on(document, 'keyup', e => { if (gesture?.key === e.key) release(); });
  function interrupt() {
    reset();
    warm();
  }
  for (const [target, type] of [[window,'blur'],[window,'resize'],[reduced,'change']]) on(target, type, interrupt);
  on(document, 'visibilitychange', () => { if (document.hidden) interrupt(); });
  return {
    isActive: () => Boolean(gesture || saving),
    dispose() {
      listeners.abort();
      observer.disconnect();
      clearTimeout(warmTimer);
      reset();
    },
  };
}
