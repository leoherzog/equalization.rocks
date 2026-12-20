// Entry module: the three tabs, the tab/hash owner and the color theme picked in the header.

import { initTabs, onRoute } from './tabs.js';
import './signalchain.js';
import './mixer.js';

initTabs();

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
    document.getElementById('session-root').replaceChildren(p);
  });
});

// --- Theme ---

const THEME_ICONS = { auto: 'circle-half-stroke', light: 'sun-bright', dark: 'moon' };
const darkQuery = matchMedia('(prefers-color-scheme: dark)');

function applyTheme(mode) {
  const isDark = mode === 'dark' || (mode === 'auto' && darkQuery.matches);
  document.documentElement.classList.toggle('wa-dark', isDark);
  document.getElementById('theme-icon').name = THEME_ICONS[mode];
}

function setTheme(mode) {
  localStorage.setItem('colorScheme', mode);
  applyTheme(mode);
}

applyTheme(localStorage.getItem('colorScheme') || 'auto');
darkQuery.addEventListener('change', () => {
  applyTheme(localStorage.getItem('colorScheme') || 'auto');
});

document.getElementById('theme-dropdown').addEventListener('wa-select', (e) => {
  setTheme(e.detail.item.value);
});
