import {HttpEvent, HttpHandlerFn, HttpRequest} from '@angular/common/http';
import {Observable, Subscription} from 'rxjs';
import {GET_API_TOKEN, NODE_EXPRESS_API_ROOT} from './ElectronConstant';

/** Stable code the UI can show instead of an opaque 403. */
export const API_TOKEN_UNAVAILABLE = 'API_TOKEN_UNAVAILABLE';

// Preload/IPC may not be ready for a moment during boot. Retrying briefly is
// better than sending a request the token gateway will reject with 403.
const RETRY_DELAYS_MS = [100, 150, 200];

let cachedToken: string | null = null;
let tokenInFlight: Promise<string | null> | null = null;

function delay(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms));
}

async function fetchTokenOnce(): Promise<string | null> {
  try {
    const api = (window as any).electronAPI;
    if (!api?.invoke) return null;
    const token = await api.invoke(GET_API_TOKEN);
    return typeof token === 'string' && token ? token : null;
  } catch {
    return null;
  }
}

/**
 * One token lookup shared by every concurrent request (single-flight).
 * Returns null only after the retries are exhausted.
 */
function getToken(): Promise<string | null> {
  if (cachedToken) return Promise.resolve(cachedToken);
  if (tokenInFlight) return tokenInFlight;

  tokenInFlight = (async () => {
    try {
      for (let attempt = 0; attempt <= RETRY_DELAYS_MS.length; attempt += 1) {
        const token = await fetchTokenOnce();
        if (token) {
          cachedToken = token;
          return token;
        }
        if (attempt < RETRY_DELAYS_MS.length) await delay(RETRY_DELAYS_MS[attempt]);
      }
      return null;
    } finally {
      tokenInFlight = null;
    }
  })();
  return tokenInFlight;
}

function tokenUnavailableError(): Error {
  return Object.assign(
    new Error('Backend is not ready yet (API token unavailable)'),
    {code: API_TOKEN_UNAVAILABLE},
  );
}

/** Tests only: forget the cached token and any in-flight lookup. */
export function resetApiTokenCache(): void {
  cachedToken = null;
  tokenInFlight = null;
}

export function apiTokenInterceptor(req: HttpRequest<unknown>, next: HttpHandlerFn): Observable<HttpEvent<unknown>> {
  if (!req.url.startsWith(NODE_EXPRESS_API_ROOT)) {
    return next(req);
  }

  return new Observable(observer => {
    let cancelled = false;
    let inner: Subscription | undefined;

    getToken().then(token => {
      if (cancelled) return;
      if (!token) {
        // Never send an unauthenticated request: the gateway would answer 403
        // and the user would see an empty list instead of "backend not ready".
        observer.error(tokenUnavailableError());
        return;
      }
      const authorized = req.clone({setHeaders: {'x-api-token': token}});
      inner = next(authorized).subscribe(observer);
    }).catch(err => {
      if (!cancelled) observer.error(err);
    });

    return () => {
      cancelled = true;
      inner?.unsubscribe();
    };
  });
}
