export const STATELESS_EXCHANGE_PROVIDERS = new Set(["cline", "clinepass"]);

export function isOwnOAuthCallback(provider, expectedState, state) {
  return state ? state === expectedState : STATELESS_EXCHANGE_PROVIDERS.has(provider);
}
