type Feature = 'boards' | 'design' | 'git';

export interface RuntimeConfig {
  signInMethods: readonly ['passphrase'];
  /** A URL advertises a service. Availability is checked when opening it. */
  features: Readonly<Record<Feature, string | null>>;
}

let runtimeConfig: RuntimeConfig | undefined;

export function getRuntimeConfig(): RuntimeConfig {
  if (!runtimeConfig) throw new Error('Runtime configuration has not loaded.');
  return runtimeConfig;
}

function endpoint(value: unknown): string | null {
  if (value === null) return null;
  if (typeof value !== 'string' || !/^https:\/\//i.test(value) || /[?#\\]/.test(value)) {
    throw new Error('Invalid optional service URL.');
  }
  const url = new URL(value);
  if (url.username || url.password) throw new Error('Invalid optional service URL.');
  return url.href;
}

export async function loadRuntimeConfig(): Promise<RuntimeConfig> {
  const response = await fetch('/config.json', {
    cache: 'no-store',
    credentials: 'omit',
    signal: AbortSignal.timeout(10_000),
  });
  if (!response.ok) throw new Error('Server configuration is unavailable.');
  const data = await response.json();
  if (!Array.isArray(data?.signInMethods) || !data.signInMethods.includes('passphrase')) {
    throw new Error('The server does not advertise passphrase sign-in.');
  }
  runtimeConfig = {
    signInMethods: ['passphrase'],
    features: {
      boards: endpoint(data.features?.boards),
      design: endpoint(data.features?.design),
      git: endpoint(data.features?.git),
    },
  };
  return getRuntimeConfig();
}
