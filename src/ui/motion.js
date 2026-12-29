const reduced = () => window.matchMedia('(prefers-reduced-motion: reduce)').matches;
let entry, transition;

export function animateNavigation(page, origin, previous, next, render) {
  const back = next === 'home';
  const bounds = page.getBoundingClientRect();
  const buttons = [...page.parentElement.querySelectorAll('.tab-btn')];
  const centers = buttons.map(button => {
    const rect = button.getBoundingClientRect();
    return rect.left + rect.width / 2;
  });
  if (!back) entry = origin;
  const x = entry.x - bounds.left;
  const y = entry.y;
  const radius = Math.ceil(Math.hypot(Math.max(x, bounds.width - x), Math.max(y, innerHeight - y)));
  const circle = r => `circle(${r}px at ${x}px ${y}px)`;
  const motion = !reduced();
  const interrupted = transition && !transition.back;
  const progress = interrupted ? transition.reveal.effect.getComputedTiming().progress ?? 0 : 1;
  const oldClip = interrupted ? getComputedStyle(page).clipPath : null;
  transition?.stop();
  const scroll = page.scrollTop;
  const main = page.querySelector('main');
  const stack = page.parentElement;
  const clear = () => stack.querySelectorAll('.departing').forEach(node => node.remove());
  if (!motion) {
    clear();
    main.remove();
    page.scrollTop = 0;
    render();
    page.animate({ opacity: [.6, 1] }, 110);
    return;
  }

  // Keep the last visible frame underneath a new reveal during rapid taps.
  const old = document.createElement('div');
  old.className = 'departing';
  old.dataset.activeTab = previous;
  old.inert = true;
  old.setAttribute('aria-hidden', 'true');
  const snapshot = page.cloneNode(false);
  for (const child of page.children) {
    if (child === main) break;
    snapshot.append(child.cloneNode(true));
  }
  snapshot.querySelectorAll('[data-testid]').forEach(el => el.removeAttribute('data-testid'));
  snapshot.append(main);
  snapshot.style.marginTop = `${bounds.top}px`;
  old.append(snapshot);
  if (back || !interrupted) clear();
  else old.style.clipPath = oldClip;
  page.before(old);
  if (scroll) {
    snapshot.scrollTop = scroll;
    page.scrollTop = 0;
  }
  render();

  // Measure the final flex layout once. Move the buttons on the compositor.
  const offsets = buttons.map((button, i) => centers[i] - bounds.left - button.offsetLeft - button.offsetWidth / 2);
  buttons.forEach((button, i) => {
    button.getAnimations().forEach(animation => animation.cancel());
    button.animate({ transform: [`translateX(${offsets[i]}px)`, 'none'] },
      { duration: 300, easing: 'cubic-bezier(.22,.76,.26,1)' });
  });
  const layer = back ? old : page;
  layer.classList.add('revealing');
  const start = back ? radius * progress : 0;
  const end = back ? 0 : radius;
  const timing = { duration: back ? Math.max(130, 385 * progress) : 405,
    easing: 'cubic-bezier(.28,.08,.26,1)', fill: 'both' };
  const reveal = layer.animate({ clipPath: [circle(start), circle(end)] }, timing);
  const rim = document.createElement('i');
  rim.className = 'reveal-rim';
  rim.style.left = `${entry.x}px`;
  rim.style.top = `${y}px`;
  page.after(rim);
  rim.animate({ transform: [start, end].map(r => `scale(${r / 100})`),
    opacity: [0, .8, .5, 0] }, timing);
  function stop() {
    reveal.onfinish = null;
    reveal.cancel();
    layer.classList.remove('revealing');
    rim.remove();
    transition = null;
  }
  transition = { back, reveal, stop };
  reveal.onfinish = () => { stop(); clear(); };
}

// Touch browsers may omit click after a swipe. Resolve taps on pointerup,
// and leave mouse clicks and keyboard activation to the native button.
// A stationary hold can open capture. A drag only navigates.
export function bindDock(dock, select) {
  const buttons = [...dock.querySelectorAll('.tab-btn')];
  let press;
  let suppressTap = false;
  const reset = () => {
    clearTimeout(press?.timer);
    dock.removeAttribute('data-dragging');
    press?.target?.classList.remove('aimed');
    press = null;
  };
  function aim({ clientX: x, clientY: y }) {
    const { left, right, top, bottom } = press.bounds;
    const target = x >= left && x <= right && y >= top - 24 && y <= bottom + 24
      ? buttons.find((_, i) => x < press.edges[i]) || buttons.at(-1) : null;
    if (press.target === target) return;
    press.target?.classList.remove('aimed');
    press.target = target;
    target?.classList.add('aimed');
  }
  dock.oncontextmenu = event => event.preventDefault();
  dock.onpointerdown = event => {
    if (event.button || !event.isPrimary) return;
    reset();
    suppressTap = false;
    const button = event.target.closest('.tab-btn') || dock;
    button.setPointerCapture(event.pointerId);
    press = { button, id: event.pointerId, start: event, latest: event };
    press.timer = setTimeout(() => {
      suppressTap = true;
      press.bounds = dock.getBoundingClientRect();
      press.edges = buttons.map(b => b.getBoundingClientRect().right);
      dock.dataset.dragging = '';
      aim(press.latest);
    }, 280);
  };
  dock.onpointermove = event => {
    if (event.pointerId !== press?.id) return;
    if (Math.hypot(event.clientX - press.start.clientX, event.clientY - press.start.clientY) > 14) press.moved = true;
    press.latest = event;
    if (press.bounds) aim(event);
  };
  dock.onpointerup = event => {
    if (event.pointerId !== press?.id) return;
    if (press.bounds) aim(event);
    else if (Math.hypot(event.clientX - press.start.clientX, event.clientY - press.start.clientY) > 14) {
      suppressTap = true;
    }
    const target = press.target;
    const hold = target === press.button && !press.moved;
    const tap = !suppressTap && event.pointerType === 'touch' && event.target.closest('.tab-btn');
    reset();
    if (target) select(target, hold, hold);
    else if (tap) {
      suppressTap = true;
      select(tap, true);
    }
  };
  dock.onpointercancel = reset;
  dock.onlostpointercapture = event => {
    if (event.pointerId === press?.id) reset();
  };
  window.addEventListener('blur', reset);
  dock.onclick = event => {
    const button = event.target.closest('.tab-btn');
    if (button && (!suppressTap || event.detail === 0)) select(button, true);
  };
}

export function animateNewProfile(start, button, name) {
  if (reduced()) return;
  const target = button.getBoundingClientRect();
  const dot = document.createElement('b');
  dot.className = 'profile-flight';
  dot.textContent = Array.from(name)[0];
  document.body.append(dot);
  const position = (r, size) =>
    `translate(${r.left + r.width / 2 - 17}px, ${r.top + r.height / 2 - 17}px) scale(${size})`;
  dot.animate([
    { transform: position(start, 1.42) },
    { transform: position(target, 1), offset: .78 },
    { transform: position(target, .4), opacity: 0 },
  ], { duration: 610, easing: 'cubic-bezier(.22,.78,.19,1)' }).onfinish = () => dot.remove();
  button.animate([{ opacity: .15 }, { transform: 'scale(1.12)' }, { transform: 'none' }],
    { duration: 300, delay: 360 });
}

export function animatePunchOpening(held) {
  const strength = held ? 1 : .34;
  if (reduced()) return;
  document.querySelector('.punch-fx')?.remove();
  const canvas = document.createElement('canvas');
  canvas.className = 'punch-fx';
  canvas.setAttribute('aria-hidden', 'true');
  const scale = Math.min(devicePixelRatio, 2);
  canvas.width = innerWidth * scale;
  canvas.height = innerHeight * scale;
  document.body.append(canvas);
  const ctx = canvas.getContext('2d');
  if (!ctx) return canvas.remove();
  ctx.scale(scale, scale);
  const width = innerWidth;
  const height = innerHeight;
  const x = width / 2;
  const size = held ? 1 : Math.min(.36, width / height * .58);
  const colors = ['#ffe5a0', '#fff', '#ff923d', '#fff', '#ed2353', '#ffcf54'];
  const sparks = Array.from({ length: Math.floor(42 + 378 * strength) }, () => ({
    angle: Math.random() * Math.PI * 2, distance: Math.random() * 520 + 170,
    scale: Math.random() * 1.4 + .14, spin: Math.random() * 14 - 7, delay: Math.random() * .12,
  }));
  const clamp = (t) => Math.min(1, Math.max(0, t));
  const ease = (t) => 1 - (1 - clamp(t)) ** 3;
  const smooth = (t) => clamp(t) ** 2 * (3 - 2 * clamp(t));
  const circle = (y, r, color, line = 0) => {
    ctx.beginPath();
    ctx.arc(x, y, r, 0, 2 * Math.PI);
    if (line) {
      ctx.lineWidth = line;
      ctx.strokeStyle = color;
      ctx.stroke();
    } else {
      ctx.fillStyle = color;
      ctx.fill();
    }
  };
  const start = performance.now();
  const draw = (now) => {
    if (!canvas.isConnected) return;
    const t = Math.max(0, now - start) / (615 + 785 * strength);
    if (t >= 1) return canvas.remove();
    ctx.clearRect(0, 0, width, height);
    const y = height * (.89 - .44 * smooth(t / .31));
    const radius = Math.hypot(width, height) * .92 * size *
      Math.min(ease(t / .35), 1 - smooth((t - .56) / .44));
    ctx.globalAlpha = 1 - smooth((t - .63) / .37);
    const gradient = ctx.createRadialGradient(x - 30, y - 68, 0, x, y, Math.max(1, radius));
    ['#ffba35', '#ff5720', '#ff243f', '#bc145b', '#ff7921', '#ffdead'].forEach((color, i) =>
      gradient.addColorStop([0, .29, .63, .87, .96, 1][i], color));
    circle(y, radius, gradient);
    for (let j = 0; j < 4; j++) {
      const phase = t - j * .073;
      if (phase > 0 && phase < .48) {
        circle(y, (35 + phase * 1180) * size, '#fff7d6', Math.max(.5, (1 - phase / .48) ** 3 * 10));
      }
    }
    sparks.forEach((spark, i) => {
      const age = t - spark.delay - (i % 2 ? .22 : 0);
      if (age < 0 || age > .69) return;
      const d = (22 + spark.distance * ease(age / .84)) * size;
      ctx.save();
      ctx.translate(x + Math.cos(spark.angle) * d,
        height * (i % 2 ? .45 : .89) + Math.sin(spark.angle) * d - 120 * age + 475 * age ** 2);
      ctx.rotate(spark.angle + spark.spin * age ** 2);
      const k = spark.scale * size * (1 - age / .69);
      ctx.scale(k, k);
      ctx.fillStyle = colors[i % colors.length];
      if (i % 4 === 0) ctx.fillRect(0, 0, 120 * (1 - age) ** 6, 2);
      else ctx.fillRect(-10, -4, 20, 8 * Math.cos(age * spark.spin * 3));
      ctx.restore();
    });
    requestAnimationFrame(draw);
  };
  requestAnimationFrame(draw);
}
