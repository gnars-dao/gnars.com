import type { Uploader, UploadResult } from "@zoralabs/coins-sdk";
import type { Account } from "thirdweb/wallets";
import { signWalletRequest } from "@/lib/wallet-authorization";

export const ZORA_UPLOAD_JWT_PATH = "/api/zora/upload-jwt";
const ZORA_IPFS_UPLOAD_URL = "https://ipfs-uploader.zora.co/api/v0/add?cid-version=1";

/**
 * Browser-side Zora IPFS uploader that never sees a Zora API key. It asks
 * POST /api/zora/upload-jwt (wallet-signed) for a short-lived upload JWT, then
 * uploads exactly as the SDK's own ZoraUploader does.
 */
export function createServerAuthorizedZoraUploader(account: Account): Uploader {
  let jwt: Promise<string> | null = null;

  const getJwt = () => {
    jwt ??= (async () => {
      const authorization = await signWalletRequest(account, {
        method: "POST",
        path: ZORA_UPLOAD_JWT_PATH,
        payload: {},
      });
      const response = await fetch(ZORA_UPLOAD_JWT_PATH, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ authorization }),
      });
      const body = (await response.json().catch(() => null)) as {
        jwt?: unknown;
        error?: unknown;
      } | null;
      if (!response.ok || typeof body?.jwt !== "string") {
        const reason = typeof body?.error === "string" ? body.error : `HTTP ${response.status}`;
        throw new Error(`Could not authorize the media upload: ${reason}`);
      }
      return body.jwt;
    })().catch((err) => {
      jwt = null;
      throw err;
    });
    return jwt;
  };

  return {
    async upload(file: File): Promise<UploadResult> {
      const token = await getJwt();
      const formData = new FormData();
      formData.append("file", file, file.name);
      const response = await fetch(ZORA_IPFS_UPLOAD_URL, {
        method: "POST",
        headers: { Authorization: `Bearer ${token}`, Accept: "*/*" },
        body: formData,
      });
      if (!response.ok) throw new Error(`Failed to upload file: ${response.statusText}`);
      const data = (await response.json()) as { cid: string; size?: number; mimeType?: string };
      return { url: `ipfs://${data.cid}`, size: data.size, mimeType: data.mimeType };
    },
  };
}
