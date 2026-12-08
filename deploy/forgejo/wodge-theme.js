// The edge restricts frame ancestors to the AstroNote origin.
if (window.parent !== window) {
  let style = document.querySelector('link[rel="stylesheet"][href*="/css/theme-"]');
  let loading;
  window.addEventListener('message', ({ source, data }) => {
    if (source !== window.parent || data?.type !== 'astronote:forge-theme' || !style) return;
    if (data.theme !== 'light' && data.theme !== 'dark') return;
    const theme = `forgejo-${data.theme}`;
    if (loading?.dataset.theme === theme) return;
    loading?.remove();
    loading = undefined;
    if (document.documentElement.dataset.theme === theme) return;

    const css = new URL(style.href);
    css.pathname = css.pathname.replace(/\/theme-[^/]+\.css$/, `/theme-${theme}.css`);
    const next = style.cloneNode();
    next.href = css.href;
    next.dataset.theme = theme;
    next.addEventListener('load', () => {
      if (loading !== next) return;
      document.documentElement.dataset.theme = theme;
      style.remove();
      style = next;
      loading = undefined;
    }, { once: true });
    loading = next;
    style.after(next);
  });
}
