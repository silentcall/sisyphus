// Theme (Amendment 2026-09-27b). Loaded in <head>, before the stylesheet is
// applied to anything, so a light page never flashes dark first. It sets
// data-theme="light" or "dark" on <html>; app.css keys the palette off that.
//
// The choice is a per-browser convenience, nothing more: it lives in
// localStorage, which may be unavailable (private window, blocked storage),
// so every access is guarded and "system" is the answer when it is.

(() => {
  const KEY = "sisyphus-theme";
  const CHOICES = ["system", "light", "dark"];
  const media = window.matchMedia ? window.matchMedia("(prefers-color-scheme: light)") : null;

  function read() {
    try {
      const saved = window.localStorage.getItem(KEY);
      return CHOICES.includes(saved) ? saved : "system";
    } catch {
      return "system";
    }
  }

  function apply(choice) {
    const light = choice === "light" || (choice === "system" && media !== null && media.matches);
    document.documentElement.dataset.theme = light ? "light" : "dark";
  }

  let choice = read();
  apply(choice);
  // Following the system means following it live, not only at load.
  media?.addEventListener?.("change", () => {
    if (choice === "system") apply(choice);
  });

  window.sisyphusTheme = {
    choices: CHOICES,
    get: () => choice,
    set(next) {
      if (!CHOICES.includes(next)) return;
      choice = next;
      try {
        window.localStorage.setItem(KEY, next);
      } catch {
        // Not remembered in this browser; it still applies until reload.
      }
      apply(choice);
    },
  };
})();
