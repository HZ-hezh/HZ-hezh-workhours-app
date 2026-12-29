export const clamp = value => Math.max(0, Math.min(1, value));
export function smooth(value) {
  const t = clamp(value);
  return t * t * (3 - 2 * t);
}
const mix = (a, b, t) => a + (b - a) * t;
let styles;

// Snapshot once per review revision. Inline a small decoded preview, never the original photo.
export async function snapshotReview({ sheetEl, bodyEl }) {
  const w = sheetEl.offsetWidth, h = sheetEl.offsetHeight;
  const copy = sheetEl.cloneNode(true);
  const inputs = sheetEl.querySelectorAll('input');
  copy.querySelectorAll('input').forEach((input, i) => {
    if (input.type !== 'file') input.setAttribute('value', inputs[i].value);
  });
  const photo = sheetEl.querySelector('[data-role=preview-img]');
  const bitmap = document.createElement('canvas');
  const ctx = bitmap.getContext('2d');
  const ratio = Math.min(1, 720 / photo.naturalWidth);
  bitmap.width = photo.naturalWidth * ratio;
  bitmap.height = photo.naturalHeight * ratio;
  ctx.drawImage(photo, 0, 0, bitmap.width, bitmap.height);
  copy.querySelector('[data-role=preview-img]').src = bitmap.toDataURL('image/jpeg', .9);
  copy.querySelector('.sheet-body').firstElementChild.style.translate = '0 -' + bodyEl.scrollTop + 'px';
  copy.classList.add('punch-snapshot');
  const css = document.createElement('style');
  styles ??= [...document.styleSheets].filter(s => !s.href || new URL(s.href).origin === location.origin)
    .flatMap(s => [...s.cssRules].map(rule => rule.cssText)).join('\n');
  css.textContent = styles;
  copy.style.setProperty('--safe-bottom', getComputedStyle(sheetEl).getPropertyValue('--safe-bottom'));
  copy.prepend(css);
  const xml = new XMLSerializer().serializeToString(copy);
  const image = new Image();
  image.src = 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(
    `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}"><foreignObject width="100%" height="100%">${xml}</foreignObject></svg>`);
  await image.decode();
  bitmap.width = w;
  bitmap.height = h;
  ctx.drawImage(image, 0, 0);
  return ctx.getImageData(w >> 1, 4, 1, 1).data[3] ? bitmap : null;
}

// Project adjacent strips through a shared curved outline. Clamp tilt to prevent folds crossing.
function drawSurface(ctx, image, source, target, t, bank) {
  const count = 24, p = smooth(t), envelope = Math.sin(Math.PI * t) ** .82;
  const height = mix(source.height, target.height, smooth(t ** 1.16));
  const weights = Array.from({ length: count }, (_, i) =>
    1 + .35 * envelope * Math.sin((i + .5) / count * Math.PI * 2 + t * 2.2));
  const unit = height / weights.reduce((sum, w) => sum + w);
  let y = mix(source.bottom, target.bottom, p) - height;
  const rows = [];
  for (let i = 0; i <= count; i++) {
    const u = i / count, turn = (u * 1.15 - t * .86) * Math.PI * 2;
    const local = envelope * (1 - .53 * u), bend = local * Math.sin(Math.PI * u);
    const x = mix(source.x + source.width / 2, target.x + target.width / 2, p)
      + Math.sin(turn) * bend * 58 + local * 35 * (1 - u);
    const w = mix(source.width, target.width, smooth(p ** (2.25 - 1.65 * u)));
    const half = Math.min(w * (1 - .71 * local * (1 - Math.abs(Math.cos(turn * .9)))) / 2,
      Math.max(22, Math.min(x + 5, innerWidth - x + 5)));
    rows.push({ x, y, half, tilt: Math.sin(turn + Math.PI * .42) * bend * 37 });
    if (i < count) y += unit * weights[i];
  }
  for (const direction of [1, -1]) {
    for (let i = direction > 0 ? 1 : count - 1; i > 0 && i < count; i += direction) {
      const row = rows[i], prev = rows[i - direction], limit = Math.abs(row.y - prev.y) * .66;
      row.tilt = Math.max(prev.tilt - limit, Math.min(prev.tilt + limit, row.tilt));
    }
  }
  const edge = side => rows.map(r => [r.x + side * r.half, r.y + side * r.tilt]);
  const outline = new Path2D(), left = edge(-1);
  for (const point of left.concat(edge(1).reverse())) outline.lineTo(...point);
  outline.closePath();
  ctx.save();
  ctx.clip(outline);
  ctx.fillStyle = '#f5fff8';
  ctx.fill(outline);
  const step = image.height / count;
  for (let i = 0; i < count; i++) {
    const a = rows[i], b = rows[i + 1], half = Math.max(a.half, b.half);
    const tilt = (a.tilt + b.tilt) / 2;
    ctx.save();
    ctx.transform(2 * half / image.width, 2 * tilt / image.width,
      (b.x - a.x) / step, (b.y - a.y) / step, a.x - half, a.y - tilt);
    ctx.drawImage(image, 0, i * step, image.width, step + 1.4, 0, 0, image.width, step + 1.4);
    ctx.fillStyle = 'rgba(37,143,106,' + (.06 * bank * (1 + Math.sin(i / count * 7 - t * 4))
      + smooth((t - .48) / .4) * .42) + ')';
    ctx.fillRect(0, 0, image.width, step);
    ctx.restore();
  }
  ctx.restore();
  ctx.strokeStyle = 'rgba(175,255,222,' + bank * .9 + ')';
  ctx.lineWidth = 1.6;
  ctx.stroke(outline);
  ctx.beginPath();
  for (const point of left) ctx.lineTo(...point);
  ctx.strokeStyle = 'rgba(16,161,114,' + bank * .65 + ')';
  ctx.stroke();
}

export function createReviewVortex({ sheetEl, backdropEl }, button, dock, texture) {
  const source = sheetEl.getBoundingClientRect(), from = button.getBoundingClientRect();
  const to = dock.getBoundingClientRect(), center = document.querySelector('.punch-face');
  backdropEl.insertAdjacentHTML('beforeend',
    '<div class="punch-vortex" aria-hidden="true"><canvas></canvas><div class="punch-vortex-capsule"><span></span></div></div>');
  const layer = backdropEl.lastElementChild;
  const canvas = layer.firstElementChild, capsule = layer.lastElementChild;
  const label = capsule.firstElementChild, icon = dock.querySelector('svg')?.cloneNode(true);
  label.textContent = button.textContent;
  if (icon) capsule.append(icon);
  capsule.style.cssText = `width:${from.width}px;height:${from.height}px`;
  const scale = Math.min(devicePixelRatio, 1.35);
  canvas.width = innerWidth * scale;
  canvas.height = innerHeight * scale;
  const ctx = texture && canvas.getContext('2d');
  ctx?.scale(scale, scale);
  layer.dataset.surface = ctx ? 'canvas' : 'live';
  let previous;
  return function render(t) {
    if (t === previous) return;
    previous = t;
    const p = smooth(t), bank = Math.sin(Math.PI * t) ** 1.15;
    const sx = mix(1, to.width / from.width, p), sy = mix(1, to.height / from.height, p);
    if (ctx) {
      ctx.clearRect(0, 0, canvas.width, canvas.height);
      if (t > 0 && t < 1) drawSurface(ctx, texture, source, to, t, bank);
      canvas.style.opacity = 1 - smooth((t - .91) / .09);
      sheetEl.style.opacity = t ? '0' : '';
    } else {
      sheetEl.style.transform = t ? `translateY(${(to.bottom - source.bottom) * p}px) scale(${sx},${mix(1, to.height / source.height, p)}) skewX(${bank * 18}deg)` : '';
      sheetEl.style.opacity = t ? 1 - smooth((t - .79) / .21) : '';
      button.style.opacity = t ? '0' : '';
    }
    dock.style.opacity = t ? '0' : '';
    layer.hidden = !t;
    backdropEl.style.backgroundColor = t ? `rgba(24,26,44,${.27 * (1 - p)})` : '';
    if (center) center.style.transform = t ? `translateY(${6 * bank}px) scale(${1 - .035 * bank})` : '';
    capsule.style.transform = `translate(${mix(from.x, to.x, p)}px,${mix(from.y, to.y, p)}px) scale(${sx},${sy})`;
    capsule.style.borderRadius = `${from.height * sy / (2 * sx)}px / 50%`;
    capsule.style.setProperty('--charge', t * 100 + '%');
    capsule.style.setProperty('--charge-alpha', t * .94);
    label.style.opacity = 1 - smooth((t - .04) / .30);
    if (icon) {
      icon.style.scale = 1 / sx + ' ' + 1 / sy;
      icon.style.opacity = smooth((t - .30) / .32);
    }
  };
}
