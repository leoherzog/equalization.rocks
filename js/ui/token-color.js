// Resolve theme colour tokens for canvas drawing (ARCHITECTURE.md §2.4).
// A token such as `--wa-color-brand-fill-loud` may hold `light-dark(...)` or `var(...)` text that a canvas cannot
// use; a probe element's computed `color` resolves it to rgb() for the current colour scheme.
// The page's colour scheme belongs to the host: its header theme menu toggles the class `wa-dark` on <html>.

/**
 * Resolve a colour token (which may be `light-dark()` or a chain of `var()`) to an `rgb()`/`rgba()` string.
 * @param {Element} scope element whose cascade the token is read from (e.g. the canvas's parent)
 * @param {string} token custom property name, e.g. '--wa-color-brand-fill-loud'
 * @returns {string}
 */
export function tokenColor(scope, token) {
  const probe = document.createElement('i');
  probe.hidden = true;
  probe.style.color = `var(${token})`;
  scope.append(probe);
  const value = getComputedStyle(probe).color;
  probe.remove();
  return value;
}

/** Tokens that exist on :root once the kit's theme and palette stylesheets are applied. */
const READY_TOKENS = ['--wa-color-text-normal', '--wa-color-neutral-10'];
/** @type {Promise<void>|null} */ let readyPromise = null;

/**
 * Whether the theme's colour tokens are in the cascade. The kit script adds its stylesheets asynchronously,
 * so a canvas mounted early can find the tokens undefined and would draw in the inherited text colour.
 * @returns {boolean}
 */
export function themeReady() {
  const style = getComputedStyle(document.documentElement);
  return READY_TOKENS.every((t) => style.getPropertyValue(t).trim() !== '');
}

/**
 * Resolves once {@link themeReady} is true (checked every 50 ms), or after 20 s if the kit never arrives.
 * @returns {Promise<void>}
 */
export function whenThemeReady() {
  readyPromise ??= new Promise((resolve) => {
    const giveUp = performance.now() + 20_000;
    const check = () => (themeReady() || performance.now() > giveUp ? resolve() : setTimeout(check, 50));
    check();
  });
  return readyPromise;
}

/**
 * Call `fn` whenever the effective colour scheme may have changed: the system preference changes (the host's
 * "Auto" follows it), or the host's theme menu adds or removes the class `wa-dark` on <html>. Several changes in
 * one frame give one call, in the next animation frame, when the
 * new colours are in the cascade. Canvases that copy control colours may want to redraw again after ~300 ms,
 * in case a control animates its colour change.
 * @param {() => void} fn
 * @returns {() => void} unsubscribe
 */
export function onThemeChange(fn) {
  let frame = 0;
  const schedule = () => {
    if (frame) return;
    frame = requestAnimationFrame(() => {
      frame = 0;
      fn();
    });
  };
  const media = matchMedia('(prefers-color-scheme: dark)');
  media.addEventListener('change', schedule);
  // Other classes come and go on <html> too (open dialogs); only a change of `wa-dark` is a theme change.
  const root = document.documentElement;
  let dark = root.classList.contains('wa-dark');
  const observer = new MutationObserver(() => {
    const now = root.classList.contains('wa-dark');
    if (now === dark) return;
    dark = now;
    schedule();
  });
  observer.observe(root, { attributes: true, attributeFilter: ['class'] });
  return () => {
    media.removeEventListener('change', schedule);
    observer.disconnect();
    if (frame) cancelAnimationFrame(frame);
    frame = 0;
  };
}
