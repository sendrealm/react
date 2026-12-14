import React from 'react';
import { act, render, waitFor } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import {
  SendrealmProvider,
  SendrealmWebClient,
  useSendrealm,
  useSendrealmPermission,
  useSendrealmSubscription
} from '../src';
import type {
  SendrealmInitializeOptions,
  SendrealmInitializeResult
} from '../src';

const options = { appId: 'app' };
const result = {
  deviceId: 'phone',
  token: null,
  subscribed: false,
  environment: 'production',
  permissionGranted: false
};
function fixture() {
  const client = new SendrealmWebClient();
  const initialize = vi.spyOn(client, 'initialize').mockResolvedValue(result);
  const state = {
    initialized: true,
    deviceId: 'phone',
    registered: false,
    permissionGranted: false,
    registrationToken: null,
    subscribed: false,
    tokenStatus: 'missing',
    platform: 'web',
    externalUserId: null,
    userEmail: null,
    environment: 'production',
    sdkVersion: 'test'
  } as const;
  const getState = vi.spyOn(client, 'getState').mockResolvedValue(state);
  const getPermission = vi
    .spyOn(client, 'getPermissionStatus')
    .mockResolvedValue('denied');
  const permission = vi
    .spyOn(client, 'addPermissionObserver')
    .mockImplementation(() => ({ remove: vi.fn() }));
  const subscription = vi
    .spyOn(client, 'addSubscriptionObserver')
    .mockImplementation(() => ({ remove: vi.fn() }));
  return {
    client,
    initialize,
    state,
    getState,
    getPermission,
    permission,
    subscription
  };
}
function mount(f = fixture()) {
  const onError = vi.fn();
  let context!: ReturnType<typeof useSendrealm>;
  let permission!: ReturnType<typeof useSendrealmPermission>;
  let subscription!: ReturnType<typeof useSendrealmSubscription>;
  function Probe() {
    context = useSendrealm();
    permission = useSendrealmPermission();
    subscription = useSendrealmSubscription();
    return null;
  }
  const tree = (
    client: SendrealmWebClient,
    opts: SendrealmInitializeOptions
  ) => (
    <SendrealmProvider client={client} options={opts} onError={onError}>
      <Probe />
    </SendrealmProvider>
  );
  const view = render(tree(f.client, options));
  return {
    f,
    onError,
    unmount: view.unmount,
    read: () => ({ context, permission, subscription }),
    ready: () => waitFor(() => expect(context.initializing).toBe(false)),
    update: (opts = options as SendrealmInitializeOptions, client = f.client) =>
      view.rerender(tree(client, opts))
  };
}
it('provides the supplied client and its post-initialization snapshot', async () => {
  const p = mount();
  await p.ready();
  expect(p.read().context.client).toBe(p.f.client);
  expect(p.read().context.state.deviceId).toBe('phone');
});
it('shows pending state without reading a premature snapshot', () => {
  const f = fixture();
  f.initialize.mockReturnValue(new Promise(() => {}));
  const p = mount(f);
  expect(p.read().context.initializing).toBe(true);
  expect(f.getState).not.toHaveBeenCalled();
});
it('reports initialization failure to both provider and consumer', async () => {
  const f = fixture(),
    failure = new Error('setup');
  f.initialize.mockRejectedValue(failure);
  const p = mount(f);
  await p.ready();
  expect(p.onError).toHaveBeenCalledWith(failure);
  expect(p.read().context.error).toBe(failure);
  expect(f.getState).not.toHaveBeenCalled();
});
it('changing options resets stale errors after recovery', async () => {
  const f = fixture();
  f.initialize.mockRejectedValueOnce(new Error('offline'));
  const p = mount(f);
  await p.ready();
  p.update({ appId: 'replacement' });
  await p.ready();
  expect(p.read().context.error).toBeNull();
  expect(p.read().context.state.initialized).toBe(true);
});
it('equal options do not trigger extra registrations', async () => {
  const p = mount();
  await p.ready();
  p.update({ ...options });
  expect(p.f.initialize).toHaveBeenCalledOnce();
});
it.each([
  ['baseUrl', 'https://other.test'],
  ['environment', 'development'],
  ['serviceWorkerPath', '/new.js'],
  ['serviceWorkerScope', '/push/']
])('reconfigures for a change in %s', async (key, value) => {
  const p = mount();
  await p.ready();
  const next = { ...options, [key]: value };
  p.update(next);
  await p.ready();
  expect(p.f.initialize).toHaveBeenCalledTimes(2);
  expect(p.f.initialize).toHaveBeenLastCalledWith(next);
});
it('switching clients removes old subscriptions before applying the new snapshot', async () => {
  const p = mount();
  await p.ready();
  const next = fixture();
  next.getState.mockResolvedValue({ ...next.state, deviceId: 'other' });
  p.update(options, next.client);
  await p.ready();
  expect(p.f.subscription.mock.results[0].value.remove).toHaveBeenCalledOnce();
  expect(p.read().context.state.deviceId).toBe('other');
});
it('ignores late completion of a detached client', async () => {
  const old = fixture();
  let resolve!: (value: SendrealmInitializeResult) => void;
  old.initialize.mockReturnValue(
    new Promise((r) => {
      resolve = r;
    })
  );
  const p = mount(old);
  p.update(options, fixture().client);
  await p.ready();
  await act(async () => resolve(result));
  expect(old.getState).not.toHaveBeenCalled();
});
it('an unmounted provider suppresses late failures', async () => {
  const f = fixture();
  let reject!: (err: Error) => void;
  f.initialize.mockReturnValue(
    new Promise((_, r) => {
      reject = r;
    })
  );
  const p = mount(f);
  p.unmount();
  await act(async () => reject(new Error('stale')));
  expect(p.onError).not.toHaveBeenCalled();
});
it('unmount removes both permission listeners and the subscription observer', async () => {
  const p = mount();
  await p.ready();
  p.unmount();
  expect(p.f.permission).toHaveBeenCalledTimes(2);
  for (const item of [
    ...p.f.permission.mock.results,
    ...p.f.subscription.mock.results
  ])
    expect(item.value.remove).toHaveBeenCalledOnce();
});
it('permission status distinguishes denied from an unresolved request', async () => {
  const p = mount();
  await p.ready();
  expect(p.read().permission).toMatchObject({
    permissionStatus: 'denied',
    permissionGranted: false
  });
});
it('permission observers refresh both granted and status fields', async () => {
  const p = mount();
  await p.ready();
  p.f.getState.mockResolvedValue({ ...p.f.state, permissionGranted: true });
  p.f.getPermission.mockResolvedValue('authorized');
  await act(async () => {
    for (const [notify] of p.f.permission.mock.calls)
      await notify({ granted: true, status: 'authorized' });
  });
  expect(p.read().permission).toMatchObject({
    permissionGranted: true,
    permissionStatus: 'authorized'
  });
});
it('permission requests return the selected client decision', async () => {
  const p = mount();
  await p.ready();
  const request = vi
    .spyOn(p.f.client, 'requestPermission')
    .mockResolvedValue(false);
  expect(await p.read().permission.requestPermission()).toBe(false);
  expect(request).toHaveBeenCalledOnce();
});
it('the subscription hook publishes the token reported by the client', async () => {
  const p = mount();
  await p.ready();
  p.f.getState.mockResolvedValue({
    ...p.f.state,
    subscribed: true,
    registrationToken: 'new'
  });
  await act(async () => {
    await p.f.subscription.mock.calls[0][0]({ subscribed: true, token: 'new' });
  });
  expect(p.read().subscription).toMatchObject({
    subscribed: true,
    token: 'new'
  });
});
it('subscription actions propagate opt-in failures and opt-out results', async () => {
  const p = mount();
  await p.ready();
  vi.spyOn(p.f.client, 'optIn').mockRejectedValue(new Error('denied'));
  vi.spyOn(p.f.client, 'optOut').mockResolvedValue(true);
  await expect(p.read().subscription.optIn()).rejects.toThrow('denied');
  expect(await p.read().subscription.optOut()).toBe(true);
});
it('refresh forwards the force flag and returns the replacement token', async () => {
  const p = mount();
  await p.ready();
  const refresh = vi
    .spyOn(p.f.client, 'refreshRegistrationToken')
    .mockResolvedValue('rotated');
  expect(await p.read().subscription.refreshRegistrationToken(true)).toBe(
    'rotated'
  );
  expect(refresh).toHaveBeenCalledWith(true);
});
