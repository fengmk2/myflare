import { defineHandler } from 'void';

// This demo only echoes the method. Even PUT, PATCH and DELETE leave no stored state.
const echoMethod = defineHandler((c) => ({ method: c.req.method }));
export const GET = echoMethod;
export const PUT = echoMethod;
export const PATCH = echoMethod;
export const DELETE = echoMethod;

// Void also handles HEAD for any route that exports GET.
const allowed = 'GET, HEAD, PUT, PATCH, DELETE, OPTIONS';
export const OPTIONS = defineHandler(
  () =>
    new Response(null, {
      status: 204,
      headers: { Allow: allowed, 'Access-Control-Allow-Methods': allowed },
    }),
);
