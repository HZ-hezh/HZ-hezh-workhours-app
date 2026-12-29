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

// D: distribute the available width around a continuous selection position.
export function bindDock(dock, select) {
  const buttons = [...dock.querySelectorAll('.tab-btn')];
  const currentIndex = () => buttons.findIndex(button => button.classList.contains('active'));
  const clamp = value => Math.min(buttons.length - 1, Math.max(0, value));
  let target = currentIndex(), position = target, velocity = 0;
  let frame = 0, lastTime = 0, press;

  function draw() {
    buttons.forEach((button, index) => {
      const weight = Math.max(0, 1 - Math.abs(index - position));
      button.style.setProperty('--dock-weight', weight);
      button.classList.toggle('dock-highlight', weight > .62);
    });
  }

  function tick(time) {
    frame = 0;
    const dt = lastTime ? Math.min(24, time - lastTime) / 1000 : .016;
    lastTime = time;
    velocity += ((target - position) * 220 - velocity * 27) * dt;
    position = clamp(position + velocity * dt);
    if (Math.abs(target - position) < .002 && Math.abs(velocity) < .02) {
      position = target;
      velocity = lastTime = 0;
    } else {
      frame = requestAnimationFrame(tick);
    }
    draw();
  }

  function sync() {
    target = currentIndex();
    if (reduced()) {
      cancelAnimationFrame(frame);
      frame = velocity = lastTime = 0;
      position = target;
      draw();
    } else if (!frame && position !== target && !press?.dragging) {
      frame = requestAnimationFrame(tick);
    }
  }

  const point = event => clamp((event.clientX - press.rect.left - press.rect.width / 2) /
    (press.rect.width * .278) + 1);
  const inside = event => event.clientX >= press.rect.left && event.clientX <= press.rect.right &&
    event.clientY >= press.rect.top && event.clientY <= press.rect.bottom;

  function preview(value) {
    if (reduced()) return;
    cancelAnimationFrame(frame);
    frame = velocity = lastTime = 0;
    position = value;
    draw();
  }

  function reset() {
    clearTimeout(press?.timer);
    press = null;
    sync();
  }

  dock.oncontextmenu = event => event.preventDefault();
  dock.onpointerdown = event => {
    if (event.button || !event.isPrimary || press) return;
    const index = buttons.indexOf(event.target.closest('.tab-btn'));
    press = { id: event.pointerId, index, x: event.clientX, y: event.clientY,
      rect: dock.getBoundingClientRect(), dragging: false, moved: false };
    if (index < 0) press.index = Math.round(point(event));
    dock.setPointerCapture(event.pointerId);
    press.timer = setTimeout(() => {
      press.dragging = true;
      preview(press.index);
    }, 235);
  };
  dock.onpointermove = event => {
    if (press?.id !== event.pointerId) return;
    if (Math.hypot(event.clientX - press.x, event.clientY - press.y) > 5) {
      clearTimeout(press.timer);
      press.moved = press.dragging = true;
    }
    if (press.dragging) preview(inside(event) ? point(event) : target);
  };
  dock.onpointerup = event => {
    if (press?.id !== event.pointerId) return;
    const valid = inside(event);
    const index = press.moved ? Math.round(point(event)) : press.index;
    const held = press.dragging && !press.moved;
    const tap = !press.moved;
    reset();
    if (valid) select(buttons[index], tap, held);
  };
  dock.onpointercancel = dock.onlostpointercapture = event => {
    if (press?.id === event.pointerId) reset();
  };
  window.addEventListener('blur', reset);
  dock.onclick = event => {
    const button = event.target.closest('.tab-btn');
    if (button && event.detail === 0) select(button, true, false);
  };
  draw();
  return sync;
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

export function animatePunchBurst(held) {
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

export function animatePunchSaved(started) {
  if (reduced()) return;
  document.querySelector('.punch-saved-glow')?.remove();
  const glow = document.createElement('div');
  glow.className = 'punch-saved-glow';
  glow.setAttribute('aria-hidden', 'true');
  glow.style.setProperty('--punch-glow', started ? '#7fd5ba8f' : '#6ab9d686');
  document.body.append(glow);
  const animation = glow.animate([
    { opacity: 0, transform: 'scale(.36)' },
    { opacity: 1, offset: .27 },
    { opacity: 0, transform: 'scale(1.55)' },
  ], { duration: 810, easing: 'ease-out' });
  animation.onfinish = () => glow.remove();
}
