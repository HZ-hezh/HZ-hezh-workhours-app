const clamp = (value) => Math.min(1, Math.max(0, value));
const mix = (a, b, progress) => a + (b - a) * progress;
const smooth = (value) => {
  const x = clamp(value);
  return x * x * (3 - 2 * x);
};
const ease = (value) => 1 - (1 - clamp(value)) ** 3;
const reduced = () => matchMedia('(prefers-reduced-motion: reduce)').matches;
const viewport = (camera) => camera.querySelector('.camera-fs-viewport');

export function shutterFlash(camera) {
  if (reduced()) return;
  const flash = document.createElement('div');
  flash.className = 'photo-fold-flash';
  camera.append(flash);
  flash
    .animate([{ opacity: 0 }, { opacity: 0.68, offset: 0.12 }, { opacity: 0 }], {
      duration: 135,
      easing: 'ease-out',
    })
    .finished.then(
      () => flash.remove(),
      () => flash.remove(),
    );
}

export function freezeViewfinder(camera, frame) {
  const canvas = document.createElement('canvas');
  canvas.width = frame.width;
  canvas.height = frame.height;
  canvas.getContext('2d').drawImage(frame.bitmap, 0, 0);
  canvas.className = 'photo-fold-freeze';
  viewport(camera).prepend(canvas);
  return () => canvas.remove();
}

export async function playPhotoFold({ camera, sheet, preview, reverse, signal }) {
  if (reduced() || signal.aborted || !camera.isConnected) return;
  const image = new Image();
  image.className = 'photo-fold-image';
  image.setAttribute('aria-hidden', 'true');
  image.src = preview.currentSrc || preview.src;
  try {
    await image.decode();
  } catch {
    return;
  }
  if (signal.aborted || !camera.isConnected || !preview.isConnected) return;
  const { sheetEl, backdropEl } = sheet;
  const a = viewport(camera).getBoundingClientRect();
  const b = preview.getBoundingClientRect();
  if (!a.width || !a.height || !b.width || !b.height) return;
  const radius = parseFloat(getComputedStyle(preview.parentElement).borderTopLeftRadius) || 0;
  const controls = [...camera.querySelectorAll('.camera-fs-top,.camera-fs-bottom')];
  const content = [...sheetEl.children];
  document.body.append(image);
  preview.parentElement.classList.add('photo-fold-source');
  camera.classList.add('photo-fold-running');
  const before = { inert: backdropEl.inert, cameraInert: camera.inert };
  backdropEl.inert = camera.inert = true;

  function render(p) {
    const g = smooth((p - 0.03) / 0.94);
    const swing = Math.sin(Math.PI * g);
    image.style.width = mix(a.width, b.width, g) + 'px';
    image.style.height = mix(a.height, b.height, g) + 'px';
    const x = mix(a.left, b.left, g);
    const y = mix(a.top, b.top, g) + 11 * swing;
    image.style.transform = 'translate3d(' + x + 'px,' + y + 'px,0)';
    image.style.borderRadius = mix(0, radius, g) + 5 * swing + 'px';
    // Keep the baked stamp in view while a narrow frame crops a wide photo.
    const targetCropsWidth = b.width / b.height < image.naturalWidth / image.naturalHeight;
    const horizontalCrop = targetCropsWidth ? 50 * smooth((g - 0.9) / 0.1) : 0;
    image.style.objectPosition = horizontalCrop + '% bottom';
    image.style.boxShadow =
      '0 ' + 12 * swing + 'px ' + 28 * swing + 'px rgba(0,0,0,' + 0.22 * swing + ')';
    sheetEl.style.translate = '0 ' + (1 - ease((p - 0.13) / 0.87)) * 103 + '%';
    for (const el of content) el.style.opacity = smooth((p - 0.6) / 0.39);
    const fade = ease(p / 0.31);
    for (const [index, el] of controls.entries()) {
      el.style.translate = '0 ' + (index ? 1 : -1) * fade * 100 + '%';
      el.style.opacity = 1 - fade;
    }
    camera.style.backgroundColor = 'rgba(13,12,11,' + (1 - ease(p / 0.45)) + ')';
  }

  await new Promise((resolve) => {
    let raf;
    const interruptions = new AbortController();
    const stop = () => {
      cancelAnimationFrame(raf);
      interruptions.abort();
      resolve();
    };
    for (const [target, event] of [
      [window, 'resize'],
      [document, 'visibilitychange'],
      [signal, 'abort'],
    ]) {
      target.addEventListener(event, stop, { signal: interruptions.signal });
    }
    const start = performance.now();
    render(reverse ? 1 : 0);
    camera.classList.remove('photo-fold-preparing');
    function frame(now) {
      const progress = clamp((now - start) / (reverse ? 520 : 680));
      render(reverse ? 1 - progress : progress);
      if (progress < 1) raf = requestAnimationFrame(frame);
      else stop();
    }
    raf = requestAnimationFrame(frame);
  });

  image.remove();
  preview.parentElement.classList.remove('photo-fold-source');
  camera.classList.remove('photo-fold-running');
  backdropEl.inert = before.inert;
  camera.inert = before.cameraInert;
  camera.style.backgroundColor = '';
  sheetEl.style.translate = '';
  for (const el of content) el.style.opacity = '';
  for (const el of controls) el.style.opacity = el.style.translate = '';
}
