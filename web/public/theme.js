(function () {
  var theme = 'dark';
  try {
    theme = localStorage.getItem('astronote-theme');
    if (theme !== 'light' && theme !== 'dark') {
      theme = matchMedia('(prefers-color-scheme: light)').matches ? 'light' : 'dark';
    }
  } catch (e) {
    theme = 'dark';
  }
  document.documentElement.classList.toggle('dark', theme === 'dark');
})();
