import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { SendrealmWebClient } from '../src';
import {
  resetBrowser,
  installServiceWorkerMock,
  createSubscription,
  jsonResponse,
  publicKey
} from './browser';
const options = { appId: 'store', deviceId: 'device' };
let client: SendrealmWebClient;
beforeEach(() => {
  resetBrowser();
  client = new SendrealmWebClient();
});
afterEach(() => vi.restoreAllMocks());
function requestBodies(path: string) {
  return vi
    .mocked(fetch)
    .mock.calls.filter(([url]) => String(url).endsWith('/v1/' + path))
    .map(([, init]) => JSON.parse(String(init?.body)));
}
async function listen() {
  await client.init(options);
  const entry = vi
    .mocked(navigator.serviceWorker.addEventListener)
    .mock.calls.find(([name]) => name === 'message')!;
  return (data: unknown) =>
    (entry[1] as EventListener)(new MessageEvent('message', { data }));
}
const payload = {
  metadata: {
    notification_id: 'n',
    web_launch_url: '/web',
    launch_url: '/generic'
  },
  actions: [{ id: 'view', title: 'View' }]
};
const clicked = {
  type: 'SENDREALM_NOTIFICATION_CLICKED',
  payload: { sendrealm_v1: payload }
};
const received = {
  type: 'SENDREALM_PUSH_RECEIVED',
  notificationId: '42',
  payload,
  isForeground: true
};
const storageKey = 'sendrealm:web:last-open';
it('does not touch the network for a whitespace app ID', async () => {
  await expect(client.init({ appId: '  ' })).rejects.toThrow(/appId/);
  expect(fetch).not.toHaveBeenCalled();
});
it('uses the explicit device ID again on next initialization for the same app', async () => {
  await client.init(options);
  expect(
    (await new SendrealmWebClient().init({ appId: 'store' })).deviceId
  ).toBe('device');
});
it('different apps do not share the stored device ID', async () => {
  await client.init(options);
  expect(
    (await new SendrealmWebClient().init({ appId: 'other' })).deviceId
  ).not.toBe('device');
});
it('returns detached snapshots of registration state', async () => {
  await client.init(options);
  const state = await client.getState();
  state.deviceId = 'other';
  expect(await client.getDeviceId()).toBe('device');
});
it('sends typed tag values and device scope together', async () => {
  await client.init(options);
  await client.addTags({ tier: 'pro', age: 0, paused: false });
  expect(requestBodies('tags')).toEqual([
    {
      tags: { tier: 'pro', age: 0, paused: false },
      app_id: 'store',
      device_id: 'device',
      platform: 'web'
    }
  ]);
});
it('removes only the named tag by sending an explicit null', async () => {
  await client.init(options);
  await client.removeTag('region');
  expect(requestBodies('tags')[0].tags).toEqual({ region: null });
});
it('promotes string notification ids and preserves nested event properties', async () => {
  await client.init({ ...options, environment: 'development' });
  const properties = { notification_id: 'n', order: { items: [2, 'a'] } };
  await client.trackEvent('order.created', properties);
  expect(requestBodies('track').slice(-1)[0]).toMatchObject({
    environment: 'development',
    notification_id: 'n',
    properties,
    event_type: 'order.created'
  });
});
it('non-string notification ids stay in properties only', async () => {
  await client.init(options);
  await client.trackEvent('numeric', { notification_id: 2 });
  expect(requestBodies('track').slice(-1)[0]).not.toHaveProperty('notification_id');
});
it('denied permission reports the transition without subscribing', async () => {
  const registration = installServiceWorkerMock();
  await client.init(options);
  vi.spyOn(Notification, 'requestPermission').mockImplementation(async () => {
    (Notification as any).permission = 'denied';
    return 'denied';
  });
  expect(await client.optIn()).toBe(false);
  expect(registration.pushManager.subscribe).not.toHaveBeenCalled();
  expect(requestBodies('track').slice(-1)[0]).toMatchObject({
    event_type: 'permission_denied',
    properties: {
      previous_status: 'not_determined',
      permission_status: 'denied'
    }
  });
});
it('dismissal emits the unresolved permission without recording a denial', async () => {
  await client.init(options);
  const observer = vi.fn();
  client.addPermissionObserver(observer);
  vi.spyOn(Notification, 'requestPermission').mockResolvedValue('default');
  expect(await client.requestPermission()).toBe(false);
  expect(observer).toHaveBeenCalledWith({
    granted: false,
    status: 'not_determined'
  });
  expect(requestBodies('track')).toEqual([]);
});
it('permission observer removal is idempotent and independent', async () => {
  await client.init(options);
  const old = vi.fn(),
    current = vi.fn();
  const sub = client.addPermissionObserver(old);
  client.addPermissionObserver(current);
  sub.remove();
  sub.remove();
  vi.spyOn(Notification, 'requestPermission').mockResolvedValue('default');
  await client.requestPermission();
  expect(old).not.toHaveBeenCalled();
  expect(current).toHaveBeenCalledOnce();
});
it('an existing grant skips automatic prompting', async () => {
  (Notification as any).permission = 'granted';
  const prompt = vi.spyOn(Notification, 'requestPermission');
  await client.init({ ...options, autoRequestPermission: true });
  expect(prompt).not.toHaveBeenCalled();
  expect(await client.hasNotificationPermission()).toBe(true);
});
it('forced refresh unsubscribes the stale token before registering its replacement', async () => {
  const old = createSubscription('https://old.test');
  const registration = installServiceWorkerMock(old);
  await client.init(options);
  vi.mocked(registration.pushManager.getSubscription)
    .mockResolvedValueOnce(old)
    .mockResolvedValue(null);
  const endpoint = await client.refreshRegistrationToken(true);
  expect(old.unsubscribe).toHaveBeenCalledOnce();
  expect(endpoint).toBe('https://push.example.test/sub-1');
  expect((await client.getState()).registrationToken).toBe(endpoint);
});
it('a failed refresh records its cause for diagnostics', async () => {
  await client.init(options);
  const registration = installServiceWorkerMock();
  vi.mocked(registration.pushManager.subscribe).mockRejectedValue(new Error('blocked'));
  await expect(client.refreshRegistrationToken()).rejects.toThrow('blocked');
  expect((await client.getDiagnostics()).lastSdkError).toMatchObject({
    code: 'RefreshRegistrationFailed',
    message: 'blocked'
  });
});
it('opt out without a subscription leaves observers quiet', async () => {
  await client.init(options);
  const observer = vi.fn();
  client.addSubscriptionObserver(observer);
  await client.optOut();
  expect(observer).not.toHaveBeenCalled();
  expect(await client.getState()).toMatchObject({
    registered: false,
    tokenStatus: 'unsubscribed',
    registrationToken: null
  });
});
it('foreground listeners receive a serializable preview', async () => {
  const send = await listen(),
    fn = vi.fn();
  client.addForegroundNotificationListener(fn);
  send(received);
  expect(fn).toHaveBeenCalledWith({
    notificationId: '42',
    payload,
    rawPayload: JSON.stringify(payload),
    launchUrl: null,
    isForeground: true,
    preventedDefault: false
  });
});
it('background arrivals update diagnostics without a foreground callback', async () => {
  const send = await listen(),
    fn = vi.fn();
  client.addForegroundNotificationListener(fn);
  send({ ...received, isForeground: false });
  expect(fn).not.toHaveBeenCalled();
  expect((await client.getDiagnostics()).lastNotificationPayload).toEqual(
    payload
  );
});
it('silent notifications stay separate from visible arrivals', async () => {
  const send = await listen(),
    silent = vi.fn(),
    visible = vi.fn();
  client.addSilentNotificationListener(silent);
  client.addForegroundNotificationListener(visible);
  send({ type: 'SENDREALM_SILENT_NOTIFICATION' });
  expect(visible).not.toHaveBeenCalled();
  expect(silent).toHaveBeenCalledWith({
    notificationId: null,
    rawPayload: '{}',
    payload: {},
    isForeground: false
  });
});
it('clicks unwrap the versioned payload and prefer web links', async () => {
  const send = await listen(),
    fn = vi.fn();
  client.addNotificationClickListener(fn);
  send(clicked);
  expect(fn).toHaveBeenCalledWith(
    expect.objectContaining({
      notificationId: 'n',
      launchUrl: '/web',
      payload,
      action: null
    })
  );
});
it('action clicks prefer explicit link and notification overrides', async () => {
  const send = await listen(),
    fn = vi.fn();
  client.addNotificationActionListener(fn);
  send({
    ...clicked,
    actionIdentifier: 'view',
    launchUrl: '/action',
    notificationId: 'x'
  });
  expect(fn).toHaveBeenCalledWith(
    expect.objectContaining({
      notificationId: 'x',
      actionIdentifier: 'view',
      launchUrl: '/action'
    })
  );
  expect((await client.getInitialNotification())?.action).toEqual(
    payload.actions[0]
  );
});
it('a body click does not trigger action listeners', async () => {
  const send = await listen(),
    fn = vi.fn();
  client.addNotificationActionListener(fn);
  send(clicked);
  expect(fn).not.toHaveBeenCalled();
});
it('removed click listeners stay detached on later events', async () => {
  const send = await listen(),
    fn = vi.fn();
  const sub = client.addNotificationClickListener(fn);
  send(clicked);
  sub.remove();
  send(clicked);
  expect(fn).toHaveBeenCalledOnce();
});
it('unrelated worker traffic leaves notification diagnostics empty', async () => {
  const send = await listen();
  send(null);
  send('unknown');
  send({ type: 'OTHER', payload });
  expect(await client.getDiagnostics()).toMatchObject({
    lastOpenPayload: null,
    lastNotificationPayload: null
  });
});
it('a browser subscription change refreshes without forcing removal', async () => {
  const send = await listen();
  const refresh = vi
    .spyOn(client, 'refreshRegistrationToken')
    .mockResolvedValue('token');
  send({ type: 'SENDREALM_PUSH_SUBSCRIPTION_CHANGED' });
  expect(refresh).toHaveBeenCalledWith(false);
});
it('a rejected background renewal is observable in diagnostics', async () => {
  const send = await listen();
  vi.spyOn(client, 'refreshRegistrationToken').mockRejectedValue(
    new Error('expired')
  );
  send({ type: 'SENDREALM_PUSH_SUBSCRIPTION_CHANGED' });
  await vi.waitFor(async () =>
    expect((await client.getDiagnostics()).lastSdkError?.code).toBe(
      'PushSubscriptionChangedRefreshFailed'
    )
  );
});
it('persisted click data is consumed only once and supports generic launch links', async () => {
  localStorage.setItem(
    storageKey,
    JSON.stringify({ payload: { metadata: { launch_url: '/fallback' } } })
  );
  expect((await client.getInitialNotification())?.launchUrl).toBe('/fallback');
  expect(await client.getInitialNotification()).toBeNull();
});
it('malformed persisted clicks are cleared even when parsing fails', async () => {
  localStorage.setItem(storageKey, '{');
  expect(await client.getInitialNotification()).toBeNull();
  expect(localStorage.getItem(storageKey)).toBeNull();
});
it('support reports omit payloads unless explicitly included, without losing the originals', async () => {
  const send = await listen();
  send(received);
  send(clicked);
  expect(await client.getSupportDiagnostics()).toMatchObject({
    lastOpenPayload: null,
    lastNotificationPayload: null
  });
  expect(
    await client.getSupportDiagnostics({ includePayloads: true })
  ).toMatchObject({
    lastOpenPayload: clicked,
    lastNotificationPayload: payload
  });
});
it('diagnostics tolerate a browser refusing to enumerate registrations', async () => {
  await client.init(options);
  vi.mocked(navigator.serviceWorker.getRegistrations).mockRejectedValue(
    new Error('denied')
  );
  expect((await client.getDiagnostics()).serviceWorkerRegistrations).toEqual(
    []
  );
});
it('cross-origin worker scripts fail before registration', async () => {
  await expect(
    client.init({
      ...options,
      serviceWorkerPath: 'https://outside.example/sw.js'
    })
  ).rejects.toThrow(/same origin/);
  expect(navigator.serviceWorker.register).not.toHaveBeenCalled();
});
it.each([
  ['html', '<!doctype html><html>fallback</html>', 200],
  ['invalid', 'const unrelated = 1;', 200],
  ['unreachable', 'temporary failure', 503]
] as const)('reports %s worker responses', async (status, source, code) => {
  vi.mocked(fetch)
    .mockResolvedValueOnce(
      await jsonResponse({ web_push: { public_key: publicKey } })
    )
    .mockResolvedValueOnce(new Response(source, { status: code }));
  await expect(client.init(options)).rejects.toThrow();
  expect((await client.getDiagnostics()).serviceWorkerCheck).toMatchObject({
    ok: false,
    status
  });
});
