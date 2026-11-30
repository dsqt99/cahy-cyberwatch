// Typed API client for CAHY Agent (/api/agent/*, proxied by Nginx to cahy_agent:5680)
import { readStoredCustomSession } from './client';

export interface FoxProfileItem {
  name: string;
  proxy?: string | null;
  os_type?: string;
  timezone?: string;
  locale?: string;
  engine?: string;
  is_running?: boolean;
  running?: boolean;
  status?: string;
}

export interface CaptureJobRecord {
  id: string;
  kind: 'screenshot' | 'cookie_export';
  type: string;
  profile_id: string;
  url: string;
  source?: string;
  status: 'running' | 'success' | 'error';
  startedAt: string;
  durationMs: number;
  outputFile?: string;
  c_user?: string;
  error?: string;
}

export interface AgentStatusResponse {
  ok: boolean;
  app: { name: string; version: string };
  timestamp: string;
  services: {
    webhook: { host: string; port: number; online: boolean };
    foxprofile: {
      host?: string;
      port: number;
      online: boolean;
      profilesCount: number;
      runningCount: number;
    };
    n8n: {
      url: string;
      hasApiKey: boolean;
    };
  };
  configSummary: {
    defaultProfile: string;
    screenshotDir: string;
  };
  profiles: FoxProfileItem[];
  captureStats: {
    activeJobs: number;
    queuedProfiles: string[];
    totalCaptures: number;
    totalSuccess: number;
    totalFailed: number;
    totalCookieExports: number;
    recentJobs: CaptureJobRecord[];
  };
}

export interface N8nWorkflowSummary {
  id: string;
  name: string;
  active: boolean;
  updatedAt?: string;
  createdAt?: string;
}

export interface N8nExecutionSummary {
  id: string;
  workflowId: string;
  status?: string;
  finished?: boolean;
  mode?: string;
  startedAt?: string;
  stoppedAt?: string;
}

function agentHeaders(extra: Record<string, string> = {}): HeadersInit {
  const session = readStoredCustomSession();
  return {
    ...extra,
    ...(session?.accessToken ? { Authorization: `Bearer ${session.accessToken}` } : {}),
  };
}

export const getN8nWebhookBaseSync = (): string => {
  const custom = typeof window !== 'undefined' ? localStorage.getItem('cahy_n8n_webhook_base') : null;
  if (custom && (custom.startsWith('http') || custom.startsWith('/'))) {
    return custom.endsWith('/') ? custom : `${custom}/`;
  }
  const envBase = import.meta.env.VITE_N8N_WEBHOOK_BASE || '/webhook/';
  return envBase.endsWith('/') ? envBase : `${envBase}/`;
};

export const fetchAgentStatus = async (): Promise<AgentStatusResponse | null> => {
  try {
    const res = await fetch('/api/agent/status', {
      headers: agentHeaders(),
      signal: AbortSignal.timeout(4000),
    });
    if (!res.ok) return null;
    return (await res.json()) as AgentStatusResponse;
  } catch {
    return null;
  }
};

export const controlFoxProfile = async (
  name: string,
  action: 'launch' | 'stop'
): Promise<{ ok: boolean; message?: string }> => {
  const res = await fetch(`/api/agent/profiles/${encodeURIComponent(name)}/${action}`, {
    method: 'POST',
    headers: agentHeaders(),
  });
  const data = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  if (!res.ok) {
    throw new Error(String(data.detail || data.error || `HTTP ${res.status}`));
  }
  return { ok: true, message: String(data.message || '') };
};

export const createFoxProfileFromDashboard = async (payload: {
  name: string;
  proxy?: string;
}): Promise<void> => {
  const res = await fetch('/api/agent/profiles', {
    method: 'POST',
    headers: agentHeaders({ 'Content-Type': 'application/json' }),
    body: JSON.stringify({
      name: payload.name,
      proxy: payload.proxy || '',
      os_type: 'linux',
      timezone: 'Asia/Ho_Chi_Minh',
      locale: 'vi-VN',
      engine: 'camoufox',
    }),
  });
  const data = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  if (!res.ok) {
    throw new Error(String(data.detail || data.error || `HTTP ${res.status}`));
  }
};

export const testAgentScreenshotCapture = async (params: {
  type: 'news' | 'fb' | 'fbpđ' | 'tiktok';
  url: string;
  profileId?: string;
}): Promise<{ outputFilePath: string; previewUrl?: string }> => {
  const res = await fetch(`/api/agent/screenshot_${encodeURIComponent(params.type)}`, {
    method: 'POST',
    headers: agentHeaders({ 'Content-Type': 'application/json' }),
    body: JSON.stringify({
      url: params.url,
      profile_id: params.profileId || '',
      source: 'dashboard-control',
    }),
  });
  const data = (await res.json().catch(() => ({}))) as
    | Array<{ outputFilePath?: string[]; previewUrl?: string }>
    | { error?: string };
  if (!res.ok || !Array.isArray(data)) {
    const errMsg = !Array.isArray(data) && data.error ? data.error : `HTTP ${res.status}`;
    throw new Error(errMsg);
  }
  return {
    outputFilePath: data[0]?.outputFilePath?.[0] || '',
    previewUrl: data[0]?.previewUrl,
  };
};

export const exportAgentFacebookCookie = async (
  profileId?: string
): Promise<{ ok: boolean; profile_id: string; c_user?: string; cookie?: string; total_cookies?: number; error?: string }> => {
  const res = await fetch('/api/agent/export_fb_cookie', {
    method: 'POST',
    headers: agentHeaders({ 'Content-Type': 'application/json' }),
    body: JSON.stringify({ profile_id: profileId || '' }),
  });
  return (await res.json()) as {
    ok: boolean;
    profile_id: string;
    c_user?: string;
    cookie?: string;
    total_cookies?: number;
    error?: string;
  };
};

export const importAgentFacebookCookie = async (
  profileId: string,
  content: string
): Promise<{ ok: boolean; profile_id?: string; imported?: number; error?: string }> => {
  const res = await fetch('/api/agent/import_fb_cookie', {
    method: 'POST',
    headers: agentHeaders({ 'Content-Type': 'application/json' }),
    body: JSON.stringify({ profile_id: profileId, content }),
  });
  return (await res.json().catch(() => ({ ok: false, error: `HTTP ${res.status}` }))) as {
    ok: boolean;
    profile_id?: string;
    imported?: number;
    error?: string;
  };
};

export const callN8nPublicApiViaAgent = async <T = unknown>(params: {
  endpoint: string;
  method?: 'GET' | 'POST' | 'PATCH' | 'DELETE';
  apiKey?: string;
  payload?: Record<string, unknown>;
}): Promise<{ ok: boolean; needsApiKey?: boolean; error?: string; data?: T }> => {
  try {
    const res = await fetch('/api/agent/n8n-api', {
      method: 'POST',
      headers: agentHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify(params),
    });
    const json = (await res.json().catch(() => ({}))) as {
      ok?: boolean;
      needsApiKey?: boolean;
      error?: string;
      data?: T;
    };
    if (!res.ok || !json.ok) {
      return {
        ok: false,
        needsApiKey: json.needsApiKey,
        error: json.error || `HTTP ${res.status}`,
      };
    }
    return { ok: true, data: json.data };
  } catch (e) {
    return {
      ok: false,
      error: e instanceof Error ? e.message : 'Không kết nối được CAHY Agent (/api/agent)',
    };
  }
};
