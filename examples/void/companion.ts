// This build setting goes to the Worker. Only its presence is sent to the browser.
function companionOrigin(value?: string) {
  if (!value) {
    return '';
  }
  const url = new URL(value);
  if (
    url.protocol !== 'https:' ||
    url.username ||
    url.password ||
    url.pathname !== '/' ||
    url.search ||
    url.hash
  ) {
    throw new Error('Expected a bare HTTPS native companion origin.');
  }
  return url.origin;
}

export const nativeOrigin = companionOrigin(process.env.MYFLARE_NATIVE_ORIGIN);
