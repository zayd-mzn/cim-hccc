/** Provider registry — backs the `discover_providers` MCP tool. */

export interface ProviderProfile {
  providerId: string;
  /** Human-friendly name, e.g. "Data Provider". */
  name: string;
  /** What it sells, e.g. ["dataset", "translation"]. */
  capabilities: string[];
  /** Advertised starting price in credits; the offer has the actual price. */
  basePrice: number;
  /** HTS token the provider prices in. */
  tokenId: string;
}

export class ProviderRegistry {
  private readonly providers = new Map<string, ProviderProfile>();

  register(profile: ProviderProfile): void {
    this.providers.set(profile.providerId, profile);
  }

  get(providerId: string): ProviderProfile | undefined {
    return this.providers.get(providerId);
  }

  all(): ProviderProfile[] {
    return [...this.providers.values()];
  }

  /** Providers advertising a given capability (case-insensitive). */
  findByCapability(capability: string): ProviderProfile[] {
    const needle = capability.trim().toLowerCase();
    return this.all().filter((p) => p.capabilities.some((c) => c.toLowerCase() === needle));
  }
}
