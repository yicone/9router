// Engine callers receive resolved settings from account selection. A raw pool
// without a resolved URL must fail closed instead of opening a direct socket.
export function getCredentialProxyOptions(credentials) {
  const data = credentials?.providerSpecificData || {};
  const pool = data.connectionProxyPoolId || data.proxyPoolId;
  const proxyPoolId = pool === "__none__" ? null : pool;
  if (!data.connectionProxyEnabled && !proxyPoolId && !data.vercelRelayUrl) return null;
  return {
    connectionProxyEnabled: data.connectionProxyEnabled === true,
    connectionProxyUrl: data.connectionProxyUrl || "",
    connectionNoProxy: data.connectionNoProxy || "",
    vercelRelayUrl: data.vercelRelayUrl || "",
    proxyPoolId,
    strictProxy: true,
  };
}
