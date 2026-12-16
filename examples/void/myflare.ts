import { DurableObject } from 'cloudflare:workers';

export { default } from 'myflare:worker';
export * from 'myflare:worker';

export class FacetCounter extends DurableObject {
  fetch() {
    const db = this.ctx.storage.kv;
    const count = (db.get<number>('count') ?? 0) + 1;
    db.put('count', count);
    return Response.json({ count });
  }
}

export class FacetHost extends DurableObject {
  fetch(request: Request) {
    const child = this.ctx.facets.get('counter', () => ({
      class: this.ctx.exports.FacetCounter({ props: {} }),
    }));
    return child.fetch(request);
  }
}

declare global {
  namespace Cloudflare {
    interface GlobalProps {
      mainModule: { FacetHost: typeof FacetHost; FacetCounter: typeof FacetCounter };
      durableNamespaces: 'FacetHost';
    }
  }
}
