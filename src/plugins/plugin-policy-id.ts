import { normalizeOptionalLowercaseString } from "@openclaw/normalization-core/string-coerce";

export function normalizePluginPolicyId(id: string): string {
  return normalizeOptionalLowercaseString(id) ?? "";
}

const BUILT_IN_PLUGIN_ALIAS_LOOKUP = new Map<string, string>([
  ["google-gemini-cli", "google"],
  ["minimax-portal", "minimax"],
  ["minimax-portal-auth", "minimax"],
]);

export function normalizePluginId(id: string): string {
  const normalized = normalizePluginPolicyId(id);
  return BUILT_IN_PLUGIN_ALIAS_LOOKUP.get(normalized) ?? normalized;
}
