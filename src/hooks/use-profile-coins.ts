import { useQuery } from "@tanstack/react-query";
import { getProfileCoins } from "@zoralabs/coins-sdk";

// Browser calls to the Zora SDK are keyless by design: no Zora key reaches the
// client bundle (see src/lib/zora-server-key.ts).

/**
 * Hook to fetch coins created by a user
 */
export function useProfileCoins(address: string | undefined, count = 20) {
  return useQuery({
    queryKey: ["profile-coins", address?.toLowerCase(), count],
    queryFn: async () => {
      if (!address) return null;

      const response = await getProfileCoins({
        identifier: address.toLowerCase(),
        count,
      });

      return response.data?.profile?.createdCoins ?? null;
    },
    enabled: !!address,
    staleTime: 5 * 60 * 1000, // 5 minutes
    gcTime: 10 * 60 * 1000, // 10 minutes
  });
}
