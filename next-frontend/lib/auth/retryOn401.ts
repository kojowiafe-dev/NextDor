/**
 * Recovers API calls whose access token the backend has stopped accepting.
 *
 * Access tokens can be refused before they expire: the backend ends them when
 * a user is signed out everywhere, or when a stolen refresh token is detected.
 * The app's pages call the API with plain fetch() and their own Bearer header,
 * so instead of changing every call, this wraps fetch once: when an API request
 * sent with a Bearer token comes back 401, it gets a new access token with the
 * refresh token (one refresh shared by every request failing at the same
 * moment) and sends the request again.
 *
 * - The refresh is refused → the session is over: onSessionEnded().
 * - The refresh fails for any other reason (offline, server error, rate limit)
 *   → the original 401 is returned and the session is kept, so a network blip
 *   never signs anyone out.
 */

import type { RefreshOutcome } from "./api";

export interface RetryOn401Options {
  /** Base URL of the backend API; only requests to it are retried. */
  apiBase: string;
  /** The access token the app currently holds. */
  getToken: () => string | null;
  refresh: () => Promise<RefreshOutcome>;
  onRefreshed: (accessToken: string) => void;
  onSessionEnded: () => void;
}

/**
 * Endpoints whose 401 means something other than "access token refused"
 * (wrong password, bad refresh token...): never retried.
 */
const NO_RETRY_PATHS = [
  "/auth/login",
  "/auth/google",
  "/auth/register",
  "/auth/verify-email",
  "/auth/resend-code",
  "/auth/forgot-password",
  "/auth/reset-password",
  "/auth/change-password",
  "/auth/refresh",
  "/auth/logout",
];

function requestUrl(input: RequestInfo | URL): string {
  if (typeof input === "string") return input;
  if (input instanceof URL) return input.href;
  return input.url;
}

function bearerToken(headers: Headers): string | null {
  const value = headers.get("authorization");
  return value?.startsWith("Bearer ") ? value.slice(7) : null;
}

export function createRetryOn401Fetch(baseFetch: typeof fetch, options: RetryOn401Options): typeof fetch {
  const apiBase = options.apiBase.replace(/\/+$/, "");
  let refreshing: Promise<RefreshOutcome> | null = null;

  function refreshOnce(): Promise<RefreshOutcome> {
    if (!refreshing) {
      refreshing = options.refresh().then(
        (outcome) => {
          if (outcome.status === "ok") options.onRefreshed(outcome.accessToken);
          else if (outcome.status === "rejected") options.onSessionEnded();
          return outcome;
        },
        (): RefreshOutcome => ({ status: "unavailable" }),
      );
      refreshing.finally(() => {
        refreshing = null;
      });
    }
    return refreshing;
  }

  return async function fetchWithRetry(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
    const url = requestUrl(input);
    const headers = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined));
    const sentToken = bearerToken(headers);
    const path = url.startsWith(apiBase) ? url.slice(apiBase.length).split("?")[0] : null;

    const retryable =
      path !== null &&
      sentToken !== null &&
      !NO_RETRY_PATHS.includes(path) &&
      // A streamed body cannot be sent twice.
      !(init?.body instanceof ReadableStream);

    if (!retryable) return baseFetch(input, init);

    // A Request's body can be read only once: keep a copy for the retry.
    const spare = input instanceof Request ? input.clone() : null;
    const response = await baseFetch(input, init);
    if (response.status !== 401) return response;

    // Another request may already have refreshed the token.
    let newToken = options.getToken();
    if (!newToken || newToken === sentToken) {
      const outcome = await refreshOnce();
      if (outcome.status !== "ok") return response;
      newToken = outcome.accessToken;
    }

    headers.set("authorization", `Bearer ${newToken}`);
    return baseFetch(spare ?? input, { ...init, headers });
  };
}

let installed = false;

/** Wraps window.fetch once for the whole app. Returns a function that undoes it. */
export function installRetryOn401(options: RetryOn401Options): () => void {
  if (typeof window === "undefined" || installed) return () => {};
  const original = window.fetch;
  window.fetch = createRetryOn401Fetch(original.bind(window), options);
  installed = true;
  return () => {
    window.fetch = original;
    installed = false;
  };
}
