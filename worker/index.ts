export interface Env {
  ASSETS: {
    fetch(input: Request | URL | string, init?: RequestInit): Promise<Response>;
  };
  /** Optional pre-encoded Authorization header value (e.g. "Basic ..." or raw base64 credentials). */
  MIKROTIK_AUTH?: string;
  /** Optional MikroTik username secret (used with MIKROTIK_PASS when request omits Authorization). */
  MIKROTIK_USER?: string;
  /** Optional MikroTik password secret (used with MIKROTIK_USER when request omits Authorization). */
  MIKROTIK_PASS?: string;
  /** Optional upstream RouterOS REST base URL override. */
  MIKROTIK_UPSTREAM_BASE?: string;
  VITE_SUPABASE_URL?: string;
  VITE_SUPABASE_ANON_KEY?: string;
}

const DEFAULT_MIKROTIK_UPSTREAM_BASE = 'http://202.142.186.150:81/rest';
const MIKROTIK_API_PREFIX = '/api/mikrotik';
const UPSTREAM_TIMEOUT_MS = 10_000;

const ALLOWED_CORS_METHODS = 'GET, POST, PUT, PATCH, DELETE, OPTIONS, HEAD';
const DEFAULT_ALLOWED_CORS_HEADERS = [
  'Authorization',
  'Content-Type',
  'Accept',
  'Cache-Control',
  'Pragma',
  'Expires',
  'x-router-host',
  'x-router-ip',
  'x-router-port',
  'x-router-ssl',
  'x-router-id',
  'x-subscriber-username',
  'x-portal-user-id',
  'x-portal-username',
  'x-portal-role',
  'x-portal-tier',
  'x-portal-parent-dealer-id',
  'x-portal-auth-token',
].join(', ');

function buildCorsHeaders(request: Request): Headers {
  const headers = new Headers();
  const origin = request.headers.get('origin');
  headers.set('Access-Control-Allow-Origin', origin || '*');
  if (origin) {
    headers.set('Vary', 'Origin');
  }
  headers.set('Access-Control-Allow-Methods', ALLOWED_CORS_METHODS);
  const requestedHeaders = request.headers.get('access-control-request-headers');
  headers.set(
    'Access-Control-Allow-Headers',
    requestedHeaders ? `${DEFAULT_ALLOWED_CORS_HEADERS}, ${requestedHeaders}` : DEFAULT_ALLOWED_CORS_HEADERS
  );
  headers.set('Access-Control-Max-Age', '86400');
  return headers;
}

function encodeBase64Utf8(value: string): string {
  const bytes = new TextEncoder().encode(value);
  let binary = '';
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary);
}

function resolveUpstreamAuthHeader(request: Request, env: Env): string | null {
  const incomingAuth = request.headers.get('authorization')?.trim();
  if (incomingAuth) {
    return incomingAuth;
  }

  const envAuth = env.MIKROTIK_AUTH?.trim();
  if (envAuth) {
    if (/^(Basic|Bearer)\s+/i.test(envAuth)) {
      return envAuth;
    }
    return `Basic ${envAuth}`;
  }

  const envUser = env.MIKROTIK_USER?.trim();
  if (envUser && env.MIKROTIK_PASS !== undefined) {
    return `Basic ${encodeBase64Utf8(`${envUser}:${env.MIKROTIK_PASS}`)}`;
  }

  return null;
}

function jsonProxyResponse(
  request: Request,
  status: number,
  payload: Record<string, unknown>
): Response {
  const headers = buildCorsHeaders(request);
  headers.set('Content-Type', 'application/json; charset=utf-8');
  headers.set('Cache-Control', 'no-cache, no-store, must-revalidate');
  headers.set('Pragma', 'no-cache');
  headers.delete('www-authenticate');
  headers.delete('WWW-Authenticate');
  return new Response(JSON.stringify(payload), { status, headers });
}

function sanitizeSubpath(rawSubpath: string): string | null {
  const trimmed = rawSubpath.replace(/^\/+/, '');
  if (!trimmed) return '';
  let decoded: string;
  try {
    decoded = decodeURIComponent(trimmed);
  } catch {
    return null;
  }
  if (decoded.includes('\0') || decoded.includes('\\')) return null;
  const segments = decoded.split('/');
  if (segments.some((seg) => seg === '..')) return null;
  return trimmed;
}

async function handleMikrotikProxy(request: Request, env: Env, url: URL): Promise<Response> {
  const method = request.method.toUpperCase();

  if (method === 'OPTIONS') {
    const headers = buildCorsHeaders(request);
    headers.set('Cache-Control', 'no-cache, no-store, must-revalidate');
    return new Response(null, { status: 204, headers });
  }

  const rawSubpath =
    url.pathname === MIKROTIK_API_PREFIX
      ? ''
      : url.pathname.slice(MIKROTIK_API_PREFIX.length);
  const safeSubpath = sanitizeSubpath(rawSubpath);
  if (safeSubpath === null) {
    return jsonProxyResponse(request, 400, {
      success: false,
      error: 'Invalid MikroTik proxy path.',
    });
  }

  const upstreamBase = (env.MIKROTIK_UPSTREAM_BASE?.trim() || DEFAULT_MIKROTIK_UPSTREAM_BASE).replace(
    /\/+$/,
    ''
  );
  const targetUrl = safeSubpath
    ? `${upstreamBase}/${safeSubpath}${url.search}`
    : `${upstreamBase}${url.search}`;

  const upstreamHeaders = new Headers();
  upstreamHeaders.set('Accept', request.headers.get('accept') || 'application/json');
  upstreamHeaders.set('Cache-Control', 'no-cache, no-store, must-revalidate');
  upstreamHeaders.set('Pragma', 'no-cache');

  const authHeader = resolveUpstreamAuthHeader(request, env);
  if (authHeader) {
    upstreamHeaders.set('Authorization', authHeader);
  }

  const hasBody = method !== 'GET' && method !== 'HEAD';
  let bodyBuffer: ArrayBuffer | undefined;
  if (hasBody) {
    const contentType = request.headers.get('content-type');
    if (contentType) {
      upstreamHeaders.set('Content-Type', contentType);
    } else {
      upstreamHeaders.set('Content-Type', 'application/json');
    }
    const rawBody = await request.arrayBuffer();
    if (rawBody.byteLength > 0) {
      bodyBuffer = rawBody;
    }
  }

  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), UPSTREAM_TIMEOUT_MS);

  try {
    const upstreamRes = await fetch(targetUrl, {
      method,
      headers: upstreamHeaders,
      body: bodyBuffer,
      redirect: 'manual',
      signal: controller.signal,
    });
    clearTimeout(timeoutId);

    const responseHeaders = buildCorsHeaders(request);
    responseHeaders.set('Cache-Control', 'no-cache, no-store, must-revalidate');
    responseHeaders.set('Pragma', 'no-cache');
    responseHeaders.delete('www-authenticate');
    responseHeaders.delete('WWW-Authenticate');

    // Never return native Basic Auth challenge to browsers on 401
    if (upstreamRes.status === 401) {
      return jsonProxyResponse(request, 401, {
        success: false,
        authError: true,
        error: 'Action failed: Router authentication error. Please verify credentials.',
      });
    }

    const upstreamContentType = upstreamRes.headers.get('content-type');
    if (upstreamContentType) {
      responseHeaders.set('Content-Type', upstreamContentType);
    }

    if (method === 'HEAD' || upstreamRes.status === 204 || upstreamRes.status === 304) {
      return new Response(null, { status: upstreamRes.status, headers: responseHeaders });
    }

    const responseBody = await upstreamRes.arrayBuffer();
    return new Response(responseBody, {
      status: upstreamRes.status,
      headers: responseHeaders,
    });
  } catch (err: unknown) {
    clearTimeout(timeoutId);
    const isTimeout =
      err instanceof Error && (err.name === 'AbortError' || /abort|timeout/i.test(err.message));
    const detail = err instanceof Error ? err.message : 'Upstream connection failed';
    return jsonProxyResponse(request, 502, {
      success: false,
      error: isTimeout
        ? `MikroTik upstream timed out after ${UPSTREAM_TIMEOUT_MS / 1000}s.`
        : `Proxy to MikroTik upstream failed: ${detail}`,
      upstream: `${upstreamBase}/${safeSubpath}`,
    });
  }
}

function isLikelyStaticAssetPath(pathname: string): boolean {
  const lastSegment = pathname.split('/').pop() || '';
  return lastSegment.includes('.') && !lastSegment.endsWith('.html');
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);

    if (
      url.pathname === MIKROTIK_API_PREFIX ||
      url.pathname.startsWith(`${MIKROTIK_API_PREFIX}/`)
    ) {
      return handleMikrotikProxy(request, env, url);
    }

    const assetResponse = await env.ASSETS.fetch(request);
    if (assetResponse.status !== 404) {
      return assetResponse;
    }

    // Never return SPA index.html for unmatched /api/* routes
    if (url.pathname.startsWith('/api/')) {
      return jsonProxyResponse(request, 404, {
        success: false,
        error: `API route not found: ${url.pathname}`,
      });
    }

    // Preserve 404 for missing static asset files (JS, CSS, images, WASM, etc.)
    const method = request.method.toUpperCase();
    if ((method === 'GET' || method === 'HEAD') && !isLikelyStaticAssetPath(url.pathname)) {
      const indexUrl = new URL('/index.html', url.origin);
      const indexRes = await env.ASSETS.fetch(new Request(indexUrl.toString(), { method }));
      if (indexRes.ok) {
        return indexRes;
      }
    }

    return assetResponse;
  },
};
