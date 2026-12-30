// Rendering and timings from Blake-Melt-Clean-Final.html.
const clamp = (n, a = 0, b = 1) => Math.min(b, Math.max(a, n)),
  ease = (p) => p * p * (3 - 2 * p),
  mix = (a, b, t) => a + (b - a) * t;
const rrnd = (i) => {
  const v = Math.sin(i * 127.1 + 311.7) * 43758.5453;
  return v - Math.floor(v);
};
const smooth = (x) => ease(clamp(x)),
  TAU = Math.PI * 2,
  holdDelay = 190,
  chargeMs = 1550;
const streams = Array.from({ length: 23 }, (_, i) => {
  const a = i * 2.39996 + 0.21 * rrnd(i);
  return {
    ux: Math.cos(a),
    uy: Math.sin(a),
    seed: rrnd(i + 81),
    width: 1.6 + 1.7 * rrnd(i + 73),
    gain: 0.55 + 0.45 * rrnd(i + 91),
  };
});
// True spherical normals and rotating object-space material; no surface stripes.
let pearlSurface;
function createPearlSurface() {
  const pearlCanvas = document.createElement('canvas'),
    pearlCtx = pearlCanvas.getContext('2d', { alpha: true });
  const pearlSize = 104,
    normalCache = [];
  pearlCanvas.width = pearlCanvas.height = pearlSize;
  const pearlPixels = pearlCtx.createImageData(pearlSize, pearlSize);
  for (let j = 0; j < pearlSize; j++)
    for (let i = 0; i < pearlSize; i++) {
      const x = (i + 0.5 - pearlSize / 2) / (pearlSize / 2 - 1),
        y = (j + 0.5 - pearlSize / 2) / (pearlSize / 2 - 1),
        r2 = x * x + y * y;
      if (r2 < 1) {
        const z = Math.sqrt(1 - r2),
          diffuse = clamp(0.49 * z - 0.29 * x - 0.38 * y + 0.59),
          glint = clamp(-0.37 * x - 0.52 * y + 0.78 * z);
        normalCache.push([
          4 * (j * pearlSize + i),
          x,
          y,
          z,
          Math.round(clamp((1 - r2) * pearlSize * 0.45) * 255),
          diffuse,
          glint ** 18,
          (1 - z) ** 2.1,
        ]);
      }
    }
  return { pearlCanvas, pearlCtx, pearlPixels, normalCache };
}
let styles;

// Snapshot once per review revision. Inline a small decoded preview, never the original photo.
export async function snapshotReview({ sheetEl, bodyEl }) {
  const w = sheetEl.offsetWidth,
    h = sheetEl.offsetHeight;
  const copy = sheetEl.cloneNode(true);
  const inputs = sheetEl.querySelectorAll('input');
  copy.querySelectorAll('input').forEach((input, i) => {
    if (input.type !== 'file') input.setAttribute('value', inputs[i].value);
  });
  const photo = sheetEl.querySelector('[data-role=preview-img]');
  const bitmap = document.createElement('canvas');
  const ctx = bitmap.getContext('2d');
  if (photo.naturalWidth && photo.naturalHeight) {
    const ratio = Math.min(1, 720 / photo.naturalWidth);
    bitmap.width = photo.naturalWidth * ratio;
    bitmap.height = photo.naturalHeight * ratio;
    ctx.drawImage(photo, 0, 0, bitmap.width, bitmap.height);
    copy.querySelector('[data-role=preview-img]').src = bitmap.toDataURL('image/jpeg', 0.9);
  } else copy.querySelector('[data-role=preview-img]').removeAttribute('src');
  copy.querySelector('.sheet-body').firstElementChild.style.translate = '0 -' + bodyEl.scrollTop + 'px';
  copy.classList.add('punch-snapshot');
  const css = document.createElement('style');
  styles ??= [...document.styleSheets]
    .filter((s) => !s.href || new URL(s.href).origin === location.origin)
    .flatMap((s) => [...s.cssRules].map((rule) => rule.cssText))
    .join('\n');
  css.textContent = styles;
  copy.style.setProperty('--safe-bottom', getComputedStyle(sheetEl).getPropertyValue('--safe-bottom'));
  copy.prepend(css);
  const xml = new XMLSerializer().serializeToString(copy);
  const image = new Image();
  image.src =
    'data:image/svg+xml;charset=utf-8,' +
    encodeURIComponent(
      `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}"><foreignObject width="100%" height="100%">${xml}</foreignObject></svg>`,
    );
  await image.decode();
  bitmap.width = w;
  bitmap.height = h;
  ctx.drawImage(image, 0, 0);
  return ctx.getImageData(w >> 1, 4, 1, 1).data[3] ? { img: bitmap, w, h } : null;
}

export { holdDelay, chargeMs, clamp };
export function createMelt(shell, mainBtn, { sheetEl: sheet, backdropEl }, texture) {
  const phone = document.createElement('div');
  phone.className = 'punch-field';
  phone.setAttribute('aria-hidden', 'true');
  phone.innerHTML = '<div class="prior"></div><div class="wave"></div><div class="aura"></div>';
  shell.prepend(phone);
  const [prior, wave, aura] = phone.children;
  const overlay = document.createElement('div');
  overlay.className = 'punch-melt';
  overlay.setAttribute('aria-hidden', 'true');
  overlay.innerHTML =
    '<div class="irisField"></div><div class="focusLens"><div class="lensBody"></div></div><canvas class="fold"></canvas><canvas class="chargeCanvas"></canvas>';
  document.body.append(overlay);
  const [field, lens, fold, chargeCanvas] = overlay.children;
  const cctx = chargeCanvas.getContext('2d');
  const bounds = phone.getBoundingClientRect();
  const cw = bounds.width,
    ch = bounds.height;
  function rect(el) {
    const b = el.getBoundingClientRect();
    return {
      x: b.x - bounds.x + b.width / 2,
      y: b.y - bounds.y + b.height / 2,
      w: b.width,
      h: b.height,
    };
  }
  function measure(o) {
    const elements = shell.querySelectorAll(
      '.app-header,.punch-date,.punch-time,.punch-status,.punch-place,.punch-stats,.punch-tools,.tab-btn:not([data-tab=home])',
    );
    return Array.from(elements, (el) => {
      const r = rect(el),
        dx = r.x - o.x,
        dy = r.y - o.y,
        d = Math.hypot(dx, dy) || 1;
      return [el, dx / d, dy / d, d];
    });
  }
  let visualRaf,
    targets = [];
  function clearOffsets() {
    for (const [el] of targets) el.style.translate = el.style.scale = '';
  }
  function dispose() {
    cancelAnimationFrame(visualRaf);
    clearOffsets();
    mainBtn.style.opacity = mainBtn.style.translate = mainBtn.style.scale = mainBtn.style.clipPath = '';
    sheet.style.opacity = backdropEl.style.backgroundColor = '';
    phone.remove();
    overlay.remove();
  }
  function start(g) {
    pearlSurface ??= createPearlSurface();
    const d = Math.min(devicePixelRatio || 1, 2);
    chargeCanvas.width = Math.ceil(cw * d);
    chargeCanvas.height = Math.ceil(ch * d);
    cctx.setTransform(d, 0, 0, d, 0, 0);
    const b = g.bounds;
    g.origin = {
      x: b.left + b.width / 2 - bounds.left,
      y: b.top + b.height / 2 - bounds.top,
      w: b.width,
      h: b.height,
    };
    g.measure = targets = measure(g.origin);
    const dest = rect(mainBtn);
    // The direct action shares its row with the camera. Both finish over the same dock.
    g.dockX = dest.x;
    g.wave = { max: Math.hypot(Math.max(dest.x, cw - dest.x), Math.max(dest.y, ch - dest.y)) };
    phone.style.setProperty('--origin-x', dest.x + 'px');
    phone.style.setProperty('--origin-y', dest.y + 'px');
    g.fold = prepareMelt();
  }
  function soundlessRipple(o, rad, width, power, meas, alpha = 1) {
    const set = (k, v) => field.style.setProperty(k, v);
    set('--x', o.x + 'px');
    set('--y', o.y + 'px');
    set('--a', Math.max(0, rad - width) + 'px');
    set('--b', Math.max(0, rad - width * 0.5) + 'px');
    set('--c', Math.max(0, rad - width * 0.12) + 'px');
    set('--d', Math.max(0, rad + width * 0.12) + 'px');
    set('--e', Math.max(0, rad + width * 0.48) + 'px');
    field.style.opacity = String(alpha);
    for (const [e, ux, uy, d] of meas) {
      const u = (d - rad) / width,
        a = Math.exp(-u * u * 4) * Math.sin((u + 0.4) * 2.4) * power;
      e.style.translate = ux * a + 'px ' + uy * a + 'px';
      e.style.scale = 1 + Math.abs(a) * 0.001;
    }
  }
  function grad(x, y, a, X, Y, b, stops) {
    const z = cctx.createRadialGradient(x, y, a, X, Y, b);
    for (const [n, c] of stops) z.addColorStop(n, c);
    return z;
  }
  const sm = smooth,
    lerp = mix;
  function tide(g, o, p, coast = 0) {
    const t = ((g.elapsed + coast) % 2450) / 2450,
      e = 1 - Math.pow(1 - t, 1.13),
      c = g.wave,
      inside = g.inside;
    const radius = e * (c.max + 180),
      spread = lerp(44, 80, e),
      trail = spread * 1.05,
      lead = spread * 0.6;
    const put = (k, v) => phone.style.setProperty(k, Math.max(0, v).toFixed(1) + 'px');
    for (const [k, v] of Object.entries({
      '--w0': radius - trail,
      '--w1': radius - trail * 0.75,
      '--w2': radius - trail * 0.44,
      '--w3': radius - trail * 0.12,
      '--w4': radius + lead * 0.1,
      '--w5': radius + lead * 0.55,
      '--w6': radius + lead,
      '--s0': radius - trail - 85,
      '--s1': radius - trail - 68,
      '--s2': radius - trail - 42,
      '--s3': radius - trail - 8,
      '--s4': radius - trail + 24,
    }))
      put(k, v);
    const fade = sm(clamp(t / 0.09)) * sm(clamp((1 - t) / 0.22)),
      power = sm(clamp((p - 0.12) / 0.7)) * (inside ? 1 : 0.4);

    const strength = fade * power * (1 - smooth(coast / 460));
    wave.style.opacity = strength * 0.62;
    aura.style.opacity = strength * 0.28;
    if (!coast) g.tide = { rad: radius, width: spread * 0.74, power: strength };
    return { rad: radius, width: spread * 0.74, power: strength };
  }
  function echo(d, v) {
    const delta = (d - v.rad) / v.width;
    return 4.5 * v.power * smooth(1 - Math.abs(delta) / 1.8) * Math.exp(-0.85 * delta * delta);
  }
  function snapshotFallback(w, h) {
    // Graceful fallback drawn from the actual current fields, never a stale prior record.
    const c = document.createElement('canvas');
    c.width = w;
    c.height = h;
    let x = c.getContext('2d');
    x.fillStyle = '#fafbf9';
    x.fillRect(0, 0, w, h);
    const root = sheet.getBoundingClientRect();
    for (const el of sheet.querySelectorAll(
      '.sheet-header,.photo-compact-thumb,.capture-media label,.form-row,summary,.punch-kind',
    )) {
      const r = el.getBoundingClientRect();
      if (r.height < 1 || r.bottom <= root.top || r.top >= root.bottom) continue;
      let l = r.x - root.x,
        y = r.y - root.y;
      const img = el.querySelector('img');
      if (img?.naturalWidth) {
        x.drawImage(img, l, y, r.width, r.height);
        continue;
      }
      x.fillStyle = '#f0f2ee';
      x.fillRect(l, y, r.width, Math.max(1, r.height - 2));
      x.fillStyle = '#18231c';
      x.font = '13px sans-serif';
      let txt = (el.innerText || '').replace(/\s+/g, ' ').slice(0, 45);
      x.fillText(txt, l + 7, y + Math.min(22, r.height * 0.7), r.width - 14);
    }
    return { img: c, w, h };
  }
  function prepareMelt() {
    const host = phone.getBoundingClientRect(),
      sr = sheet.getBoundingClientRect();
    const rect = (r) => ({
      x: r.x - host.x - phone.clientLeft,
      y: r.y - host.y - phone.clientTop,
      w: r.width,
      h: r.height,
    });
    const src = rect(sr),
      W = phone.clientWidth,
      H = phone.clientHeight,
      dpr = Math.min(1.5, devicePixelRatio || 1);
    const canvas = fold,
      ctx = canvas.getContext('2d');
    canvas.width = Math.round(W * dpr);
    canvas.height = Math.round(H * dpr);
    canvas.style.display = 'block';
    canvas.style.visibility = 'visible';
    canvas.style.opacity = '1';
    const tex =
      texture && Math.abs(texture.w - src.w) < 3 && Math.abs(texture.h - src.h) < 3
        ? texture
        : snapshotFallback(src.w, src.h);
    // Staggered parcels are exact functions of the hold progress, so an interrupted
    // drag retraces the same liquid trajectories rather than running another clock.
    const parcels = Array.from({ length: 24 }, (_, i) => ({
      birth: 0.045 + i * 0.031 + 0.013 * rrnd(i + 32),
      life: 0.15 + 0.071 * rrnd(i + 74),
      u: 0.1 + 0.8 * rrnd(i + 9),
      bend: (rrnd(i + 85) - 0.5) * 43,
      weight: 0.58 + 0.6 * rrnd(i + 132),
      phase: rrnd(i + 67) * TAU,
    }));
    function geometry(t, ball) {
      const scale = 1 - 0.22 * sm(t),
        w = src.w * scale;
      const left = lerp(src.x, ball.x - w / 2, sm(t));
      const top = src.y + Math.max(0, ball.y - src.y - 60) * 0.55 * sm((t - 0.49) / 0.51);
      // Lower edge moves upwards monotonically as material is consumed.
      const rem = 1 - sm(t ** 0.83),
        raw = src.h * scale * rem;
      const desired = top + raw,
        limit = ball.y - ball.r - 12,
        weight = sm((t - 0.015) / 0.19);
      const bottom = lerp(desired, Math.min(desired, limit), weight);
      return { left, top, w, scale, bottom, h: Math.max(0, bottom - top), rem };
    }
    function edgeHeight(g, u, t) {
      const env = sm(t / 0.13) * (1 - sm((t - 0.91) / 0.09)),
        amp = Math.min(14, g.h * 0.13) * env;
      return (
        g.bottom +
        amp *
          (0.62 * Math.sin(u * TAU * 1.76 - t * 3.1) + 0.38 * Math.sin(u * TAU * 3.2 + t * 3.9)) *
          Math.sin(Math.PI * u)
      );
    }
    function inkShape(g, t) {
      const rad = Math.min(18, g.h * 0.26),
        a = g.left,
        b = g.left + g.w,
        y = g.top;
      ctx.beginPath();
      ctx.moveTo(a + rad, y);
      ctx.lineTo(b - rad, y);
      ctx.quadraticCurveTo(b, y, b, y + rad);
      ctx.lineTo(b, g.bottom);
      for (let i = 40; i >= 0; i--) {
        const u = i / 40;
        ctx.lineTo(a + g.w * u, edgeHeight(g, u, t));
      }
      ctx.lineTo(a, y + rad);
      ctx.quadraticCurveTo(a, y, a + rad, y);
      ctx.closePath();
    }
    function pointAt(q, u, ball) {
      const origin = geometry(q.birth, ball),
        sx = origin.left + origin.w * q.u,
        sy = edgeHeight(origin, q.u, q.birth) + 3;
      const e = u * u * (2.3 - 1.3 * u),
        sweep = Math.sin(Math.PI * u);
      // Organic curved flow with a visible break between solid menu and every drop.
      const x = lerp(sx, ball.x, e) + q.bend * sweep * (1 - 0.5 * u);
      const y = lerp(sy, ball.y, e) + 7 * sweep * Math.sin(q.phase + u * 3);
      return { x, y };
    }
    function liquidDrop(q, p, ball, g) {
      const end = Math.min(0.992, q.birth + q.life),
        u = clamp((p - q.birth) / (end - q.birth));
      if (p <= q.birth || p >= end) return;
      const now = pointAt(q, u, ball),
        future = pointAt(q, Math.min(1, u + 0.016), ball),
        ang = Math.atan2(future.y - now.y, future.x - now.x) - Math.PI / 2;
      const dist = Math.hypot(now.x - ball.x, now.y - ball.y);
      if (dist < ball.r * 0.38) return;
      const growth = sm(u / 0.12),
        swallow = sm((1 - u) / 0.24),
        alpha = growth * swallow;
      const width = q.weight * (5.5 + 8.5 * Math.sin(Math.PI * u)) * (0.45 + 0.55 * swallow);
      const length = q.weight * (17 + 44 * Math.sin(Math.PI * u * 0.83)) * (0.23 + 0.77 * swallow);
      // Maintain a genuine air gap: only the liquid travels below the melt front.
      if (now.y < g.bottom + 6 && u < 0.22) return;
      ctx.save();
      ctx.translate(now.x, now.y);
      ctx.rotate(ang);
      ctx.globalAlpha = alpha * 0.96;
      const gl = ctx.createLinearGradient(-width, 0, width, 0);
      gl.addColorStop(0, '#c7d4d058');
      gl.addColorStop(0.19, '#d7e5e2');
      gl.addColorStop(0.4, '#ffffff');
      gl.addColorStop(0.63, '#fcffff');
      gl.addColorStop(0.87, '#c8ded7');
      gl.addColorStop(1, '#8fb7a96b');
      ctx.fillStyle = gl;
      ctx.beginPath();
      ctx.moveTo(0, -length * 0.7);
      ctx.bezierCurveTo(-width * 0.32, -length * 0.42, -width, -length * 0.12, -width, length * 0.05);
      ctx.bezierCurveTo(-width * 0.97, length * 0.31, -width * 0.48, length * 0.4, 0, length * 0.42);
      ctx.bezierCurveTo(
        width * 0.68,
        length * 0.4,
        width * 0.96,
        length * 0.24,
        width * 0.82,
        length * 0.02,
      );
      ctx.bezierCurveTo(width * 0.61, -length * 0.25, width * 0.22, -length * 0.45, 0, -length * 0.7);
      ctx.closePath();
      ctx.fill();
      ctx.globalAlpha = alpha * 0.67;
      ctx.strokeStyle = '#ffffff';
      ctx.lineWidth = Math.max(0.7, width * 0.15);
      ctx.lineCap = 'round';
      ctx.beginPath();
      ctx.moveTo(-width * 0.38, -length * 0.08);
      ctx.quadraticCurveTo(-width * 0.53, length * 0.05, -width * 0.2, length * 0.22);
      ctx.stroke();
      ctx.restore();
    }
    let last = -1;
    function render(t, ball) {
      if (t >= 0.999) {
        canvas.style.visibility = 'hidden';
        backdropEl.style.backgroundColor = 'transparent';
        last = t;
        return;
      }
      canvas.style.visibility = 'visible';
      if (Math.abs(t - last) < 0.0005 && t !== 0) return;
      last = t;
      // A gentler start/stop for both solid and liquid, so they never drift apart.
      t = 0.82 * t + 0.18 * sm(t);
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.clearRect(0, 0, W, H);
      const g = geometry(t, ball);
      // One clipped snapshot, not a set of rows or duplicated form DOM.
      if (g.h > 1) {
        ctx.save();
        inkShape(g, t);
        ctx.clip();
        ctx.globalAlpha = sm((1 - t) / 0.07);
        ctx.drawImage(tex.img, g.left, g.top, g.w, src.h * g.scale);
        if (t > 0.025) {
          const front = ctx.createLinearGradient(0, g.bottom - 19, 0, g.bottom + 15);
          front.addColorStop(0, '#ffffff00');
          front.addColorStop(0.47, '#ffffff36');
          front.addColorStop(1, '#e8f7ef');
          ctx.fillStyle = front;
          ctx.fillRect(g.left, g.bottom - 19, g.w, 34);
        }
        ctx.restore();
        if (t > 0.025) {
          ctx.save();
          ctx.globalAlpha = sm(t / 0.14) * sm((1 - t) / 0.11) * 0.83;
          ctx.lineWidth = 1.75;
          ctx.strokeStyle = '#ffffff';
          ctx.lineCap = 'round';
          ctx.beginPath();
          for (let i = 0; i <= 40; i++) {
            const u = i / 40,
              x = g.left + g.w * u,
              y = edgeHeight(g, u, t);
            i ? ctx.lineTo(x, y) : ctx.moveTo(x, y);
          }
          ctx.stroke();
          ctx.restore();
        }
      }
      for (const q of parcels) liquidDrop(q, t, ball, g);
      backdropEl.style.backgroundColor = 'rgba(24,26,44,' + 0.27 * (1 - sm(t)) + ')';
    }
    sheet.style.opacity = '0';
    mainBtn.style.opacity = '0';
    return { render };
  }
  function shadePearl(ball, p) {
    const f = smooth((p - 0.68) / 0.32),
      time = ball.phase || 0,
      ax =
        f * (1.12 * Math.sin(time * 2.2 + 0.66 * Math.sin(time * 0.79)) + 0.42 * Math.sin(time * 3.53)),
      ay =
        f *
        (1.02 * Math.cos(time * 2.7 + 0.5 * Math.sin(time * 1.08)) + 0.39 * Math.sin(time * 4.02 + 0.7)),
      az = f * (0.82 * Math.sin(time * 1.66) + 0.57 * Math.sin(time * 2.91 + 0.9));
    const ca = Math.cos(ax),
      sa = Math.sin(ax),
      cb = Math.cos(ay),
      sb = Math.sin(ay),
      cc = Math.cos(az),
      sc = Math.sin(az);
    const { pearlCtx, pearlPixels, normalCache } = pearlSurface;
    const pix = pearlPixels.data;
    for (const [i, x, y, z, alpha, diffuse, high, edge] of normalCache) {
      const X = cc * x - sc * y,
        Y = sc * x + cc * y,
        XX = cb * X + sb * z,
        ZZ = -sb * X + cb * z,
        YY = ca * Y - sa * ZZ,
        Z = sa * Y + ca * ZZ;
      const grain =
        0.68 * XX + 0.49 * YY + 0.39 * Z + 0.78 * XX * YY - 0.48 * YY * Z + 0.31 * (XX * XX - Z * Z);
      const marble = smooth(clamp((grain + 0.12) * 2.1));
      const vein = smooth(
        clamp((0.19 - Math.abs(0.61 * XX - 0.28 * YY + 0.48 * Z + 0.32 * XX * YY)) / 0.22),
      );
      const L = clamp(
        0.38 +
          0.22 * diffuse +
          0.4 * marble +
          0.29 * high +
          0.16 * edge +
          0.095 * vein -
          0.07 * (1 - marble) * edge,
      );
      pix[i] = Math.round(255 * L);
      pix[i + 1] = Math.round(255 * clamp(L + 0.007));
      pix[i + 2] = Math.round(255 * clamp(L + 0.019));
      pix[i + 3] = Math.round(alpha);
    }
    pearlCtx.putImageData(pearlPixels, 0, 0);
  }
  // The material starts to rotate at 68%. Reuse its resting pixels before that.
  let resting = false;
  function drawPearl(ball, p) {
    if (p > 0.68 || !resting) shadePearl(ball, p);
    resting = p <= 0.68;
    cctx.save();
    cctx.globalAlpha = smooth(p / 0.1);
    cctx.drawImage(pearlSurface.pearlCanvas, ball.x - ball.r, ball.y - ball.r, ball.r * 2, ball.r * 2);
    cctx.restore();
  }
  function paint(g, p) {
    if (p <= 0.000001 && !g.inside) {
      fold.style.visibility = chargeCanvas.style.visibility = 'hidden';
      lens.style.opacity = wave.style.opacity = aura.style.opacity = '0';
      sheet.style.opacity = mainBtn.style.opacity = backdropEl.style.backgroundColor = '';
      clearOffsets();
      return;
    }
    sheet.style.opacity = mainBtn.style.opacity = '0';
    fold.style.zIndex = g.left && p < 0.12 ? '31' : '33';
    const t = smooth(p),
      a = smooth(p / 0.36),
      o = g.origin;
    const secs = Math.max(0, g.elapsed) / 1000;
    const x = mix(o.x, g.dockX, a),
      y = o.y - 19 * a;
    const w = mix(o.w, 92, a),
      h = mix(o.h, 92, a);
    const r = 43 * (0.035 + 0.965 * t);
    const ball = (g.ball = { x, y, r });
    lens.style.left = x + 'px';
    lens.style.top = y + 'px';
    lens.style.width = w + 'px';
    lens.style.height = h + 'px';
    lens.style.opacity = '1';
    lens.firstElementChild.style.borderRadius = h / 2 + 'px';
    const under = lens.firstElementChild,
      baseMotion = smooth((p - 0.46) / 0.54);
    const sway = Math.sin(secs * 2.13 + 0.46 * Math.sin(secs * 1.11)),
      tilt = Math.cos(secs * 2.67 + 0.33 * Math.sin(secs * 1.53));
    under.style.setProperty(
      '--base-bearing',
      (secs * 143 + 53 * Math.sin(secs * 1.37) + 36 * sway).toFixed(1) + 'deg',
    );
    under.style.setProperty('--base-flow', (baseMotion * (0.8 + 0.19 * tilt)).toFixed(3));
    under.style.transform =
      'scale(' +
      (1 + baseMotion * (0.145 + 0.065 * sway)).toFixed(4) +
      ',' +
      (1 + baseMotion * (0.145 + 0.059 * tilt)).toFixed(4) +
      ')';
    g.fold.render(p, ball);
    chargeCanvas.style.visibility = 'visible';
    cctx.clearRect(x - o.w / 2 - 50, y - 62, o.w + 100, 124);
    tide(g, ball, p);
    for (const [el, ux, uy, d] of g.measure) {
      const z = echo(d, g.tide);
      el.style.translate = ux * z + 'px ' + uy * z + 'px';
    }
    drawPearl({ ...ball, phase: secs }, p);
    if (p < 0.15) {
      cctx.save();
      cctx.globalAlpha = 1 - smooth(p / 0.15);
      cctx.fillStyle = '#fff';
      cctx.font = '600 14px system-ui';
      cctx.textAlign = 'center';
      cctx.textBaseline = 'middle';
      cctx.fillText(g.el.textContent.trim(), x, y);
      cctx.restore();
    }
  }
  function pulse(hasPhoto, finish) {
    const duration = hasPhoto ? 720 : 490;
    const width = hasPhoto ? 34 : 50;
    const power = hasPhoto ? 2.5 : 5;
    const opacity = hasPhoto ? 0.27 : 0.45;
    const easeOut = hasPhoto ? 1.22 : 1.5;
    const o = rect(mainBtn),
      dist = Math.hypot(Math.max(o.x, cw - o.x), Math.max(o.y, ch - o.y)),
      start = performance.now();
    targets = measure(o);
    phone.style.setProperty('--origin-x', o.x + 'px');
    phone.style.setProperty('--origin-y', o.y + 'px');
    function frame(now) {
      const t = clamp((now - start) / duration);
      const rad = (1 - (1 - t) ** easeOut) * (dist + 160);
      phone.style.setProperty('--solid', Math.max(0, rad - width) + 'px');
      phone.style.setProperty('--edge', Math.max(0, rad + width) + 'px');
      soundlessRipple(o, rad, width, power, targets, Math.sin(Math.PI * t) * opacity);
      if (t < 1) visualRaf = requestAnimationFrame(frame);
      else finish();
    }
    frame(start);
  }
  function releasePearl(o, ms) {
    const ctx = cctx;
    const inflate = smooth(ms / 56),
      tear = smooth((ms - 38) / 111),
      settle = 1 - smooth((ms - 104) / 207);
    if (ms < 93) {
      ctx.save();
      ctx.globalAlpha = 1 - smooth((ms - 42) / 51);
      // Preserve the actual last held material and highlight during the pressure rise.
      ctx.drawImage(
        pearlSurface.pearlCanvas,
        o.x - o.r * (1 + 0.22 * inflate),
        o.y - o.r * (1 + 0.22 * inflate),
        o.r * 2 * (1 + 0.22 * inflate),
        o.r * 2 * (1 + 0.22 * inflate),
      );
      ctx.restore();
    }
    if (ms < 39 || settle < 0.002) return;
    const flight = 1 - (1 - clamp((ms - 43) / 245)) ** 2.25;
    const rad = o.r * (1 + 0.22 * inflate) + flight * 76;
    const thick = (o.r * 0.47 + 7) * (1 - 0.85 * tear);
    const bloom = smooth((ms - 39) / 51),
      alpha = bloom * settle;
    ctx.save();
    ctx.translate(o.x, o.y);
    // Tearing begins at one uneven seam, then runs around the membrane.
    // Each curved flap remains part of the same material instead of geometric rays.
    const count = 7;
    for (let j = 0; j < count; j++) {
      const center = (TAU * j) / count + 0.17 * (rrnd(j + 90) - 0.5),
        delay = rrnd(j + 20) * 27;
      const local = smooth((ms - 39 - delay) / 110),
        gap = 0.025 + local * (0.085 + 0.12 * rrnd(j + 61)),
        span = (TAU / count) * 0.5 - gap;
      const shift = flight * (rrnd(j + 12) - 0.5) * 15;
      const inner = Math.max(0, rad - thick * (1 + 0.24 * Math.sin(j * 1.8))),
        outer = rad + shift;
      if (span <= 0 || outer <= inner) continue;
      ctx.beginPath();
      for (let k = 0; k <= 28; k++) {
        const v = k / 28,
          q = center - span + 2 * span * v,
          r = outer + flight * (4.5 * Math.sin(q * 4.3 + 1.1) + 3 * Math.sin(q * 7.2));
        ctx.lineTo(r * Math.cos(q), r * Math.sin(q));
      }
      for (let k = 28; k >= 0; k--) {
        const v = k / 28,
          q = center - span + 2 * span * v,
          r = inner + flight * (2.6 * Math.sin(q * 4.3 + 1.1)) + thick * 0.2 * Math.sin(Math.PI * v);
        ctx.lineTo(r * Math.cos(q), r * Math.sin(q));
      }
      ctx.closePath();
      const material = grad(0, 0, Math.max(0, inner - thick * 0.25), 0, 0, outer + 7, [
        [0, '#bac4c000'],
        [0.24, '#b6c5c0b8'],
        [0.55, '#ffffff'],
        [0.78, '#f0fff8'],
        [0.9, '#b2d3c5bf'],
        [1, '#edfdf500'],
      ]);
      ctx.fillStyle = material;
      ctx.globalAlpha = alpha * (0.77 + 0.23 * rrnd(j + 87));
      ctx.fill();
    }
    ctx.restore();
  }
  function releaseCore(g, finish) {
    const o = g.ball,
      start = performance.now();
    g.rays = streams.map((a) => ({
      a,
      d: o.r * (0.83 + 0.21 * a.seed),
      len: 8 + 13 * a.seed,
      power: a.gain,
      w: a.width,
    }));
    const D = Math.hypot(Math.max(o.x, cw - o.x), Math.max(o.y, ch - o.y)) + 162 - o.r;
    fold.style.display = 'none';
    clearOffsets();
    g.measure = targets = measure(o);
    phone.style.setProperty('--origin-x', o.x + 'px');
    phone.style.setProperty('--origin-y', o.y + 'px');
    const ctx = cctx,
      buttonExtent = Math.hypot(mainBtn.offsetWidth / 2, mainBtn.offsetHeight * 0.58) + 4;
    function frame(now) {
      const ms = Math.max(0, now - start),
        t = clamp(ms / 2250),
        vent = smooth(ms / 97);
      // A fast pressure release coupled to a slower, travelling tail. Zero velocity at the join.
      const q = clamp((ms - 46 * (1 - Math.exp(-ms / 46))) / 1140);
      const travel = 0.43 * (1 - Math.exp(-q * 7.7)) + 0.57 * (1 - (1 - q) ** 1.58);
      const r = o.r + D * travel,
        pressure = smooth(ms / 62) * (1 - smooth((ms - 76) / 220));
      const reveal = smooth(ms / 110);
      const revealButton = smooth((ms - 37) / 125),
        openRadius = buttonExtent * revealButton;
      lens.style.opacity = String(1 - smooth((ms - 31) / 106));
      mainBtn.style.opacity = String(revealButton);
      mainBtn.style.clipPath = revealButton >= 0.999 ? '' : 'circle(' + openRadius + 'px at 50% 43%)';
      const spring = ms / 52,
        impulse = Math.sin(spring) * Math.exp(-ms / 165) * reveal;
      mainBtn.style.translate = '0 ' + -10 * impulse + 'px';
      mainBtn.style.scale = 1 - 0.14 * impulse + ' ' + (1 + 0.16 * impulse);

      ctx.clearRect(0, 0, cw, ch);
      const old = ms < 460 ? tide(g, o, 1, ms) : { rad: 0, width: 1, power: 0 };
      if (ms >= 460 && wave.style.opacity !== '0') {
        wave.style.opacity = '0';
        aura.style.opacity = '0';
      }
      if (ms < 480) {
        const shade = grad(o.x, o.y, Math.max(0, r - 28), o.x, o.y, r + 185, [
          [0, '#15363200'],
          [0.22, '#15363247'],
          [0.65, '#1636312a'],
          [1, '#20453500'],
        ]);
        ctx.globalAlpha = pressure;
        ctx.fillStyle = shade;
        ctx.fillRect(0, 0, cw, ch);
        ctx.globalAlpha = 1;
        releasePearl(o, ms);
        for (const v of g.rays) {
          const { a, d: x, len, power, w } = v;
          const dr = r - o.r,
            lead = dr * (0.76 + 0.82 * a.seed),
            grip = smooth(ms / 296);
          const root = Math.max(0, x + lead * (0.42 + 0.58 * grip)),
            end = x + len + lead;
          const strength = power * (1 - smooth((ms - 45) / 260)),
            pull = smooth(ms / 56);
          if (strength < 0.002) continue;

          if (pull > 0 && end > root) {
            ctx.save();
            ctx.globalAlpha = strength * pull;
            ctx.translate(o.x, o.y);
            ctx.transform(a.ux, a.uy, -a.uy, a.ux, 0, 0);
            const k = w * (1 + pressure * 1.4),
              shine = ctx.createLinearGradient(root, 0, end, 0);
            shine.addColorStop(0, '#247d6300');
            shine.addColorStop(0.34, '#163531ce');
            shine.addColorStop(0.56, '#298465');
            shine.addColorStop(0.77, '#edfff8');
            shine.addColorStop(1, '#fff0');
            ctx.fillStyle = shine;
            ctx.beginPath();
            ctx.moveTo(root, 0);
            ctx.quadraticCurveTo(root + 0.64 * (end - root), -k * 0.2, end, -k);
            ctx.lineTo(end, k);
            ctx.closePath();
            ctx.fill();
            ctx.restore();
          }
        }
      }
      const waveMs = ms * 0.64,
        wq = clamp((waveMs - 46 * (1 - Math.exp(-waveMs / 46))) / 1140),
        wt = 0.43 * (1 - Math.exp(-wq * 7.7)) + 0.57 * (1 - (1 - wq) ** 1.58),
        waveR = o.r + D * wt,
        width = 61 + 67 * wt,
        onset = smooth(waveMs / 86),
        decay = 1 - smooth((waveMs - 860) / 470);
      phone.style.setProperty('--solid', Math.max(0, waveR - width * 0.8) * vent + 'px');
      phone.style.setProperty('--edge', (waveR + width * 0.36) * vent + 'px');
      soundlessRipple(o, waveR, width, 0, [], onset * decay);
      // A weaker reflected front follows the main edge and pulls each group gently back.
      const lag = width * 1.42 * onset;
      const back = Math.max(0, waveR - lag);
      if (back > 30 && decay > 0.002) {
        ctx.globalAlpha = 0.48 * onset * decay;
        ctx.fillStyle = grad(o.x, o.y, Math.max(0, back - width * 0.52), o.x, o.y, back + width * 0.39, [
          [0, '#6ddca400'],
          [0.36, '#48ab9155'],
          [0.62, '#f8fffceb'],
          [0.79, '#feffff4d'],
          [1, '#fff0'],
        ]);
        ctx.fillRect(0, 0, cw, ch);
        ctx.globalAlpha = 1;
      }
      for (const [el, ux, uy, d] of g.measure) {
        const z = (waveR - d) / width,
          peak = Math.exp(-z * z * 1.12),
          kick = onset * decay * (18 * peak - 7.4 * Math.exp(-((z - 1.48) ** 2) * 1.53));
        const offset = kick + echo(d, old);
        el.style.translate = ux * offset + 'px ' + uy * offset + 'px';
        el.style.scale = 1 + 0.0017 * kick;
      }
      if (t < 1) visualRaf = requestAnimationFrame(frame);
      else finish();
    }
    frame(start);
  }
  function success(g, background, finish) {
    prior.style.backgroundImage = background;
    if (g.ball) releaseCore(g, finish);
    else pulse(g.hasPhoto, finish);
  }
  return { start, paint, success, dispose };
}
