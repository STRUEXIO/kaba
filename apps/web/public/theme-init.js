// Hell/Dunkel vor dem ersten Zeichnen setzen (persönliche Wahl, sonst System) – siehe lib/theme.ts
try {
  var t = localStorage.getItem('kaba.theme');
  document.documentElement.dataset.theme = t === 'light' || t === 'dark' ? t : matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
} catch (e) {
  document.documentElement.dataset.theme = 'light';
}

// Establish the language before evaluating any module-level labels.
(function () {
  var requested = new URLSearchParams(location.search).get('lang');
  var lang = /^en(-|$)/i.test(navigator.language) ? 'en' : 'de';
  try {
    var saved = localStorage.getItem('kaba.language');
    if (saved === 'en' || saved === 'de') lang = saved;
  } catch {}
  if (requested === 'en' || requested === 'de') {
    lang = requested;
    try { localStorage.setItem('kaba.language', lang); } catch {}
  }
  document.documentElement.lang = lang;
  if (lang === 'en') document.addEventListener('DOMContentLoaded', function () {
    document.querySelector('link[rel="manifest"]')?.setAttribute('href', '/manifest.en.webmanifest');
    document.querySelector('meta[name="description"]')?.setAttribute('content', 'KaBa – Kanban for teams');
  });
  try { document.cookie = 'kaba_lang=' + lang + '; Path=/; Max-Age=31536000; SameSite=Lax' + (location.protocol === 'https:' ? '; Secure' : ''); } catch {}
})();
