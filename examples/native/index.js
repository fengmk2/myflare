// Both experiments use fixed inputs. Never evaluate visitor-supplied code.
const source = `export default {
  fetch() {
    return Response.json({ ok: true, message: "Hello from a Dynamic Worker", isolate: "myflare-example" });
  }
}`;

export default {
  async fetch(request, env) {
    const headers = { 'Access-Control-Allow-Origin': '*', 'Cache-Control': 'no-store' };
    const path = new URL(request.url).pathname;
    if (request.method !== 'GET') return new Response(null, { status: 405, headers });
    try {
      let result;
      if (path === '/api/services/worker-loader') {
        const worker = env.LOADER.get('myflare-example', () => ({
          compatibilityDate: '2026-01-01', mainModule: 'example.js',
          modules: { 'example.js': source }, globalOutbound: null,
        }));
        result = await worker.getEntrypoint().fetch('https://example.test/');
      } else if (path === '/api/services/python') {
        result = await env.PYTHON.fetch('https://example.test/');
      } else {
        return new Response('Not found', { status: 404, headers });
      }
      if (result.ok) return Response.json(await result.json(), { headers });
    } catch (error) {
      console.error(error);
    }
    return Response.json({ ok: false, error: 'Native example failed' }, { status: 502, headers });
  },
};
