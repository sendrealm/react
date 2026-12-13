import { createHash, webcrypto } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SendrealmWebClient } from '../src';

const options = { appId: 'app_123', registerForDataOnlyPush: true };
const frame = {
  sendrealm_v1: {
    metadata: { notification_id: 'msg_123', data_only: true },
    data: { café: '☕', counts: [1, 2], nested: { test: true } }
  }
};
const bytes = line => new TextEncoder().encode(line);
const streams = [];
const requests = path => vi.mocked(fetch).mock.calls
  .filter(([url]) => String(url).endsWith(path))
  .map(([, init]) => JSON.parse(init.body));

function streamResponse(init) {
  const body = new ReadableStream({
    start(controller) {
      controller.enqueue(bytes('{"ready":true}\n'));
      streams.push({ ...init, controller });
    }
  });
  return new Response(body, { headers: { 'content-type': 'application/x-ndjson' } });
}

describe('data-only push', () => {
  let client;
  let ask;
  let registration;
  beforeEach(() => {
    client = new SendrealmWebClient();
    streams.length = 0;
    localStorage.clear();
    vi.clearAllMocks();
    vi.stubGlobal('crypto', webcrypto);
    Notification.permission = 'default';
    ask = vi.spyOn(Notification, 'requestPermission');
    registration = {
      scope: new URL('/', window.location.href).href,
      active: { postMessage: vi.fn() },
      pushManager: {
        getSubscription: vi.fn(async () => null),
        subscribe: vi.fn(async () => ({
          endpoint: 'https://push.example.test/sub',
          toJSON: () => ({ keys: { p256dh: 'key', auth: 'auth' } })
        }))
      }
    };
    Object.defineProperty(navigator, 'serviceWorker', {
      configurable: true,
      value: {
        register: vi.fn(async () => registration),
        getRegistration: vi.fn(async () => registration),
        addEventListener: vi.fn()
      }
    });
    vi.mocked(fetch).mockImplementation(async (url, init) => {
      if (url.endsWith('/v1/web/data-stream')) return streamResponse(init);
      if (url.endsWith('/sendrealm-service-worker.js')) {
        return new Response("const SENDREALM_WORKER_VERSION = '0.2.0';");
      }
      return Response.json({
        data: {
          web_push: {
            public_key: 'BEl6D8NwCLoQ1Jz3wJJOvVDMsORxmrIDkJSIRfEVpZWKSwxY0fo3f1T22aYQZc0sUQfzYJoGypL2au6kAv5w7iE'
          }
        }
      });
    });
  });

  afterEach(() => {
    window.dispatchEvent(new StorageEvent('storage', { key: null }));
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it('uses a scoped browser secret only for the stream and leaves Web Push untouched', async () => {
    localStorage.setItem('sendrealm:web:device:app_123', 'ordinary');
    const result = await client.init({ ...options, autoRequestPermission: true });
    expect(ask).not.toHaveBeenCalled();
    expect(registration.pushManager.getSubscription).not.toHaveBeenCalled();
    expect(navigator.serviceWorker.register).not.toHaveBeenCalled();
    expect(fetch).toHaveBeenCalledTimes(2);
    const secret = new Headers(streams[0].headers).get('authorization').slice(7);
    expect(secret).toMatch(/^[0-9a-f]{64}$/);
    const deviceId = 'webdata_' + createHash('sha256').update(secret).digest('hex');
    expect(result).toMatchObject({ deviceId, subscribed: true, token: null, permissionGranted: false });
    expect(localStorage.getItem('sendrealm:web:device:app_123')).toBe('ordinary');
    expect(requests('/v1/init')[0]).not.toHaveProperty('subscribed');
    expect(requests('/v1/web/data-stream')).toEqual([
      { device_id: deviceId, app_id: options.appId, environment: 'production' }
    ]);
    expect(JSON.stringify(await client.getDiagnostics())).not.toContain(secret);
    expect(JSON.stringify(client)).not.toContain(secret);
    expect(JSON.stringify(requests('/v1/init'))).not.toContain(secret);
    expect((await new SendrealmWebClient().init({ ...options, deviceId })).deviceId).toBe(deviceId);
    for (const scope of [
      { appId: 'other' },
      { baseUrl: 'https://sdk.example.test' },
      { environment: 'development' }
    ]) {
      expect((await new SendrealmWebClient().init({ ...options, ...scope })).deviceId).not.toBe(deviceId);
    }
  });

  it('rejects arbitrary IDs and insecure endpoints before making requests', async () => {
    await expect(client.init({ ...options, deviceId: 'other' })).rejects.toThrow('deviceId');
    await expect(client.init({ ...options, baseUrl: 'http://example.test' })).rejects.toThrow('HTTPS');
    expect(fetch).not.toHaveBeenCalled();
  });

  it('emits only valid silent events and delivery receipts without browser notification support', async () => {
    vi.stubGlobal('Notification', undefined);
    delete navigator.serviceWorker;
    const silent = vi.fn();
    const foreground = vi.fn();
    const click = vi.fn();
    const listener = client.addSilentNotificationListener(silent);
    client.addForegroundNotificationListener(foreground);
    client.addNotificationClickListener(click);
    await client.init(options);
    expect(requests('/v1/init')[0].permission_status).toBe('unknown');
    const { controller } = streams[0];
    controller.enqueue(bytes('\ninvalid\n{}\n{"sendrealm_v1":{"data":{"x":1}}}\n'));
    const encoded = bytes(JSON.stringify(frame) + '\n');
    const split = encoded.indexOf(0xc3) + 1;
    controller.enqueue(encoded.slice(0, split));
    controller.enqueue(encoded.slice(split));
    await vi.waitFor(() => expect(silent).toHaveBeenCalledTimes(1));
    expect(silent).toHaveBeenCalledWith(expect.objectContaining({
      notificationId: 'msg_123', dataOnly: true, payload: frame.sendrealm_v1
    }));
    expect(requests('/v1/track')).toEqual([
      expect.objectContaining({ notification_id: 'msg_123', event_type: 'delivery', permission_status: 'unknown' })
    ]);
    expect(foreground).not.toHaveBeenCalled();
    expect(click).not.toHaveBeenCalled();
    expect((await client.getDiagnostics()).lastNotificationPayload).toBeNull();
    listener.remove();
    controller.enqueue(bytes(JSON.stringify(frame) + '\n'));
    await vi.waitFor(() => expect(requests('/v1/track')).toHaveLength(2));
    expect(silent).toHaveBeenCalledTimes(1);
  });

  it('reconnects for identity changes and drops frames queued before logout', async () => {
    const silent = vi.fn();
    client.addSilentNotificationListener(silent);
    await client.init({ ...options, externalUserId: 'first' });
    await client.login('second', 'second@example.test');
    expect(streams[0].signal.aborted).toBe(true);
    expect(requests('/v1/web/data-stream')[1]).toMatchObject({
      user_external_id: 'second', user_email: 'second@example.test'
    });
    streams[1].controller.enqueue(bytes(JSON.stringify(frame) + '\n'));
    await client.logout();
    expect(streams[1].signal.aborted).toBe(true);
    expect(requests('/v1/web/data-stream')[2]).not.toHaveProperty('user_external_id');
    expect(requests('/v1/web/data-stream')[2]).not.toHaveProperty('user_email');
    expect(silent).not.toHaveBeenCalled();
    expect(requests('/v1/register')).toHaveLength(0);
  });

  it('remembers opt-out across reload and resumes only after prompt-free opt-in', async () => {
    await client.init(options);
    await client.optOut();
    expect(streams[0].signal.aborted).toBe(true);
    expect(requests('/v1/subscription')[0].subscribed).toBe(false);
    const next = new SendrealmWebClient();
    expect((await next.init(options)).subscribed).toBe(false);
    await next.login('user');
    window.dispatchEvent(new Event('pageshow'));
    expect(streams).toHaveLength(1);
    expect(await next.optIn()).toBe(true);
    expect(streams).toHaveLength(2);
    expect(ask).not.toHaveBeenCalled();
    expect(navigator.serviceWorker.register).not.toHaveBeenCalled();
  });

  it('stops on an opt-out from another tab', async () => {
    await client.init(options);
    const key = Object.keys(localStorage).find(k => k.startsWith('sendrealm:web:data:'));
    window.dispatchEvent(new StorageEvent('storage', { key: key + ':opt-out', newValue: '1' }));
    expect(streams[0].signal.aborted).toBe(true);
    expect(await client.isSubscribed()).toBe(false);
    window.dispatchEvent(new Event('pageshow'));
    expect(streams).toHaveLength(1);
  });

  it('backs off on disconnect and cancels retries when the page closes', async () => {
    vi.useFakeTimers();
    await client.init(options);
    streams[0].controller.close();
    await vi.advanceTimersByTimeAsync(999);
    expect(streams).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(streams).toHaveLength(2);
    window.dispatchEvent(new Event('pagehide'));
    expect(streams[1].signal.aborted).toBe(true);
    await vi.advanceTimersByTimeAsync(90_000);
    expect(streams).toHaveLength(2);
    window.dispatchEvent(new Event('pageshow'));
    expect(streams).toHaveLength(3);
    streams[2].controller.close();
    await vi.advanceTimersByTimeAsync(0);
    await client.optOut();
    await vi.advanceTimersByTimeAsync(90_000);
    expect(streams).toHaveLength(3);
  });

  it('allows a later explicit Web Push permission request', async () => {
    await client.init(options);
    expect(await client.requestPermission()).toBe(true);
    expect(ask).toHaveBeenCalledOnce();
    expect(registration.pushManager.subscribe).toHaveBeenCalledOnce();
    expect(requests('/v1/register')[0]).toMatchObject({
      device_id: await client.getDeviceId(), subscribed: true,
      web_push_subscription: { endpoint: 'https://push.example.test/sub' }
    });
    expect(streams[0].signal.aborted).toBe(false);
  });

  it('ignores heartbeats and reconnects when heartbeats stop', async () => {
    vi.useFakeTimers();
    await client.init(options);
    await vi.advanceTimersByTimeAsync(60_000);
    streams[0].controller.enqueue(bytes('\n'));
    await vi.advanceTimersByTimeAsync(60_000);
    expect(streams[0].signal.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(6_000);
    expect(streams[0].signal.aborted).toBe(true);
    expect(streams).toHaveLength(2);
    expect(requests('/v1/track')).toEqual([]);
  });

  it('stops retries on authentication failures and keeps the server response out of diagnostics', async () => {
    vi.useFakeTimers();
    vi.mocked(fetch)
      .mockResolvedValueOnce(Response.json({ data: {} }))
      .mockResolvedValueOnce(new Response('secret from server', { status: 401 }));
    await expect(client.init(options)).rejects.toThrow('connection was refused');
    await vi.advanceTimersByTimeAsync(90_000);
    expect(requests('/v1/web/data-stream')).toHaveLength(1);
    expect(JSON.stringify(await client.getSupportDiagnostics())).not.toContain('secret from server');
  });

  it('honors the stream capacity retry delay', async () => {
    vi.useFakeTimers();
    vi.mocked(fetch)
      .mockResolvedValueOnce(Response.json({ data: {} }))
      .mockResolvedValueOnce(new Response(null, { status: 503, headers: { 'retry-after': '30' } }));
    expect((await client.init(options)).subscribed).toBe(false);
    await vi.advanceTimersByTimeAsync(29_999);
    expect(streams).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(1);
    expect(await client.isSubscribed()).toBe(true);
    expect(streams).toHaveLength(1);
  });

  it('keeps opt-out local when synchronization fails', async () => {
    await client.init(options);
    vi.mocked(fetch).mockRejectedValueOnce(new Error('offline'));
    await expect(client.optOut()).rejects.toThrow('offline');
    expect(await client.isSubscribed()).toBe(false);
    expect(streams[0].signal.aborted).toBe(true);
    expect((await new SendrealmWebClient().init(options)).subscribed).toBe(false);
    expect(streams).toHaveLength(1);
  });
});
