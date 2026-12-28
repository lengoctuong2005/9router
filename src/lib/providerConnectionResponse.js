function maskProxyUrlCredentials(rawUrl) {
  if (typeof rawUrl !== "string" || !rawUrl.trim()) return rawUrl;
  try {
    const parsed = new URL(rawUrl);
    return `${parsed.protocol}//${parsed.hostname}${parsed.port ? `:${parsed.port}` : ""}`;
  } catch {
    return rawUrl;
  }
}

export function usesAwsCredentialForm(provider) {
  return provider === "bedrock" || provider === "bedrock-xai";
}

export function toProviderConnectionResponse(connection) {
  const { apiKey, accessToken, refreshToken, idToken, ...safe } = connection;

  if (!connection.providerSpecificData) {
    return safe;
  }

  const {
    sessionToken,
    opendesignControlKey,
    dpopJwk,
    mimoPassToken,
    copilotToken,
    zaiBusinessToken,
    zcodeJwtToken,
    cookie,
    ...rest
  } = connection.providerSpecificData;

  const providerSpecificData = { ...rest };
  if (typeof providerSpecificData.connectionProxyUrl === "string" && providerSpecificData.connectionProxyUrl) {
    providerSpecificData.connectionProxyUrl = maskProxyUrlCredentials(providerSpecificData.connectionProxyUrl);
  }

  return { ...safe, providerSpecificData };
}
