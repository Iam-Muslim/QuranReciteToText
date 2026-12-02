// Apply the persisted theme before first paint (no flash).
// Kept as an external file so the app can run under a strict script CSP.
try {
  var theme = localStorage.getItem('quran_theme') || 'dark';
  document.documentElement.dataset.theme = theme;
} catch (error) {
  document.documentElement.dataset.theme = 'dark';
}
