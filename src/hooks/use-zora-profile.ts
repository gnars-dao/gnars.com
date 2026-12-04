import { useQuery } from "@tanstack/react-query";
import { getProfile } from "@zoralabs/coins-sdk";

// Browser calls to the Zora SDK are keyless by design: no Zora key reaches the
// client bundle (see src/lib/zora-server-key.ts).

// Type definition for getProfile response
export type ZoraProfile = {
  id?: string;
  handle?: string;
  displayName?: string;
  avatar?: {
    small?: string;
    medium?: string;
    blurhash?: string;
  };
  creatorCoin?: {
    address?: string;
    name?: string;
    symbol?: string;
    marketCap?: string;
    marketCapDelta24h?: string;
    mediaContent?: {
      previewImage?: {
        small?: string;
        medium?: string;
        blurhash?: string;
      };
    };
  };
};

/**
 * Hook to fetch Zora profile data for a given address
 */
export function useZoraProfile(address: string | undefined) {
  return useQuery({
    queryKey: ["zora-profile", address?.toLowerCase()],
    queryFn: async () => {
      if (!address) return null;

      const response = await getProfile({ identifier: address });
      return response.data?.profile ?? null;
    },
    enabled: !!address,
    staleTime: 5 * 60 * 1000, // 5 minutes
    gcTime: 10 * 60 * 1000, // 10 minutes
  });
}
