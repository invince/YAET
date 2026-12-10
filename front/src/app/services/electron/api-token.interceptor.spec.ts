import {HttpRequest, HttpResponse} from '@angular/common/http';
import {firstValueFrom, of} from 'rxjs';
import {
  API_TOKEN_UNAVAILABLE,
  apiTokenInterceptor,
  resetApiTokenCache,
} from './api-token.interceptor';
import {GET_API_TOKEN} from './ElectronConstant';

describe('apiTokenInterceptor', () => {
  const apiUrl = 'http://localhost:13012/api/v1/ftp/id';
  let invoke: jasmine.Spy;
  let seen: HttpRequest<unknown>[];

  const next = ((req: HttpRequest<unknown>) => {
    seen.push(req);
    return of(new HttpResponse({status: 200, body: {ok: true}}));
  });

  beforeEach(() => {
    resetApiTokenCache();
    seen = [];
    invoke = jasmine.createSpy('invoke');
    (window as any).electronAPI = {invoke};
  });

  afterEach(() => {
    delete (window as any).electronAPI;
  });

  it('adds the token header and forwards the request exactly once', async () => {
    invoke.and.resolveTo('tok-ready');

    await firstValueFrom(apiTokenInterceptor(new HttpRequest('GET', apiUrl), next));

    expect(invoke).toHaveBeenCalledOnceWith(GET_API_TOKEN);
    expect(seen.length).toBe(1);
    expect(seen[0].headers.get('x-api-token')).toBe('tok-ready');
  });

  it('never sends an API request when the token lookup rejects', async () => {
    invoke.and.rejectWith(new Error('ipc not ready'));

    await expectAsync(
      firstValueFrom(apiTokenInterceptor(new HttpRequest('GET', apiUrl), next)),
    ).toBeRejectedWith(jasmine.objectContaining({code: API_TOKEN_UNAVAILABLE}));

    expect(seen.length).toBe(0, 'an unauthenticated request must not reach the gateway');
    expect(invoke).toHaveBeenCalledTimes(4); // first try + three retries
    expect(invoke.calls.allArgs().every(args => args[0] === GET_API_TOKEN)).toBeTrue();
  });

  it('retries a missing token, then sends it once available', async () => {
    let calls = 0;
    invoke.and.callFake(async () => (++calls < 3 ? null : 'tok-1'));

    await firstValueFrom(apiTokenInterceptor(new HttpRequest('GET', apiUrl), next));

    expect(invoke).toHaveBeenCalledTimes(3);
    expect(seen.length).toBe(1);
    expect(seen[0].headers.get('x-api-token')).toBe('tok-1');
  });

  it('shares one lookup across three concurrent requests while the token is pending', async () => {
    let release!: (token: string) => void;
    const pending = new Promise<string>(resolve => release = resolve);
    invoke.and.returnValue(pending);

    const requests = [1, 2, 3].map(() =>
      firstValueFrom(apiTokenInterceptor(new HttpRequest('GET', apiUrl), next)),
    );

    // The first request starts the lookup synchronously; the other two join it.
    expect(invoke).toHaveBeenCalledTimes(1);
    release('tok-2');
    await Promise.all(requests);

    expect(invoke).toHaveBeenCalledTimes(1); // single-flight: one invoke for all three
    expect(seen.length).toBe(3);
    expect(seen.every(r => r.headers.get('x-api-token') === 'tok-2')).toBeTrue();

    await firstValueFrom(apiTokenInterceptor(new HttpRequest('GET', apiUrl), next));
    expect(invoke).toHaveBeenCalledTimes(1); // the cached token is reused
  });

  it('leaves non-API requests alone', async () => {
    await firstValueFrom(apiTokenInterceptor(new HttpRequest('GET', 'http://example.test/x'), next));
    expect(invoke).not.toHaveBeenCalled();
    expect(seen.length).toBe(1);
    expect(seen[0].headers.has('x-api-token')).toBeFalse();
  });
});
