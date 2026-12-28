// Centralized runtime URL resolution for Web and Capacitor Android builds.
// On same-origin web deployments, leave VITE_API_BASE_URL empty to use relative /api/* paths.
// On Capacitor Android production APKs, set VITE_API_BASE_URL (e.g., https://api.example.com).

function readEnvVar(name: string): string {
  try {
    const metaEnv = (import.meta as unknown as { env?: Record<string, unknown> })?.env;
    if (metaEnv && typeof metaEnv[name] === 'string') {
      return String(metaEnv[name]).trim();
    }
  } catch {
    // Ignore when executed outside Vite runtime (e.g. Node tests)
  }
  return '';
}

function stripTrailingSlash(url: string): string {
  return url.replace(/\/+$/, '');
}

export function getApiBaseUrl(): string {
  const configured = readEnvVar('VITE_API_BASE_URL');
  if (!configured) return '';
  try {
    const parsed = new URL(configured);
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
      return '';
    }
    return stripTrailingSlash(parsed.toString());
  } catch {
    return '';
  }
}

export function resolveApiUrl(path: string): string {
  if (!path) return path;
  if (/^https?:\/\//i.test(path)) return path;
  const base = getApiBaseUrl();
  if (!base) return path;
  const normalizedPath = path.startsWith('/') ? path : `/${path}`;
  return `${base}${normalizedPath}`;
}

export function resolveWsSignalUrl(explicitPath = '/api/p2p/signal'): string {
  const explicitWs = readEnvVar('VITE_WS_SIGNAL_URL');
  if (explicitWs) {
    try {
      const parsed = new URL(explicitWs);
      if (parsed.protocol === 'wss:' || parsed.protocol === 'ws:') {
        return parsed.toString();
      }
    } catch {
      // Fall through to derived URL
    }
  }

  const base = getApiBaseUrl();
  if (base) {
    try {
      const parsed = new URL(base);
      const wsProto = parsed.protocol === 'https:' ? 'wss:' : 'ws:';
      const normalizedPath = explicitPath.startsWith('/') ? explicitPath : `/${explicitPath}`;
      return `${wsProto}//${parsed.host}${normalizedPath}`;
    } catch {
      // Fall through to window origin
    }
  }

  if (typeof window !== 'undefined' && window.location) {
    const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
    const normalizedPath = explicitPath.startsWith('/') ? explicitPath : `/${explicitPath}`;
    return `${proto}//${window.location.host}${normalizedPath}`;
  }

  return explicitPath;
}
