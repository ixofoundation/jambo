import { describe, expect, it } from 'vitest';

import { isInAppBrowser } from './inAppBrowser';

const ANDROID = 'Mozilla/5.0 (Linux; Android 11; SM-A125F';
const CHROME = 'AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Mobile Safari/537.36';
const IPHONE = 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko)';

describe('isInAppBrowser', () => {
  it.each([
    ['Facebook Lite', `${ANDROID}) ${CHROME} [FBAN/EMA;FBLC/en_US;FBAV/430.0.0.10.119;]`],
    ['Facebook on Android', `${ANDROID}; wv) ${CHROME} [FB_IAB/FB4A;FBAV/490.0.0.50.80;]`],
    ['Facebook on iOS', `${IPHONE} Mobile/15E148 [FBAN/FBIOS;FBAV/490.0.0.40.109]`],
    ['Instagram', `${IPHONE} Mobile/15E148 Instagram 350.0.0.20.94`],
    ['another Android WebView', `${ANDROID}; wv) ${CHROME}`],
  ])('is true in %s', (_name, userAgent) => {
    expect(isInAppBrowser(userAgent)).toBe(true);
  });

  it.each([
    ['Chrome on Android', `${ANDROID}) ${CHROME}`],
    ['Samsung Internet', `${ANDROID}) AppleWebKit/537.36 SamsungBrowser/26.0 Chrome/122.0.0.0 Mobile Safari/537.36`],
    ['Safari on iOS', `${IPHONE} Version/17.5 Mobile/15E148 Safari/604.1`],
    [
      'Chrome on Windows',
      'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/130.0.0.0 Safari/537.36',
    ],
    ['no user agent', ''],
  ])('is false in %s', (_name, userAgent) => {
    expect(isInAppBrowser(userAgent)).toBe(false);
  });
});
