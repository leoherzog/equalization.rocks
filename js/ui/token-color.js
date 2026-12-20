// Resolve femto colour tokens for canvas drawing ([UI §6.4], ARCHITECTURE.md §2.4).
// `getPropertyValue('--femto-primary')` returns `light-dark(...)` text that a canvas cannot use; a probe
// element's computed `color` resolves it to rgb() for the current scheme.

/**
 * Resolve a femto colour token (which may be `light-dark()`) to an `rgb()`/`rgba()` string.
 * @param {Element} scope element whose cascade the token is read from (e.g. the canvas's parent)
 * @param {string} token custom property name, e.g. '--femto-primary'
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

/**
 * Call `fn` whenever the effective colour scheme may have changed: the system preference changes, or
 * Settings changes `data-theme` on `<html>`. femto animates form colours for 0.2 s after a switch, so
 * canvases that copy control colours may want to redraw again after ~300 ms.
 * @param {() => void} fn
 * @returns {() => void} unsubscribe
 */
export function onThemeChange(fn) {
  const media = matchMedia('(prefers-color-scheme: dark)');
  const onMedia = () => fn();
  media.addEventListener('change', onMedia);
  const observer = new MutationObserver(() => fn());
  observer.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] });
  return () => {
    media.removeEventListener('change', onMedia);
    observer.disconnect();
  };
}
