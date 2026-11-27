import { resolveConnectionProxyConfig } from "./connectionProxy.js";
import { proxyAwareFetch } from "open-sse/utils/proxyFetch.js";

// Discovery and credential probes must test the configured route, rather than
// silently succeeding over the direct interface when that route is broken.
export async function resolveProviderProxyOptions(providerSpecificData = {}) {
  const proxy = await resolveConnectionProxyConfig({
    ...providerSpecificData,
    proxyPoolId: providerSpecificData.proxyPoolId || providerSpecificData.connectionProxyPoolId,
  });
  if (proxy.source === "error") throw new Error("Unable to resolve connection proxy");
  const configured = Boolean(proxy.proxyPoolId || proxy.connectionProxyEnabled || proxy.vercelRelayUrl);
  return configured ? { ...proxy, strictProxy: true } : proxy;
}

export async function createProviderFetch(providerSpecificData = {}) {
  const proxyOptions = await resolveProviderProxyOptions(providerSpecificData);
  const fetchFn = (url, options) => fetchWithConnectionProxy(url, options, proxyOptions);
  fetchFn.proxyOptions = proxyOptions;
  return fetchFn;
}

export function fetchWithConnectionProxy(url, options = {}, effectiveProxy = null) {
  const fetchOptions = { ...options, signal: options.signal ?? AbortSignal.timeout(15_000) };
  if (effectiveProxy?.proxyPoolId || effectiveProxy?.connectionProxyEnabled || effectiveProxy?.vercelRelayUrl) {
    return proxyAwareFetch(url, fetchOptions, { ...effectiveProxy, strictProxy: true });
  }
  return globalThis.fetch(url, fetchOptions);
}
