const reduced = () => window.matchMedia('(prefers-reduced-motion: reduce)').matches;
let finishTransition;

function bounce(button) {
  if (reduced()) return;
  const icon = button.querySelector('.tab-icon');
  icon.getAnimations().forEach((item) => item.cancel());
  icon.animate([
    { transform: 'scale(.85)' },
    { transform: 'translateY(-7px) scale(1.13)', offset: .4 },
    { transform: 'translateY(1px) scale(.97)', offset: .75 },
    { transform: 'none' },
  ], { duration: 510, easing: 'ease-out' });
  const wave = document.createElement('i');
  wave.className = 'tab-wave';
  icon.append(wave);
  wave.animate([
    { opacity: .95, transform: 'scale(.75)' },
    { opacity: 0, transform: 'scale(2)' },
  ], { duration: 480, easing: 'ease-out' }).onfinish = () => wave.remove();
}

export function animateNavigation(page, button, previous, next, render) {
  finishTransition?.();
  const center = button.getBoundingClientRect();
  bounce(button);
  if (previous === next) return;
  if (reduced()) {
    render();
    page.animate([{ opacity: .25 }, { opacity: 1 }], 110);
    return;
  }

  // The two masks meet on one circle. Keep the dock and gradient outside both layers.
  const bounds = page.getBoundingClientRect();
  const old = document.createElement('div');
  old.className = 'departing';
  old.dataset.activeTab = previous;
  old.inert = true;
  old.setAttribute('aria-hidden', 'true');
  const snapshot = page.cloneNode(true);
  snapshot.querySelectorAll('[id], [data-testid]').forEach((el) => {
    el.removeAttribute('id');
    el.removeAttribute('data-testid');
  });
  snapshot.style.marginTop = `${bounds.top}px`;
  old.append(snapshot);
  page.after(old);
  snapshot.scrollTop = page.scrollTop;
  page.scrollTop = 0;
  render();

  const returning = next === 'home';
  const x = returning ? (previous === 'calendar' ? bounds.width : 0)
    : center.left + center.width / 2 - bounds.left;
  const y = returning ? innerHeight : center.top + center.height / 2;
  const radius = Math.hypot(Math.max(x, bounds.width - x), Math.max(y, innerHeight - y));
  const inside = returning ? old : page;
  const outside = returning ? page : old;
  const start = performance.now();
  let frame;
  finishTransition = () => {
    cancelAnimationFrame(frame);
    old.remove();
    page.style.clipPath = '';
    page.style.maskImage = '';
    page.style.webkitMaskImage = '';
    finishTransition = null;
  };
  const draw = (now) => {
    const t = Math.max(0, Math.min(1, (now - start) / 510));
    if (t >= 1) {
      finishTransition();
      return;
    }
    const remaining = (1 - t) ** 2;
    const r = radius * (returning ? remaining : 1 - remaining);
    const origin = `${x}px ${y}px`;
    inside.style.clipPath = `circle(${r}px at ${origin})`;
    const mask = `radial-gradient(circle at ${origin}, transparent ${r}px, black ${r + 1}px)`;
    outside.style.webkitMaskImage = mask;
    outside.style.maskImage = mask;
    frame = requestAnimationFrame(draw);
  };
  draw(start);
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

export function bindPunch(button, submit) {
  let pointer = null;
  let start;
  let frame;
  const reset = () => {
    pointer = null;
    cancelAnimationFrame(frame);
    button.style.removeProperty('--charge');
  };
  const commit = (strength) => {
    reset();
    submit(strength);
  };
  button.oncontextmenu = (event) => event.preventDefault();
  button.onpointerdown = (event) => {
    if (event.button || pointer !== null || button.disabled) return;
    pointer = event.pointerId;
    button.setPointerCapture(pointer);
    start = performance.now();
    const tick = () => {
      if (!button.isConnected || button.disabled || button.closest('[inert]')) return reset();
      const strength = Math.min(1, (performance.now() - start) / 850);
      button.style.setProperty('--charge', strength);
      if (strength >= 1) commit(1);
      else frame = requestAnimationFrame(tick);
    };
    tick();
  };
  button.onpointermove = (event) => {
    if (pointer !== event.pointerId) return;
    const r = button.getBoundingClientRect();
    if (event.clientX < r.left - 6 || event.clientX > r.right + 6 ||
        event.clientY < r.top - 6 || event.clientY > r.bottom + 6) reset();
  };
  button.onpointercancel = button.onlostpointercapture = reset;
  button.onpointerup = (event) => {
    if (pointer === event.pointerId) commit(Math.min(1, (performance.now() - start) / 850));
  };
  button.onclick = (event) => {
    if (event.detail === 0 && pointer === null) commit(.1);
  };
}

// Render only after the existing persistence transaction has succeeded.
export function celebrate(strength) {
  if (reduced()) return;
  const canvas = document.createElement('canvas');
  canvas.className = 'punch-fx';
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
  const size = .28 + .72 * strength;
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
    const r = (45 + strength * 31) * ease(t / .19) * (1 + .14 * Math.sin(31 * t) * Math.exp(-4 * t));
    circle(y, r, 'white');
    ctx.save();
    ctx.translate(x, y);
    ctx.scale(r / 60, r / 60);
    ctx.lineWidth = 9;
    ctx.lineJoin = ctx.lineCap = 'round';
    ctx.strokeStyle = '#fe492a';
    ctx.beginPath();
    ctx.moveTo(-25, 0);
    ctx.lineTo(-7, 18);
    ctx.lineTo(27, -18);
    ctx.setLineDash([81 * ease((t - .12) / .16), 100]);
    ctx.stroke();
    ctx.restore();
    requestAnimationFrame(draw);
  };
  requestAnimationFrame(draw);
}
