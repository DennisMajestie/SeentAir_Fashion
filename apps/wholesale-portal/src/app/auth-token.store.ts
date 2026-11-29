import { HttpBackend, HttpClient, HttpInterceptorFn } from '@angular/common/http';
import { Injectable, inject, signal } from '@angular/core';
import { catchError, from, switchMap, throwError } from 'rxjs';
import { firstValueFrom } from 'rxjs';
import { environment } from '../environments/environment';

/** Swapped for the deployed API URL by the production build. */
export const API_BASE = environment.apiBase;

/**
 * XSS-hardened session state: the access token lives ONLY in memory (never
 * localStorage); the refresh token lives ONLY in an httpOnly cookie the
 * browser attaches to /auth requests. A page reload silently re-mints the
 * access token from the cookie.
 */
@Injectable({ providedIn: 'root' })
export class TokenStore {
  private static readonly RESTORE_RETRY_DELAYS = [0, 800, 2_500];
  // HttpBackend bypasses interceptors, no recursion into ourselves.
  private readonly bare = new HttpClient(inject(HttpBackend));
  readonly token = signal<string | null>(null);
  private refreshPromise: Promise<boolean> | null = null;

  set(token: string | null): void {
    this.token.set(token);
  }

  /** Mint a fresh access token from the httpOnly refresh cookie. */
  async refresh(): Promise<boolean> {
    if (this.refreshPromise) return this.refreshPromise;
    this.refreshPromise = this.withRefreshLock(() => this.attemptRefresh());
    try {
      return await this.refreshPromise;
    } finally {
      this.refreshPromise = null;
    }
  }

  private async attemptRefresh(): Promise<boolean> {
    for (let attempt = 0; attempt < TokenStore.RESTORE_RETRY_DELAYS.length; attempt++) {
      const delay = TokenStore.RESTORE_RETRY_DELAYS[attempt];
      if (delay > 0) await new Promise((resolve) => setTimeout(resolve, delay));
      try {
        const res = await firstValueFrom(
          this.bare.post<{ accessToken: string }>(
            `${API_BASE}/auth/refresh`,
            {},
            { withCredentials: true },
          ),
        );
        this.token.set(res.accessToken);
        return true;
      } catch (error) {
        this.token.set(null);
        const status = (error as { status?: number })?.status;
        if (status === 401 || status === 403) return false;
        if (attempt === TokenStore.RESTORE_RETRY_DELAYS.length - 1) return false;
      }
    }
    return false;
  }

  private async withRefreshLock<T>(run: () => Promise<T>): Promise<T> {
    const locks = typeof navigator === 'undefined' ? undefined : navigator.locks;
    if (!locks) return run();
    return locks.request('seentair.auth.refresh', () => run());
  }

  /** App-boot session restore; resolves either way so startup never blocks on auth.
   *  A hung refresh request must not hold the app on the preloader. */
  async init(): Promise<void> {
    await Promise.race([
      this.refresh(),
      new Promise<boolean>((resolve) => setTimeout(() => resolve(false), 15000)),
    ]);
  }
}

export const authInterceptor: HttpInterceptorFn = (req, next) => {
  const store = inject(TokenStore);
  if (!req.url.startsWith(API_BASE)) return next(req);

  const attach = (r: typeof req) => {
    const token = store.token();
    const withCreds = r.clone({ withCredentials: true });
    return token
      ? withCreds.clone({ setHeaders: { Authorization: `Bearer ${token}` } })
      : withCreds;
  };

  return next(attach(req)).pipe(
    catchError((err) => {
      // Expired access token mid-session → one silent refresh, then retry.
      if (err?.status === 401 && store.token() && !req.url.includes('/auth/')) {
        return from(store.refresh()).pipe(
          switchMap((ok) => (ok ? next(attach(req)) : throwError(() => err))),
        );
      }
      return throwError(() => err);
    }),
  );
};
