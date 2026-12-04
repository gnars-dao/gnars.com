import "server-only";
import { setApiKey } from "@zoralabs/coins-sdk";

/**
 * The Zora API key, server-side only. Browser code never reads a Zora key: its
 * SDK calls run keyless, and the one call that needs a key (the upload JWT for
 * coin creation) goes through POST /api/zora/upload-jwt.
 *
 * Keyless calls share Zora's anonymous quota, which a server burst (TV creator
 * discovery, member pages) exhausts with "api key over rate limit", so the
 * server keeps sending a key on every call.
 *
 * NEXT_PUBLIC_ZORA_API_KEY is a legacy fallback until ZORA_API_KEY is set in
 * Vercel; delete it there afterwards. Read here, in a server-only module, it is
 * never inlined into the client bundle.
 */
export function getZoraServerApiKey(): string | undefined {
  return process.env.ZORA_API_KEY || process.env.NEXT_PUBLIC_ZORA_API_KEY || undefined;
}

/** Point the server's Zora SDK at the server key, when one is configured. */
export function configureZoraServerSdk(): string | undefined {
  const key = getZoraServerApiKey();
  if (key) setApiKey(key);
  return key;
}
