// Hermes reproduction, ACM-1060 comment 01a234af-f533-7356-90e6-768661dd1c21.
const s = vi.hoisted(() => ({ connect: vi.fn(), request: vi.fn() }));
vi.mock('dns', () => ({ Resolver: class { setServers() {} resolve4(_host, cb) { cb(null, ['127.0.0.1']); } } }));
vi.mock('net', () => ({ default: { Socket: class { connect(...args) { s.connect(...args.slice(0, 2)); args[2](); } on() {} } } }));
vi.mock('https', () => ({ default: { request: (...args) => { s.request(...args); throw new Error('synthetic direct socket blocked'); } } }));
it('strict unresolved pool must refuse before MITM DNS bypass opens direct socket', async () => {
 for (const key of ['HTTP_PROXY','HTTPS_PROXY','ALL_PROXY','NO_PROXY','http_proxy','https_proxy','all_proxy','no_proxy']) vi.stubEnv(key, '');
 const { proxyAwareFetch } = await import('open-sse/utils/proxyFetch.js');
 await expect(proxyAwareFetch('https://cloudcode-pa.googleapis.com/v1internal:fetchAvailableModels', {}, {proxyPoolId:'missing',strictProxy:true})).rejects.toThrow(/Proxy required/);
 expect(s.connect).not.toHaveBeenCalled();
 vi.unstubAllEnvs();
});
