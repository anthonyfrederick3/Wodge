import { api } from './api';

export interface OidcGrant {
  grant: string;
  username: string | null;
}

/** Called from a user gesture so the popup can be opened before fetching its URL. */
export async function verifyWithProvider(link = false, reauthenticate?: () => Promise<void>): Promise<OidcGrant> {
  const popup = window.open('about:blank', '_blank');
  if (!popup) throw new Error('Allow pop-ups for AstroNote and try again.');
  // The provider never needs access to the original tab.
  popup.opener = null;
  try {
    await reauthenticate?.();
    const { url, grant } = await api<{ url: string; grant: string }>(
      'POST', '/auth/oidc/start', {}, link ? {} : { token: null },
    );
    popup.location.replace(url);
    const deadline = Date.now() + 5 * 60_000;
    while (Date.now() < deadline) {
      const status = await api<{ ready: boolean; username?: string | null }>(
        'POST', '/auth/oidc/status', { grant }, { token: null },
      );
      if (status.ready) return { grant, username: status.username ?? null };
      // COOP can sever the popup reference after navigating to the provider.
      await new Promise<void>((resolve) => setTimeout(resolve, 1200));
    }
    throw new Error('The organization sign-in expired. Start again.');
  } finally {
    popup.close();
  }
}
