/**
 * Where uploads are pinned. Defaults to Skatehive's own IPFS node through its
 * Pinata-compatible pinning service (https://pin.skatehive.app), which serves
 * both the v3 signed-upload API and the legacy pinJSONToIPFS API on one host.
 * `PINATA_JWT` is the token for this service.
 *
 * Pinata itself splits the two APIs across hosts, so pointing back at Pinata
 * needs both variables: PINATA_API_URL=https://api.pinata.cloud and
 * PINATA_UPLOADS_URL=https://uploads.pinata.cloud.
 */
const DEFAULT_PINNING_URL = "https://pin.skatehive.app";

function baseUrl(value: string | undefined, fallback: string): string {
  return (value?.trim() || fallback).replace(/\/+$/, "");
}

/** Base URL of the legacy pinning API (`/pinning/pinJSONToIPFS`). */
export function pinningApiUrl(): string {
  return baseUrl(process.env.PINATA_API_URL, DEFAULT_PINNING_URL);
}

/** Base URL of the v3 upload API (`/v3/files/sign`). Falls back to PINATA_API_URL. */
export function pinningUploadsUrl(): string {
  return baseUrl(process.env.PINATA_UPLOADS_URL, pinningApiUrl());
}
