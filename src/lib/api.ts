import { devIdentityFromEnv, type DevIdentity } from "./env";
import { getApiBaseUrl } from "./peakConfig";
import { noteSessionUsed, sessionForRequest, sessionRefused, type SentUnder } from "./operationalSession";
import { restRequestHeaders } from "./restAuth";
import { yetuFetch } from "./yetuFetch";

function tryDevIdentity(): DevIdentity | null {
  try {
    return devIdentityFromEnv();
  } catch {
    return null;
  }
}

export type ApiResult<T> = { data?: T; error?: unknown; response: Response };

async function request<T>(method: string, path: string, options: Record<string, any> = {}): Promise<ApiResult<T>> {
  const pathValues = options.params?.path ?? {};
  let resolvedPath = path.replace(/\{([^}]+)\}/g, (_match, key: string) => encodeURIComponent(String(pathValues[key])));
  const query = options.params?.query;
  if (query) {
    const params = new URLSearchParams();
    Object.entries(query).forEach(([key, value]) => {
      if (value !== undefined && value !== null && value !== "") params.set(key, String(value));
    });
    const encoded = params.toString();
    if (encoded) resolvedPath += `?${encoded}`;
  }
  // Made just after the PIN, a request waits for Yetu's session (and is dropped if the sign-in ends instead).
  const sentUnder = await sessionForRequest();
  const headers = { ...restRequestHeaders(sentUnder?.session ?? null, tryDevIdentity()), ...options.headers };
  const response = await yetuFetch(`${getApiBaseUrl()}${resolvedPath}`, {
    method,
    headers,
    body: options.body === undefined ? undefined : JSON.stringify(options.body),
  });
  const contentType = response.headers.get("content-type") ?? "";
  // Yetu writes refusals as application/problem+json: JSON too. Read as text,
  // a refusal lost its code on the way to the screen's words.
  const json = /application\/([\w.-]+\+)?json/.test(contentType);
  // 304: the copy the till sent the tag of is still Yetu's (If-None-Match); the caller keeps it.
  if (response.status === 304) {
    noteSessionAnswer(sentUnder, 304, null);
    return { response };
  }
  const payload = response.status === 204 ? undefined : json ? await response.json() : await response.text();
  // Only Yetu's problem JSON: a 401 body that is text (an edge's page, say) is never shown as words.
  noteSessionAnswer(sentUnder, response.status, payload && typeof payload === "object" ? payload : null);
  if (!response.ok) return { error: withRetryAfter(payload ?? response.statusText, response), response };
  return { data: payload as T, response };
}

/**
 * What Yetu's answer to a request sent with a session says about it. A 401:
 * Yetu has ended that session (the person was removed or locked, their PIN
 * changed, the till revoked); the device session signs them out in Yetu's
 * words. Only the sign-in the request went out under is ended, never someone
 * who has signed in since. Any other answer: the session was used now.
 */
export function noteSessionAnswer(sentUnder: SentUnder | null, status: number, problem: object | null): void {
  if (!sentUnder) return;
  if (status === 401) sessionRefused(sentUnder, problem);
  // Any other answer: Yetu saw the session now (it ends one unused for 30 minutes).
  else noteSessionUsed(sentUnder.session);
}

/** A 429 keeps how long Yetu asked the till to wait (its Retry-After, in seconds). */
function withRetryAfter(error: unknown, response: Response): unknown {
  if (response.status !== 429 || !error || typeof error !== "object") return error;
  const header = response.headers.get("Retry-After");
  const seconds = header !== null && /^\d+$/.test(header.trim()) ? Number(header.trim()) : undefined;
  return seconds === undefined ? error : { ...error, retryAfterSeconds: seconds };
}

/** Small transport used by the Tauri adapter; business contracts live in posApi. */
export function createApiClient() {
  return {
    GET: <T = any>(path: string, options?: Record<string, any>) => request<T>("GET", path, options),
    POST: <T = any>(path: string, options?: Record<string, any>) => request<T>("POST", path, options),
    DELETE: <T = any>(path: string, options?: Record<string, any>) => request<T>("DELETE", path, options),
    PATCH: <T = any>(path: string, options?: Record<string, any>) => request<T>("PATCH", path, options),
  };
}

export type ApiClient = ReturnType<typeof createApiClient>;
