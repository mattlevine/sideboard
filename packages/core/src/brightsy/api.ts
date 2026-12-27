import { formatFetchError } from '../http/fetch.js';
import {
  loadBrightsyConfig,
  saveBrightsyConfig,
  type BrightsyLocalConfig,
} from './config.js';
import {
  brightsyAccessTokenNeedsRefresh,
  ensureBrightsyOAuthClientId,
  refreshBrightsyAccessToken,
} from './oauth.js';

export interface SideboardCloudTask {
  id: string;
  user_id: string;
  account_id: string;
  device_id: string | null;
  source_agent_id: string;
  source_chat_id: string | null;
  message: { parts?: Array<{ kind?: string; text?: string }> };
  messages?: Array<{
    role: 'cloud' | 'desktop';
    content: unknown;
    created_at?: string;
  }> | null;
  task_status: string;
  response: unknown;
  created_at: string;
  updated_at: string;
  expires_at: string | null;
}

type FetchLike = typeof fetch;

type FetchInit = {
  method?: string;
  body?: unknown;
};

export type BrightsySideboardApiOptions = {
  cfg?: BrightsyLocalConfig;
  /**
   * Electron main should pass `net.fetch` (Chromium stack). Node's undici
   * `fetch` often surfaces as opaque "fetch failed" behind system proxies/VPN.
   */
  fetchImpl?: FetchLike;
};

/** Expand undici/Electron `TypeError: fetch failed` with the underlying cause. */
export const formatBrightsyFetchError = formatFetchError;

/**
 * Minimal Brightsy HTTP client using ~/.brightsy/config.json (same session as CLI).
 */
export class BrightsySideboardApi {
  private cfg: BrightsyLocalConfig;
  private readonly fetchImpl: FetchLike;

  constructor(cfgOrOpts?: BrightsyLocalConfig | BrightsySideboardApiOptions) {
    const isOpts =
      !!cfgOrOpts &&
      typeof cfgOrOpts === 'object' &&
      ('fetchImpl' in cfgOrOpts || 'cfg' in cfgOrOpts) &&
      !('access_token' in cfgOrOpts);
    if (isOpts) {
      const opts = cfgOrOpts as BrightsySideboardApiOptions;
      this.cfg = opts.cfg ?? loadBrightsyConfig();
      this.fetchImpl = opts.fetchImpl ?? globalThis.fetch.bind(globalThis);
    } else {
      this.cfg = (cfgOrOpts as BrightsyLocalConfig | undefined) ?? loadBrightsyConfig();
      this.fetchImpl = globalThis.fetch.bind(globalThis);
    }
  }

  get accountId(): string {
    return this.cfg.account_id;
  }

  get endpoint(): string {
    return (this.cfg.endpoint || 'https://brightsy.ai').replace(/\/$/, '');
  }

  private async request<T>(path: string, init: FetchInit = {}): Promise<T> {
    await this.ensureFreshAccessToken();
    const url = `${this.endpoint}${path}`;
    const headers: Record<string, string> = {
      Authorization: `Bearer ${this.cfg.access_token}`,
      Accept: 'application/json',
    };
    if (init.body != null) headers['Content-Type'] = 'application/json';

    let res: Response;
    try {
      res = await this.fetchImpl(url, {
        method: init.method ?? 'GET',
        headers,
        body: init.body != null ? JSON.stringify(init.body) : undefined,
      });
    } catch (err) {
      throw new Error(formatBrightsyFetchError(err, url));
    }
    if (!res.ok) {
      const err = (await res.json().catch(() => ({}))) as {
        error?: { message?: string };
      };
      throw new Error(err.error?.message ?? `${res.status} ${res.statusText} (${url})`);
    }
    return (await res.json()) as T;
  }

  /** Refresh ~/.brightsy when the access token is stale or has no expiry. */
  async ensureFreshAccessToken(): Promise<void> {
    if (
      !this.cfg.refresh_token ||
      !brightsyAccessTokenNeedsRefresh(this.cfg.expires_at)
    ) {
      return;
    }
    const prevClientId = this.cfg.oauth_client_id;
    const clientId = await ensureBrightsyOAuthClientId({
      endpoint: this.endpoint,
      clientId: this.cfg.oauth_client_id,
      fetchImpl: this.fetchImpl,
    });
    if (clientId !== this.cfg.oauth_client_id) {
      this.cfg.oauth_client_id = clientId;
    }
    const sent = this.cfg.refresh_token;
    const grant = await refreshBrightsyAccessToken({
      endpoint: this.endpoint,
      refreshToken: sent,
      clientId,
      fetchImpl: this.fetchImpl,
      save: (next) => {
        this.cfg.access_token = next.access_token;
        if (next.refresh_token) this.cfg.refresh_token = next.refresh_token;
        if (next.expires_at) this.cfg.expires_at = next.expires_at;
        this.cfg.oauth_client_id = clientId;
        // The answer can be late: leave a newer sign-in on disk alone.
        let onDisk: string | undefined;
        try {
          onDisk = loadBrightsyConfig().refresh_token;
        } catch {
          onDisk = undefined;
        }
        if (!onDisk || onDisk === sent) saveBrightsyConfig(this.cfg);
      },
    });
    if (!grant && this.cfg.oauth_client_id !== prevClientId) saveBrightsyConfig(this.cfg);
  }

  async getAccess(): Promise<{ enabled: boolean; allow_always: boolean }> {
    return this.request(
      `/api/v1beta/desktop/access?accountId=${encodeURIComponent(this.accountId)}`,
    );
  }

  async setAccess(
    enabled: boolean,
    allow_always = false,
  ): Promise<{ enabled: boolean; allow_always: boolean }> {
    return this.request('/api/v1beta/desktop/access', {
      method: 'PUT',
      body: {
        accountId: this.accountId,
        enabled,
        allow_always,
      },
    });
  }

  async getTasks(status?: string): Promise<SideboardCloudTask[]> {
    const params = new URLSearchParams();
    if (status) params.set('status', status);
    params.set('accountId', this.accountId);
    const q = `?${params.toString()}`;
    const data = await this.request<{ tasks: SideboardCloudTask[] }>(
      `/api/v1beta/desktop/tasks${q}`,
    );
    return data.tasks ?? [];
  }

  async approveTask(taskId: string): Promise<void> {
    await this.request(`/api/v1beta/desktop/tasks/${taskId}`, {
      method: 'PATCH',
      body: { action: 'approve' },
    });
  }

  async markRunning(taskId: string): Promise<void> {
    await this.request(`/api/v1beta/desktop/tasks/${taskId}`, {
      method: 'PATCH',
      body: { task_status: 'running' },
    });
  }

  async submitResponse(taskId: string, response: string): Promise<void> {
    await this.request(`/api/v1beta/desktop/tasks/${taskId}/response`, {
      method: 'POST',
      body: { response },
    });
  }
}

export function taskMessageText(task: SideboardCloudTask): string {
  const parts = task.message?.parts ?? [];
  const text = parts.find((p) => p.kind === 'text')?.text ?? '';
  return text.trim();
}
