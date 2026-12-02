import { createClient, isAuthRetryableFetchError, type SupabaseClient } from '@supabase/supabase-js';
import { isCloudConfigured, supabaseKey, supabaseUrl } from './config';

let client: SupabaseClient | null = null;

// Con mala cobertura una petición puede quedarse colgada minutos y bloquear toda la sincronización.
const REQUEST_TIMEOUT_MS = 30_000;

const fetchWithTimeout: typeof fetch = (input, init) => {
  const controller = new AbortController();
  const abort = () => controller.abort();
  if (init?.signal?.aborted) abort();
  init?.signal?.addEventListener('abort', abort, { once: true });
  setTimeout(abort, REQUEST_TIMEOUT_MS);
  return fetch(input, { ...init, signal: controller.signal });
};

/** Sin red no se puede renovar el token, pero la sesión sigue guardada. */
export function isOfflineAuthError(error: unknown): boolean {
  return isAuthRetryableFetchError(error);
}

export function cloudClient(): SupabaseClient {
  if (!isCloudConfigured()) {
    throw new Error('Esta versión no tiene configurada la nube.');
  }
  if (!client) {
    client = createClient(supabaseUrl(), supabaseKey(), {
      auth: {
        // La sesión se guarda en el navegador para no pedir la contraseña en cada apertura.
        persistSession: true,
        autoRefreshToken: true,
        // La app no usa enlaces mágicos: no hay tokens en la URL que haya que procesar.
        detectSessionInUrl: false,
      },
      global: { fetch: fetchWithTimeout },
    });
  }
  return client;
}
