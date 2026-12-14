/**
 * Composer model menu — real provider/model presets.
 *
 * The menu used to be a decorative `setModel(...)` state plus hard-coded
 * multipliers; generation kept using `settings.modelId`. Each preset now
 * resolves to an entry that exists in the provider registry / vendored
 * models.dev catalog, so choosing a chip really changes the model sent to the
 * gateway on the next turn.
 *
 * Only provider + modelId are overwritten: the API key, gateway base URL and
 * any other settings the user configured stay intact.
 */
import { DEFAULT_MODEL_ID, DEFAULT_PROVIDER, type AppSettings } from "./settings.ts";

export interface ComposerModelPreset {
  label: string;
  provider: string;
  modelId: string;
  /** Display-only multiplier, retained from the existing menu. */
  hint: string;
}

export const COMPOSER_MODEL_PRESETS: readonly ComposerModelPreset[] = [
  { label: "Auto", provider: DEFAULT_PROVIDER, modelId: DEFAULT_MODEL_ID, hint: "deepseek-flash" },
  { label: "Max", provider: "deepseek", modelId: "deepseek-v4-pro", hint: "deepseek-v4-pro" },
  { label: "Hy4", provider: "openrouter", modelId: "tencent/hy4", hint: "tencent/hy4" },
  { label: "Hy4 flash", provider: "openrouter", modelId: "tencent/hy4-flash", hint: "tencent/hy4-flash" },
];

export function findComposerModelPreset(label: string): ComposerModelPreset | undefined {
  return COMPOSER_MODEL_PRESETS.find((preset) => preset.label === label);
}

/** Apply a Composer menu label to settings. Unknown labels are a no-op. */
export function applyComposerModelPreset(settings: AppSettings, label: string): AppSettings | undefined {
  const preset = findComposerModelPreset(label);
  if (!preset) return undefined;
  return { ...settings, provider: preset.provider, modelId: preset.modelId };
}

/** Menu label for the currently active settings; catalog picks show their id. */
export function composerModelLabel(settings: Pick<AppSettings, "provider" | "modelId">): string {
  const match = COMPOSER_MODEL_PRESETS.find(
    (preset) => preset.provider === settings.provider && preset.modelId === settings.modelId,
  );
  return match?.label ?? settings.modelId;
}

/**
 * Chip text: the preset tier *and* the model it resolves to ("Auto · DeepSeek
 * V4 Flash"), so the button never hides which model the next turn uses. For a
 * catalog pick the tier is the model itself, hence just the name.
 */
export function composerModelChipLabel(
  settings: Pick<AppSettings, "provider" | "modelId">,
  modelName?: string,
): string {
  const name = (modelName ?? "").trim() || settings.modelId;
  const preset = COMPOSER_MODEL_PRESETS.find(
    (candidate) => candidate.provider === settings.provider && candidate.modelId === settings.modelId,
  );
  if (!preset) return name;
  return name && name !== preset.label ? `${preset.label} · ${name}` : preset.label;
}
