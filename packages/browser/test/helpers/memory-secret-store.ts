import type { SecretStore } from "turno-core/secrets";

/** A secret store held in memory, for tests that never reach a real one or a stand-in command. */
export function memorySecretStore(): SecretStore {
  const items = new Map<string, string>();
  return {
    kind: "keychain",
    label: "memory (test)",
    get: async (s) => items.get(s),
    has: async (s) => items.has(s),
    set: async (s, v) => void items.set(s, v),
    remove: async (s) => items.delete(s),
  };
}
