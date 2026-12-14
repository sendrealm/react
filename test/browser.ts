import { vi } from 'vitest';
const publicKey =
  'BEl6D8NwCLoQ1Jz3wJJOvVDMsORxmrIDkJSIRfEVpZWKSwxY0fo3f1T22aYQZc0sUQfzYJoGypL2au6kAv5w7iE';

function jsonResponse(data: unknown) {
  return Promise.resolve(
    new Response(JSON.stringify({ data }), {
      status: 200,
      headers: {
        'content-type': 'application/json'
      }
    })
  );
}

function serviceWorkerResponse(
  source = "const SENDREALM_WORKER_VERSION = '0.2.0';"
) {
  return Promise.resolve(
    new Response(source, {
      status: 200,
      headers: {
        'content-type': 'application/javascript'
      }
    })
  );
}

function createSubscription(
  endpoint = 'https://push.example.test/sub-1',
  applicationServerKey: BufferSource | null = null
) {
  return {
    endpoint,
    options: {
      userVisibleOnly: true,
      applicationServerKey
    },
    toJSON: () => ({
      endpoint,
      expirationTime: null,
      keys: {
        p256dh: 'p256dh-key',
        auth: 'auth-secret'
      }
    }),
    unsubscribe: vi.fn(async () => true)
  } as unknown as PushSubscription;
}

function toAbsoluteUrl(path: string) {
  return new URL(path, window.location.href).href;
}

interface WorkerRegistration {
  scope: string;
  active: { postMessage: ReturnType<typeof vi.fn>; scriptURL: string };
  waiting: null;
  installing: null;
  update: () => Promise<WorkerRegistration>;
  unregister: () => Promise<boolean>;
  pushManager: {
    getSubscription: () => Promise<PushSubscription | null>;
    subscribe: () => Promise<PushSubscription>;
  };
}

function installServiceWorkerMock(
  subscription: PushSubscription | null = null,
  scriptURL = '/sendrealm-service-worker.js'
): WorkerRegistration {
  const postMessage = vi.fn();
  const registration: WorkerRegistration = {
    scope: toAbsoluteUrl('/'),
    active: {
      postMessage,
      scriptURL: toAbsoluteUrl(scriptURL)
    },
    waiting: null,
    installing: null,
    update: vi.fn(async () => registration),
    unregister: vi.fn(async () => true),
    pushManager: {
      getSubscription: vi.fn(async () => subscription),
      subscribe: vi.fn(async () => createSubscription())
    }
  };

  Object.defineProperty(navigator, 'serviceWorker', {
    value: {
      getRegistration: vi.fn(async () => registration),
      register: vi.fn(
        async (nextScriptURL: string, options?: RegistrationOptions) => {
          registration.active.scriptURL = toAbsoluteUrl(nextScriptURL);
          registration.scope = toAbsoluteUrl(options?.scope || '/');
          return registration;
        }
      ),
      getRegistrations: vi.fn(async () => [registration]),
      addEventListener: vi.fn(),
      ready: Promise.resolve(registration)
    },
    configurable: true
  });

  return registration;
}

export function resetBrowser() {
  localStorage.clear();
  vi.clearAllMocks();
  (Notification as any).permission = 'default';
  installServiceWorkerMock();
  vi.mocked(fetch).mockImplementation((_url, init) => {
    if (String(_url).endsWith('/sendrealm-service-worker.js')) {
      return serviceWorkerResponse();
    }

    const body = JSON.parse(String(init?.body || '{}'));

    if (String(_url).endsWith('/v1/init')) {
      return jsonResponse({
        app_id: body.app_id,
        device_id: body.device_id,
        platform: 'web',
        initialized_at: new Date().toISOString(),
        web_push: {
          public_key: publicKey,
          service_worker_path: '/sendrealm-service-worker.js',
          service_worker_scope: '/'
        }
      });
    }

    return jsonResponse({
      ok: true
    });
  });
}
export {
  installServiceWorkerMock,
  createSubscription,
  publicKey,
  jsonResponse,
  serviceWorkerResponse,
  toAbsoluteUrl
};
