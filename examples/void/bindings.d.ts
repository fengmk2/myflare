// The importer points this virtual module at Void's generated Worker bundle.
declare module 'myflare:worker' {
  const worker: ExportedHandler;
  export default worker;
}
