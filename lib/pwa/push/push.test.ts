import { describe, expect, it } from 'vitest';

import { PUSH_APP_ID, PUSH_APP_NAME, deviceName, keyBytes, pusherRequest, pusherSettings } from './push';

describe('pusherRequest', () => {
  it('is in the shape Sygnal WebPush expects', () => {
    const request = pusherRequest(
      { endpoint: 'https://fcm.googleapis.com/fcm/send/abc', keys: { p256dh: 'P256', auth: 'AUTH' } },
      'Chrome on Android',
    );
    expect(request).toEqual({
      app_id: PUSH_APP_ID,
      app_display_name: PUSH_APP_NAME,
      device_display_name: 'Chrome on Android',
      pushkey: 'P256',
      kind: 'http',
      lang: 'en',
      append: false,
      data: {
        url: 'https://sygnal.ixo.world/_matrix/push/v1/notify',
        events_only: true,
        endpoint: 'https://fcm.googleapis.com/fcm/send/abc',
        auth: 'AUTH',
      },
    });
  });

  it('is the saved settings plus the subscription, which is what the worker rebuilds', () => {
    const settings = pusherSettings('Chrome on Android');
    expect(settings).not.toHaveProperty('pushkey');
    expect(settings.data).toEqual({ url: 'https://sygnal.ixo.world/_matrix/push/v1/notify', events_only: true });
    const request = pusherRequest({ endpoint: 'https://e', keys: { p256dh: 'P', auth: 'A' } }, 'Chrome on Android');
    expect(request).toEqual({
      ...settings,
      pushkey: 'P',
      data: { ...settings.data, endpoint: 'https://e', auth: 'A' },
    });
  });

  it('uses the app id Sygnal will be configured with', () => {
    expect(PUSH_APP_ID).toBe('earth.ixo.jambo.web');
  });
});

describe('deviceName', () => {
  it('names common phones', () => {
    expect(
      deviceName('Mozilla/5.0 (Linux; Android 13; SM-A135F) AppleWebKit/537.36 Chrome/120.0 Mobile Safari/537.36'),
    ).toBe('Chrome on Android');
    expect(
      deviceName(
        'Mozilla/5.0 (iPhone; CPU iPhone OS 17_2 like Mac OS X) AppleWebKit/605.1.15 Version/17.2 Mobile/15E148 Safari/604.1',
      ),
    ).toBe('Safari on iPhone');
    expect(
      deviceName(
        'Mozilla/5.0 (Linux; Android 12) AppleWebKit/537.36 SamsungBrowser/23.0 Chrome/115.0 Mobile Safari/537.36',
      ),
    ).toBe('Samsung Internet on Android');
  });
});

describe('keyBytes', () => {
  it('decodes a base64url VAPID key', () => {
    expect(Array.from(keyBytes('AQID_w'))).toEqual([1, 2, 3, 255]);
  });
});
