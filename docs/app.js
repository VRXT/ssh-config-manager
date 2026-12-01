// Small enhancements; the page reads the same without any of them.
(() => {
  // ---- copy buttons
  for (const b of document.querySelectorAll('[data-copy]')) {
    b.addEventListener('click', async () => {
      try {
        await navigator.clipboard.writeText(b.dataset.copy);
        b.textContent = 'Copied';
      } catch {
        b.textContent = 'Select and copy';
      }
      setTimeout(() => (b.textContent = 'Copy'), 1600);
    });
  }

  // ---- screenshots: the one for the visitor's theme, else the dark one, else the older picture, else a frame that names it
  for (const fig of document.querySelectorAll('.shot')) {
    const img = fig.querySelector('img');
    if (!img) continue;
    const steps = [
      // the light picture is not there: show the dark one in both themes
      () => { const had = fig.querySelectorAll('source').length; fig.querySelectorAll('source').forEach(s => s.remove()); return had > 0; },
      // neither is there yet: the picture the page had before
      () => { const old = img.dataset.fallback; if (!old) return false; delete img.dataset.fallback; img.src = old; return true; },
    ];
    const failed = () => {
      while (steps.length) {
        if (steps.shift()()) return;
      }
      if (!fig.classList.contains('has-video')) fig.classList.add('missing');
    };
    img.addEventListener('error', failed);
    // it may have failed before this script ran
    if (img.complete && img.naturalWidth === 0 && img.currentSrc) failed();
  }

  // ---- moving shots: an MP4 of the same name is used when there is one (smaller and sharper than a GIF), else the GIF stays
  const still = matchMedia('(prefers-reduced-motion: reduce)').matches;
  for (const fig of document.querySelectorAll('.shot[data-video]')) {
    const base = fig.dataset.video;
    const img = fig.querySelector('img');
    const tries = matchMedia('(prefers-color-scheme: light)').matches ? [base + '-light.mp4', base + '-dark.mp4'] : [base + '-dark.mp4'];
    const video = document.createElement('video');
    video.muted = true;
    video.loop = true;
    video.playsInline = true;
    video.preload = 'metadata';
    // someone who asked for less motion starts it themselves
    video.autoplay = !still;
    video.controls = still;
    video.hidden = true;
    if (img) video.setAttribute('aria-label', img.alt);
    const next = () => {
      const src = tries.shift();
      if (src) video.src = src; else video.remove();
    };
    video.addEventListener('error', next);
    video.addEventListener('loadeddata', () => {
      video.hidden = false;
      fig.classList.remove('missing');
      fig.classList.add('has-video');
    });
    fig.append(video);
    next();
  }

  // ---- pictures open full size
  const zoom = document.getElementById('zoom');
  if (zoom && zoom.showModal) {
    const big = zoom.querySelector('img');
    for (const img of document.querySelectorAll('[data-zoom]')) {
      img.tabIndex = 0;
      img.setAttribute('role', 'button');
      const open = () => { big.src = img.currentSrc || img.src; big.alt = img.alt; zoom.showModal(); };
      img.addEventListener('click', open);
      img.addEventListener('keydown', e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); open(); } });
    }
    zoom.addEventListener('click', () => zoom.close());
  }

  // ---- current version and a direct link to the file, from Open VSX
  fetch('https://open-vsx.org/api/vrxt/ssh-config-manager')
    .then(r => (r.ok ? r.json() : Promise.reject()))
    .then(d => {
      if (d.version) document.getElementById('ver').textContent = '· v' + d.version;
      const file = d.files && d.files.download;
      const link = document.getElementById('vsix');
      if (file && link && /^https:\/\/open-vsx\.org\//.test(file)) {
        link.href = file;
        link.textContent = `Download v${d.version} (.vsix)`;
        document.getElementById('stats').innerHTML = 'Older versions are on <a href="https://github.com/VRXT/ssh-config-manager/releases" rel="noopener">GitHub Releases</a>.';
      }
    })
    .catch(() => {});
})();
