// Runs before first paint, so the page never flashes the wrong theme or the
// wrong screen. It is a file rather than an inline script because the
// Content-Security-Policy allows no inline script at all.
(function () {
  var root = document.documentElement;
  var theme = 'dark';
  var view = 'gate';
  try {
    // The app was first called Airlock: carry a saved theme choice over once.
    var old = localStorage.getItem('airlock-theme');
    if (old) {
      if (!localStorage.getItem('astronote-theme')) localStorage.setItem('astronote-theme', old);
      localStorage.removeItem('airlock-theme');
    }
    localStorage.removeItem('airlock-unlocked');
    theme = localStorage.getItem('astronote-theme');
    if (theme !== 'light' && theme !== 'dark') {
      theme = matchMedia('(prefers-color-scheme: light)').matches ? 'light' : 'dark';
    }
    // A hint only: whether this browser was unlocked a moment ago. It decides
    // which skeleton is drawn while the real check runs.
    if (localStorage.getItem('astronote-unlocked') === '1') view = 'app';
  } catch (e) {
    theme = 'dark';
  }
  root.classList.toggle('light-theme', theme === 'light');
  root.dataset.view = view;
})();
