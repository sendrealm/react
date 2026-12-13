import type { SendrealmNotificationPayload } from './types';

const HANDSHAKE_TIMEOUT_MS = 10_000;
const IDLE_TIMEOUT_MS = 65_000; // The server sends a heartbeat every 20 seconds.
const MAX_LINE_LENGTH = 64 * 1024;
const MAX_RETRY_DELAY_MS = 30_000;

function hex(bytes: Uint8Array) {
  return Array.from(bytes, byte => byte.toString(16).padStart(2, '0')).join('');
}

function isLoopback(url: URL) {
  return url.protocol === 'http:' &&
    ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
}

export async function dataStreamCredentials(
  appId: string, baseUrl: string, environment: string, suppliedId?: string
) {
  if (typeof window === 'undefined' ||
      (!window.isSecureContext && !isLoopback(new URL(window.location.href))) ||
      !window.crypto?.subtle || !window.crypto.getRandomValues) {
    throw new Error('Sendrealm data-only delivery requires a secure browser context with Web Crypto.');
  }

  const url = new URL(baseUrl);
  if ((url.protocol !== 'https:' && !isLoopback(url)) ||
      url.username || url.password || url.search || url.hash) {
    throw new Error('Sendrealm data-only delivery requires an HTTPS or loopback API URL.');
  }

  const key = 'sendrealm:web:data:' + JSON.stringify([appId, url.href, environment]);
  let secret = localStorage.getItem(key);
  if (!secret || !/^[a-f0-9]{64}$/.test(secret)) {
    secret = hex(crypto.getRandomValues(new Uint8Array(32)));
    localStorage.setItem(key, secret);
  }
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(secret));
  const deviceId = 'webdata_' + hex(new Uint8Array(digest));
  if (suppliedId !== undefined && suppliedId !== deviceId) {
    throw new Error('Sendrealm data-only deviceId must match the device ID generated for this browser.');
  }

  return { key, secret, deviceId };
}

type Credentials = Awaited<ReturnType<typeof dataStreamCredentials>>;

async function readLines(
  body: ReadableStream<Uint8Array>,
  signal: AbortSignal,
  onLine: (line: string) => void
) {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  const cancel = () => { void reader.cancel().catch(() => undefined); };
  signal.addEventListener('abort', cancel, { once: true });
  let buffer = '';
  try {
    while (!signal.aborted) {
      const { value, done } = await reader.read();
      if (signal.aborted || done) break;
      buffer += decoder.decode(value, { stream: true });
      let end: number;
      while ((end = buffer.indexOf('\n')) !== -1) {
        if (signal.aborted) return;
        if (end > MAX_LINE_LENGTH) throw new Error('Data stream frame too large.');
        const line = buffer.slice(0, end).trim();
        buffer = buffer.slice(end + 1);
        onLine(line);
      }
      if (buffer.length > MAX_LINE_LENGTH) throw new Error('Data stream frame too large.');
    }
  } finally {
    signal.removeEventListener('abort', cancel);
    if (!signal.aborted) cancel();
  }
}

export class WebDataStream {
  readonly #credentials: Credentials;
  private request?: AbortController;
  private retryTimer?: number;
  private retryDelay = 1000;
  private readonly optOutKey: string;
  private readonly identityKey: string;
  private hidden = false;

  constructor(
    credentials: Credentials,
    private readonly url: string,
    private readonly requestBody: () => Record<string, unknown>,
    private readonly onSubscription: (subscribed: boolean) => void,
    private readonly onMessage: (notificationId: string, payload: SendrealmNotificationPayload) => void
  ) {
    this.#credentials = credentials;
    this.optOutKey = credentials.key + ':opt-out';
    this.identityKey = credentials.key + ':identity';
  }

  async start() {
    if (localStorage.getItem(this.optOutKey)) return;
    window.addEventListener('pagehide', this.pause);
    window.addEventListener('pageshow', this.resume);
    window.addEventListener('online', this.resume);
    window.addEventListener('storage', this.onStorage);
    await this.connect();
  }

  stop() {
    window.removeEventListener('pagehide', this.pause);
    window.removeEventListener('pageshow', this.resume);
    window.removeEventListener('online', this.resume);
    window.removeEventListener('storage', this.onStorage);
    this.disconnect();
  }

  async optIn() {
    localStorage.removeItem(this.optOutKey);
    await this.start();
  }

  optOut() {
    this.stop();
    localStorage.setItem(this.optOutKey, '1');
  }

  async updateIdentity() {
    this.disconnect();
    // Invalidate other tabs without storing the user's identity or email.
    localStorage.setItem(this.identityKey, hex(crypto.getRandomValues(new Uint8Array(16))));
    await this.start();
  }

  private readonly onStorage = (event: StorageEvent) => {
    if (event.key === null || event.key === this.#credentials.key ||
        event.key === this.identityKey || (event.key === this.optOutKey && event.newValue)) {
      this.stop();
      this.onSubscription(false);
    }
  };

  private readonly pause = () => {
    this.hidden = true;
    this.disconnect();
  };

  private readonly resume = () => {
    this.hidden = false;
    if (!this.request) this.reconnect();
  };

  private disconnect() {
    window.clearTimeout(this.retryTimer);
    this.request?.abort();
    this.request = undefined;
  }

  private readonly reconnect = () => {
    void this.connect().catch(() => {
      // A permanent failure (for example an invalid credential) ends retries.
      this.onSubscription(false);
    });
  };

  private async connect() {
    this.disconnect();
    if (this.hidden || localStorage.getItem(this.optOutKey)) return;
    const controller = new AbortController();
    this.request = controller;
    const { signal } = controller;
    let ready = false;
    let retry = true;
    let timeout = window.setTimeout(() => controller.abort(), HANDSHAKE_TIMEOUT_MS);

    const consume = async (onReady: () => void) => {
      const response = await fetch(this.url, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: 'Bearer ' + this.#credentials.secret
        },
        body: JSON.stringify(this.requestBody()),
        credentials: 'omit',
        redirect: 'error',
        cache: 'no-store',
        signal
      });
      if (!response.ok || !response.body) {
        retry = response.status >= 500 || response.status === 429 || response.status === 408;
        const retryAfter = Number(response.headers.get('retry-after'));
        if (retry && retryAfter > 0) {
          this.retryDelay = Math.min(MAX_RETRY_DELAY_MS, Math.max(this.retryDelay, retryAfter * 1000));
        }
        throw new Error('Data stream unavailable.');
      }
      if (signal.aborted) return;
      await readLines(response.body, signal, line => {
        if (!ready) {
          if (!line) return;
          retry = false;
          if (JSON.parse(line)?.ready !== true) throw new Error('Expected data stream handshake.');
          retry = true;
          ready = true;
          this.onSubscription(true);
          onReady();
        } else if (line) {
          this.receive(line);
        }
        window.clearTimeout(timeout);
        timeout = window.setTimeout(() => controller.abort(), IDLE_TIMEOUT_MS);
      });
    };

    return new Promise<void>((resolve, reject) => {
      const started = Date.now();
      const finish = () => {
        window.clearTimeout(timeout);
        controller.abort();
        if (this.request !== controller) {
          resolve();
          return;
        }
        this.request = undefined;
        if (!retry) {
          this.stop();
          this.onSubscription(false);
          reject(new Error('Sendrealm data-only connection was refused.'));
          return;
        }
        if (ready && Date.now() - started >= 30_000) this.retryDelay = 1000;
        this.retryTimer = window.setTimeout(this.reconnect, this.retryDelay);
        this.retryDelay = Math.min(this.retryDelay * 2, MAX_RETRY_DELAY_MS);
        resolve();
      };
      void consume(resolve).then(finish, finish);
    });
  }

  private receive(line: string) {
    let payload: SendrealmNotificationPayload | undefined;
    try {
      payload = JSON.parse(line)?.sendrealm_v1;
    } catch {
      return;
    }
    if (payload?.metadata?.data_only !== true ||
        typeof payload.metadata.notification_id !== 'string' ||
        !payload.metadata.notification_id.trim() || payload.notification ||
        !payload.data || typeof payload.data !== 'object' || Array.isArray(payload.data)) return;
    this.onMessage(payload.metadata.notification_id, payload);
  }
}
