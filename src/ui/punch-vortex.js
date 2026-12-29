const clamp = (p) => Math.max(0, Math.min(1, p));
export const smooth = (p) => {
  const t = clamp(p);
  return t * t * (3 - 2 * t);
};
const mix = (a, b, p) => a + (b - a) * p;

let snapshotCSS;
function getSnapshotCSS() {
  return snapshotCSS ??= [...document.styleSheets].map((sheet) => {
    try {
      return [...sheet.cssRules].map((rule) => rule.cssText).join('\n');
    } catch {
      return '';
    }
  }).join('\n');
}

function newCanvas(width, height, scale) {
  const canvas = document.createElement('canvas');
  canvas.width = Math.ceil(width * scale);
  canvas.height = Math.ceil(height * scale);
  return canvas;
}

// A single raster of the current confirmation sheet. Embed the decoded preview
// at its display size so the SVG image never fetches blob URLs or external assets.
async function captureReview(sheet, button) {
  const { sheetEl, bodyEl } = sheet;
  const width = sheetEl.offsetWidth;
  const height = sheetEl.offsetHeight;
  if (!width || !height) return null;
  const copy = sheetEl.cloneNode(true);
  const fields = sheetEl.querySelectorAll('input');
  copy.querySelectorAll('input').forEach((input, index) => {
    if (input.type !== 'file') input.setAttribute('value', fields[index].value);
  });
  const images = sheetEl.querySelectorAll('img');
  copy.querySelectorAll('img').forEach((img, index) => {
    const live = images[index];
    const w = live.clientWidth;
    const h = live.clientHeight;
    if (!w || !h || !live.complete || !live.naturalWidth) {
      img.removeAttribute('src');
      return;
    }
    const ratio = Math.min(1, Math.max(w / live.naturalWidth, h / live.naturalHeight) * 1.35);
    const bitmap = newCanvas(live.naturalWidth, live.naturalHeight, ratio);
    bitmap.getContext('2d').drawImage(live, 0, 0, bitmap.width, bitmap.height);
    img.src = bitmap.toDataURL('image/jpeg', .88);
  });
  const bodyCopy = copy.querySelector('.sheet-body');
  bodyCopy.style.overflow = 'hidden';
  if (bodyEl.scrollTop) {
    for (const child of bodyCopy.children) child.style.translate = '0 ' + -bodyEl.scrollTop + 'px';
  }
  const buttonCopy = copy.querySelector('[data-testid="' + button.dataset.testid + '"]');
  buttonCopy.style.visibility = 'hidden';
  // SVG has its own viewport. Use the live safe-area values and resolved size.
  const style = getComputedStyle(document.documentElement);
  const host = document.createElement('div');
  host.setAttribute('xmlns', 'http://www.w3.org/1999/xhtml');
  host.style.cssText = 'position:relative;overflow:hidden;width:' + width + 'px;height:' + height + 'px';
  for (const name of ['--safe-top', '--safe-bottom']) {
    host.style.setProperty(name, style.getPropertyValue(name));
  }
  Object.assign(copy.style, {
    position: 'absolute', inset: '0', width: '100%', height: '100%',
    maxWidth: 'none', maxHeight: 'none', animation: 'none', transform: 'none',
    margin: '0', boxShadow: 'none', visibility: 'visible',
  });
  const css = document.createElement('style');
  css.textContent = getSnapshotCSS() + '\n*{animation:none!important;transition:none!important}';
  // :root tokens are defined for HTML. A foreignObject wrapper has its own
  // inheritance root, so copy the tokens used by the normal sheet styles.
  for (const name of style) {
    if (name.startsWith('--') && !host.style.getPropertyValue(name)) {
      host.style.setProperty(name, style.getPropertyValue(name));
    }
  }
  host.style.font = getComputedStyle(sheetEl).font;
  host.append(css, copy);
  const xml = '<svg xmlns="http://www.w3.org/2000/svg" width="' + width + '" height="' + height +
    '"><foreignObject width="100%" height="100%">' +
    new XMLSerializer().serializeToString(host) + '</foreignObject></svg>';
  const image = new Image();
  image.src = 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(xml);
  await image.decode();
  const scale = Math.min(1.35, devicePixelRatio || 1);
  const raster = newCanvas(width, height, scale);
  const context = raster.getContext('2d');
  context.drawImage(image, 0, 0, raster.width, raster.height);
  // Some engines decode the SVG but omit foreignObject pixels.
  if (context.getImageData(raster.width >> 1, 3, 1, 1).data[3] === 0) return null;
  return raster;
}

// Engines that omit SVG foreignObject pixels can still use the same mesh.
// Rasterize just the visible review content, including the decoded photo.
function paintReview(sheet, button, source, scale) {
  const raster = newCanvas(source.width, source.height, scale);
  const ctx = raster.getContext('2d');
  if (!ctx) return null;
  ctx.scale(scale, scale);
  const bodyRect = sheet.bodyEl.getBoundingClientRect();
  const relative = (r) => [r.left - source.left, r.top - source.top, r.width, r.height];
  const rectPath = (r, radius = 0) => {
    ctx.beginPath();
    ctx.roundRect(...relative(r), radius);
  };
  const isVisible = (r, limit) => r.width > 0 && r.height > 0 &&
    r.bottom > limit.top && r.top < limit.bottom;
  const write = (text, rect, style) => {
    ctx.fillStyle = style.color;
    ctx.font = style.font || style.fontWeight + ' ' + style.fontSize + ' ' + style.fontFamily;
    ctx.textBaseline = 'middle';
    ctx.fillText(text, rect.left - source.left, rect.top - source.top + rect.height / 2, rect.width);
  };
  const rootStyle = getComputedStyle(sheet.sheetEl);
  rectPath(source, [parseFloat(rootStyle.borderTopLeftRadius) || 0, parseFloat(rootStyle.borderTopRightRadius) || 0, 0, 0]);
  ctx.clip();
  ctx.fillStyle = rootStyle.backgroundColor;
  ctx.fillRect(0, 0, source.width, source.height);

  for (const el of sheet.sheetEl.querySelectorAll('*')) {
    if (!(el instanceof HTMLElement) || el === button || el.hidden || el.matches('input[type=file]')) continue;
    const rect = el.getBoundingClientRect();
    const inBody = sheet.bodyEl.contains(el) && el !== sheet.bodyEl;
    const limit = inBody ? bodyRect : source;
    if (!isVisible(rect, limit)) continue;
    const style = getComputedStyle(el);
    if (style.visibility === 'hidden' || Number(style.opacity) === 0) continue;
    ctx.save();
    if (inBody) {
      rectPath(limit);
      ctx.clip();
    }
    const radius = parseFloat(style.borderTopLeftRadius) || 0;
    if (style.backgroundColor !== 'rgba(0, 0, 0, 0)') {
      ctx.fillStyle = style.backgroundColor;
      rectPath(rect, radius);
      ctx.fill();
    }
    if (el instanceof HTMLImageElement && el.complete && el.naturalWidth) {
      rectPath(rect, radius);
      ctx.clip();
      const fit = style.objectFit === 'contain' ? Math.min : Math.max;
      const ratio = fit(rect.width / el.naturalWidth, rect.height / el.naturalHeight);
      const width = el.naturalWidth * ratio;
      const height = el.naturalHeight * ratio;
      ctx.drawImage(el, rect.left - source.left + (rect.width - width) / 2,
        rect.top - source.top + (rect.height - height) / 2, width, height);
    } else if (el instanceof HTMLInputElement) {
      const left = rect.left + (parseFloat(style.paddingLeft) || 0);
      const width = Math.max(1, rect.width - (left - rect.left) - (parseFloat(style.paddingRight) || 0));
      write(el.value || el.placeholder, { left, top: rect.top, width, height: rect.height }, style);
    } else {
      for (const node of el.childNodes) {
        if (node.nodeType !== Node.TEXT_NODE || !node.textContent.trim()) continue;
        const range = document.createRange();
        range.selectNodeContents(node);
        const text = range.getBoundingClientRect();
        if (isVisible(text, limit)) write(node.textContent.trim(), text, style);
      }
    }
    ctx.restore();
  }
  return raster;
}

export async function snapshotReview(sheet, button) {
  try {
    const raster = await captureReview(sheet, button);
    if (raster) return raster;
  } catch {
    // Some embedded browsers cannot draw foreignObject images to a canvas.
  }
  if (!sheet.sheetEl.isConnected || sheet.sheetEl.style.visibility === 'hidden') return null;
  const bounds = sheet.sheetEl.getBoundingClientRect();
  return paintReview(sheet, button, bounds, Math.min(1.35, devicePixelRatio || 1));
}

export function createReviewVortex({ sheet, button, dockIcon, viewport, texture }) {
  const source = sheet.sheetEl.getBoundingClientRect();
  const from = button.getBoundingClientRect();
  const to = dockIcon.getBoundingClientRect();
  const width = viewport.width;
  const height = viewport.height;
  const scale = Math.min(1.35, devicePixelRatio || 1);
  const layer = document.createElement('div');
  const canvas = newCanvas(width, height, scale);
  const ctx = canvas.getContext('2d', { alpha: true, desynchronized: true });
  const capsule = document.createElement('div');
  const label = document.createElement('span');
  const icon = dockIcon.querySelector('svg')?.cloneNode(true);
  layer.className = 'punch-vortex';
  layer.setAttribute('aria-hidden', 'true');
  layer.style.left = viewport.left + 'px';
  layer.style.width = width + 'px';
  capsule.className = 'punch-vortex-capsule';
  capsule.style.width = from.width + 'px';
  capsule.style.height = from.height + 'px';
  label.textContent = button.textContent;
  capsule.append(label);
  if (icon) capsule.append(icon);
  layer.append(canvas, capsule);
  sheet.backdropEl.append(layer);

  const body = sheet.sheetEl;
  const center = document.querySelector('.punch-face');
  const baseCenterTranslate = center?.style.translate;
  const baseCenterScale = center?.style.scale;
  // The sheet is stationary in the DOM during a gesture. The fallback retains
  // the real photo and fields if rasterization is unavailable.
  texture ??= ctx && paintReview(sheet, button, source, scale);
  const hasTexture = Boolean(ctx && texture);
  layer.dataset.surface = hasTexture ? 'canvas' : 'live';
  const count = 24;
  const left = Array.from({ length: count + 1 }, () => ({ x: 0, y: 0 }));
  const right = left.map(() => ({ x: 0, y: 0 }));
  const weights = new Float32Array(count);
  const yy = new Float32Array(count + 1);
  const tilt = new Float32Array(count + 1);
  const silhouette = [...left, ...right.slice().reverse()];
  let previous = -1;
  const posX = (rect) => rect.left - viewport.left;
  const backdropColor = getComputedStyle(sheet.backdropEl).backgroundColor;

  function curve(t) {
    const p = smooth(t);
    const envelope = Math.sin(Math.PI * t) ** .82;
    const bottom = mix(source.bottom, to.bottom, p);
    const h = mix(source.height, to.height, smooth(t ** 1.16));
    let total = 0;
    for (let i = 0; i < count; i++) {
      weights[i] = 1 + .35 * envelope * Math.sin((i + .5) / count * Math.PI * 2 + t * 2.2);
      total += weights[i];
    }
    let y = bottom - h;
    for (let i = 0; i <= count; i++) {
      const u = i / count;
      const neck = smooth(p ** (2.25 - 1.65 * u));
      const turn = (u * 1.15 - t * .86) * Math.PI * 2;
      const local = envelope * (.47 + .53 * (1 - u));
      const anchor = Math.sin(Math.PI * u);
      const x = mix(posX(source) + source.width / 2, posX(to) + to.width / 2, p) +
        Math.sin(turn) * local * 58 * anchor + local * 35 * (1 - u);
      const w = Math.min(mix(source.width, to.width, neck) *
        (1 - local + local * (.29 + .71 * Math.abs(Math.cos(turn * .9)))),
      Math.max(44, 2 * Math.min(x + 5, width - x + 5)));
      left[i].x = x - w / 2;
      right[i].x = x + w / 2;
      yy[i] = y;
      tilt[i] = Math.sin(turn + Math.PI * .42) * local * 37 * anchor;
      if (i < count) y += h * weights[i] / total;
    }
    tilt[0] = tilt[count] = 0;
    for (let i = 1; i < count; i++) limitTilt(i, i - 1);
    for (let i = count - 1; i > 0; i--) limitTilt(i, i + 1);
    for (let i = 0; i <= count; i++) {
      left[i].y = yy[i] - tilt[i];
      right[i].y = yy[i] + tilt[i];
    }
  }

  function limitTilt(i, neighbor) {
    const limit = Math.abs(yy[i] - yy[neighbor]) * .66;
    tilt[i] = Math.max(tilt[neighbor] - limit, Math.min(tilt[i], tilt[neighbor] + limit));
  }

  function trace(points, rounded = false) {
    ctx.beginPath();
    const last = points.at(-1);
    const first = points[0];
    ctx.moveTo(rounded ? (last.x + first.x) / 2 : first.x, rounded ? (last.y + first.y) / 2 : first.y);
    for (let i = 0; i < points.length; i++) {
      const a = points[i];
      const b = points[(i + 1) % points.length];
      if (rounded) ctx.quadraticCurveTo(a.x, a.y, (a.x + b.x) / 2, (a.y + b.y) / 2);
      else ctx.lineTo(a.x, a.y);
    }
    ctx.closePath();
  }

  function drawMesh(t, bank) {
    const opacity = 1 - smooth((t - .91) / .09);
    ctx.setTransform(scale, 0, 0, scale, 0, 0);
    ctx.clearRect(0, 0, width, height);
    if (opacity <= .002) return;
    curve(t);
    ctx.globalAlpha = opacity;
    ctx.save();
    trace(silhouette, true);
    ctx.clip();
    ctx.fillStyle = '#f5fff8';
    ctx.fillRect(0, 0, width, height);
    const sh = texture.height / count;
    for (let i = 0; i < count; i++) {
      const tl = left[i], tr = right[i], bl = left[i + 1], br = right[i + 1];
      const x = (tl.x + tr.x) / 2, y = (tl.y + tr.y) / 2;
      const w = Math.max(tr.x - tl.x, br.x - bl.x);
      const dy = ((tr.y - tl.y) + (br.y - bl.y)) / 2;
      ctx.setTransform(scale * w / texture.width, scale * dy / texture.width,
        scale * ((bl.x + br.x) / 2 - x) / sh, scale * ((bl.y + br.y) / 2 - y) / sh,
        scale * (x - w / 2), scale * (y - dy / 2));
      const overlap = i === count - 1 ? 0 : 1.4;
      ctx.drawImage(texture, 0, i * sh, texture.width, sh + overlap, 0, 0, texture.width, sh + overlap);
      ctx.setTransform(scale, 0, 0, scale, 0, 0);
      const light = .5 + .5 * Math.sin(i / count * 7 - t * 4);
      ctx.fillStyle = 'rgba(37,143,106,' + (bank * .12 * light + smooth((t - .48) / .4) * .42) + ')';
      trace([tl, tr, br, bl]);
      ctx.fill();
    }
    ctx.restore();
    ctx.lineWidth = 1.6;
    ctx.strokeStyle = 'rgba(175,255,222,' + bank * .9 + ')';
    trace(silhouette, true);
    ctx.stroke();
    ctx.beginPath();
    left.forEach((point, i) => i ? ctx.lineTo(point.x, point.y) : ctx.moveTo(point.x, point.y));
    ctx.strokeStyle = 'rgba(16,161,114,' + bank * .65 + ')';
    ctx.lineWidth = 2;
    ctx.stroke();
    ctx.globalAlpha = 1;
  }

  return {
    render(t) {
      if (Math.abs(t - previous) < .001 && (t === previous || (t !== 0 && t !== 1))) return;
      previous = t;
      const bank = Math.sin(Math.PI * t) ** 1.15;
      const p = smooth(t);
      if (hasTexture) {
        body.style.visibility = t > 0 ? 'hidden' : '';
        drawMesh(t, bank);
      } else {
        body.style.transform = 'translateY(' + (to.bottom - source.bottom) * p + 'px) scale(' +
          mix(1, to.width / source.width, p) + ',' + mix(1, to.height / source.height, p) +
          ') skewX(' + bank * 18 + 'deg)';
        body.style.opacity = 1 - smooth((t - .79) / .21);
        button.style.visibility = t > 0 ? 'hidden' : '';
      }
      dockIcon.style.visibility = t > 0 ? 'hidden' : '';
      layer.style.visibility = t > 0 ? 'visible' : 'hidden';
      // Use a translation and scaling of a fixed capsule to avoid per-frame layout.
      const sx = mix(1, to.width / from.width, p);
      const sy = mix(1, to.height / from.height, p);
      capsule.style.transform = 'translate3d(' + mix(posX(from), posX(to), p) + 'px,' +
        mix(from.top, to.top, p) + 'px,0) scale(' + sx + ',' + sy + ')';
      capsule.style.borderRadius = (from.height * sy / (2 * sx)) + 'px / ' + from.height / 2 + 'px';
      capsule.style.setProperty('--charge', t * 100 + '%');
      capsule.style.setProperty('--charge-alpha', t * .94);
      label.style.opacity = 1 - smooth((t - .04) / .30);
      label.style.scale = 1 / sx + ' ' + 1 / sy;
      if (icon) {
        icon.style.opacity = smooth((t - .30) / .32);
        icon.style.scale = label.style.scale;
      }
      sheet.backdropEl.style.backgroundColor = 'color-mix(in srgb, ' + backdropColor + ' ' +
        ((1 - p) * 100) + '%, transparent)';
      if (center) {
        center.style.translate = '0 ' + bank * 6 + 'px';
        center.style.scale = 1 - .035 * bank;
      }
    },
    dispose() {
      layer.remove();
      body.style.visibility = body.style.transform = body.style.opacity = '';
      button.style.visibility = dockIcon.style.visibility = sheet.backdropEl.style.backgroundColor = '';
      if (center) {
        center.style.translate = baseCenterTranslate;
        center.style.scale = baseCenterScale;
      }
    },
  };
}
