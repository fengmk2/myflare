export default {
  fetch() {
    return Response.json({ ok: true, message: 'Hello from a Dynamic Worker', isolate: 'myflare-example' });
  },
};
