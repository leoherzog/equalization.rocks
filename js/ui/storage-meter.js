// The storage meter of Songs and of Settings, with the line below it (ARCHITECTURE.md §2.10). No DOM access at import time.

import { getDevice } from '../../shared/device.js';
import { fmtBytes } from './format.js';

/**
 * Show how much of its space the site uses. On Android and in WebKit the quota is a share of the disk, whether that is
 * free or not, so only the used space shows there.
 * @param {HTMLMeterElement|null} meter from 0 to 1
 * @param {HTMLElement|null} text
 * @param {StorageEstimate} estimate
 */
export function showStorage(meter, text, { usage = 0, quota = 0 }) {
  const { android, webkit } = getDevice();
  const real = quota > 0 && !android && !webkit;
  if (meter) {
    meter.value = real ? Math.min(1, usage / quota) : 0;
    meter.hidden = !real;
  }
  if (text) text.textContent = real ? `${fmtBytes(usage)} used of about ${fmtBytes(quota)} this site may use.` : `${fmtBytes(usage)} used.`;
}
