/**
 * Is this page inside another app's built-in browser (Facebook, Facebook Lite,
 * Instagram, or any Android WebView)?
 *
 * Those browsers can answer `window.open` with a window that never appears, so
 * a new tab can't be relied on there: not even to find out that it failed.
 */
const IN_APP_BROWSER = /\bFBA[NV]\/|\bFB_IAB\/|\bFBLite\b|\bInstagram\b|;\s?wv\)/i;

export function isInAppBrowser(userAgent = typeof navigator === 'undefined' ? '' : navigator.userAgent): boolean {
  return IN_APP_BROWSER.test(userAgent);
}
