/**
 * Provider registry (blueprint Phase 6).
 *
 * Hard rules:
 *   - ONLY import concrete provider factories from `@earendil-works/pi-ai/providers/*`.
 *     Never import `providers/all`: it eagerly pulls every provider (and its SDKs)
 *     into the browser bundle and defeats tree-shaking.
 *   - Providers are registered into a `MutableModels` collection via
 *     `createModels()` + `models.setProvider(...)`.
 *   - Toggling a provider off in settings removes it from the live collection
 *     (`deleteProvider`) with no rebuild and no new bundle; toggling back on
 *     re-runs the (cheap, static) factory.
 *
 * ESM-only: this module has no CommonJS interop and no `require()`.
 */

import { createModels } from "@earendil-works/pi-ai/models";
import type { MutableModels, Provider } from "@earendil-works/pi-ai/models";
import type { Model } from "@earendil-works/pi-ai/compat";

import { anthropicProvider } from "@earendil-works/pi-ai/providers/anthropic";
import { openaiProvider } from "@earendil-works/pi-ai/providers/openai";
import { googleProvider } from "@earendil-works/pi-ai/providers/google";
import { openrouterProvider } from "@earendil-works/pi-ai/providers/openrouter";
import { deepseekProvider } from "@earendil-works/pi-ai/providers/deepseek";

/**
 * Factory signatures are narrowed to `Provider` (the `Api` default) because the
 * concrete factories return `Provider<"anthropic-messages">` etc, whose generic
 * brand is not assignable to the unparameterised collection slot.
 */
export type ProviderFactory = () => Provider;

export interface ProviderFactoryEntry {
  id: string;
  /** Human label for the settings/model panel. */
  label: string;
  factory: ProviderFactory;
}

export interface ProviderStatus {
  id: string;
  label: string;
  enabled: boolean;
  modelCount: number;
}

export interface ProviderRegistryOptions {
  /** Provider ids to enable initially. Defaults to every factory below. */
  enabled?: string[];
  /** Injectable collection (tests / restored state). */
  models?: MutableModels;
  /** Injectable factory table (tests). */
  factories?: Record<string, ProviderFactoryEntry>;
}

export type RegistryListener = (status: ProviderStatus[]) => void;

/**
 * The only providers this build exposes. Each entry is a subpath import so the
 * bundler can drop providers that are never toggled on.
 */
export const PROVIDER_FACTORIES: Record<string, ProviderFactoryEntry> = {
  anthropic: {
    id: "anthropic",
    label: "Anthropic",
    factory: anthropicProvider as unknown as ProviderFactory,
  },
  openai: {
    id: "openai",
    label: "OpenAI",
    factory: openaiProvider as unknown as ProviderFactory,
  },
  google: {
    id: "google",
    label: "Google",
    factory: googleProvider as unknown as ProviderFactory,
  },
  openrouter: {
    id: "openrouter",
    label: "OpenRouter",
    factory: openrouterProvider as unknown as ProviderFactory,
  },
  deepseek: {
    id: "deepseek",
    label: "DeepSeek",
    factory: deepseekProvider as unknown as ProviderFactory,
  },
};

export const DEFAULT_ENABLED_PROVIDERS: readonly string[] = Object.keys(PROVIDER_FACTORIES);

export class ProviderRegistry {
  readonly models: MutableModels;
  private readonly factories: Record<string, ProviderFactoryEntry>;
  private readonly enabled = new Set<string>();
  private readonly listeners = new Set<RegistryListener>();

  constructor(options: ProviderRegistryOptions = {}) {
    this.models = options.models ?? createModels();
    this.factories = options.factories ?? PROVIDER_FACTORIES;
    this.setEnabledIds(options.enabled ?? DEFAULT_ENABLED_PROVIDERS);
  }

  /** Ids that have a factory in this build (enabled or not). */
  get knownIds(): string[] {
    return Object.keys(this.factories);
  }

  get enabledIds(): string[] {
    return [...this.enabled];
  }

  hasFactory(id: string): boolean {
    return Object.prototype.hasOwnProperty.call(this.factories, id);
  }

  isEnabled(id: string): boolean {
    return this.enabled.has(id);
  }

  /**
   * Toggle a provider. Returns true when the state changed. Unknown ids are a
   * no-op (false) rather than a throw: settings may carry ids from a newer build.
   */
  setEnabled(id: string, on: boolean): boolean {
    if (!this.hasFactory(id)) return false;
    if (on) {
      if (this.enabled.has(id)) return false;
      this.enabled.add(id);
      if (!this.models.getProvider(id)) {
        this.models.setProvider(this.factories[id].factory());
      }
    } else {
      if (!this.enabled.has(id)) return false;
      this.enabled.delete(id);
      this.models.deleteProvider(id);
    }
    this.notify();
    return true;
  }

  /** Replace the enabled set in one pass (settings apply). */
  setEnabledIds(ids: readonly string[]): void {
    const next = new Set<string>();
    for (const id of ids) {
      if (!this.hasFactory(id)) continue;
      next.add(id);
      if (!this.models.getProvider(id)) {
        this.models.setProvider(this.factories[id].factory());
      }
    }
    for (const id of [...this.enabled]) {
      if (!next.has(id)) {
        this.models.deleteProvider(id);
      }
    }
    this.enabled.clear();
    for (const id of next) this.enabled.add(id);
    this.notify();
  }

  /** Live status for the settings/model panel. */
  status(): ProviderStatus[] {
    return this.knownIds.map((id) => {
      const provider = this.models.getProvider(id);
      return {
        id,
        label: this.factories[id].label,
        enabled: this.enabled.has(id),
        modelCount: provider ? safeModelCount(provider) : 0,
      };
    });
  }

  getModels(provider?: string): readonly Model<any>[] {
    return this.models.getModels(provider);
  }

  getModel(provider: string, id: string): Model<any> | undefined {
    return this.models.getModel(provider, id);
  }

  /** Flat list across enabled providers, for a model picker. */
  listModels(): Array<{ provider: string; id: string; name: string; contextWindow: number; maxTokens: number }> {
    return this.getModels().map((model) => ({
      provider: String((model as { provider?: string }).provider ?? ""),
      id: model.id,
      name: (model as { name?: string }).name ?? model.id,
      contextWindow: (model as { contextWindow?: number }).contextWindow ?? 0,
      maxTokens: (model as { maxTokens?: number }).maxTokens ?? 0,
    }));
  }

  subscribe(listener: RegistryListener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private notify(): void {
    const status = this.status();
    for (const listener of this.listeners) {
      try {
        listener(status);
      } catch {
        // Panel listeners must never break settings application.
      }
    }
  }
}

function safeModelCount(provider: Provider): number {
  try {
    return provider.getModels().length;
  } catch {
    return 0;
  }
}

export function createProviderRegistry(options: ProviderRegistryOptions = {}): ProviderRegistry {
  return new ProviderRegistry(options);
}