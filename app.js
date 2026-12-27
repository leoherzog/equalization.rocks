// Entry module: the three tabs, the tab/hash owner and the color theme picked in the header.

import { initTabs, keepActiveTabInView, onRoute } from './tabs.js';
import './signalchain.js';
import './mixer.js';
import { installInputMode } from './shared/input-mode.js';
import { installTouchSliders } from './shared/touch-sliders.js';

// The kit script sets this global on its first line, so it is missing when the script was blocked or failed.
if (!window.WebAwesomeKitConfig) document.getElementById('kit-failed').hidden = false;

// A page on the Home Screen has no reload button of its own. The page from before this button may still load this module.
document.querySelector('#kit-failed button')?.addEventListener('click', () => location.reload());

installInputMode();
installTouchSliders();
initTabs();
keepActiveTabInView(document.getElementById('tabs'));

// Session Musician starts the first time its tab is the route (at load or later). Its gate, lock and code are lazy.
let sessionStarted = false;
onRoute((r) => {
  if (r.tab !== 'session' || sessionStarted) return;
  sessionStarted = true;
  import('./js/boot.js').catch((err) => {
    console.error('Session Musician failed to load', err);
    // The panel must explain itself: replace the starting line with one sentence.
    const p = document.createElement('p');
    p.id = 'session-loading';
    p.className = 'wa-caption-m';
    p.textContent = 'Session Musician could not be loaded. Check the connection and reload the page.';
    const reload = document.createElement('wa-button');
    reload.textContent = 'Reload the page';
    reload.addEventListener('click', () => location.reload());
    p.append(' ', reload);
    document.getElementById('session-root').replaceChildren(p);
  });
});

// --- Theme ---

const THEME_ICONS = { auto: 'circle-half-stroke', light: 'sun-bright', dark: 'moon' };
const themeDropdown = document.getElementById('theme-dropdown');
let mode = 'auto';
try {
  mode = localStorage.getItem('colorScheme') ?? 'auto';
} catch {
  // Expected where site storage is blocked.
}
if (!(mode in THEME_ICONS)) mode = 'auto';

function applyTheme() {
  window.applyColorScheme(mode);
  document.getElementById('theme-icon').name = THEME_ICONS[mode];
  // The dropdown toggles the picked item's own check, so every item is written each time. The attribute, not the
  // property: this can run before the kit has defined the items.
  for (const item of themeDropdown.querySelectorAll('wa-dropdown-item')) item.checked = item.getAttribute('value') === mode;
}

applyTheme();
matchMedia('(prefers-color-scheme: dark)').addEventListener('change', applyTheme);

themeDropdown.addEventListener('wa-select', (e) => {
  mode = e.detail.item.value;
  try {
    localStorage.setItem('colorScheme', mode);
  } catch {
    // Expected where site storage is blocked.
  }
  applyTheme();
});
