// Hell/Dunkel vor dem ersten Zeichnen setzen (persönliche Wahl, sonst System) – siehe lib/theme.ts
try {
  var t = localStorage.getItem('kaba.theme');
  document.documentElement.dataset.theme = t === 'light' || t === 'dark' ? t : matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
} catch (e) {
  document.documentElement.dataset.theme = 'light';
}
