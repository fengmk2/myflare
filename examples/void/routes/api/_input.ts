const maxBytes = 4096;

export async function readBody(request: Request, type: string) {
  const mediaType = request.headers.get('content-type')?.split(';', 1)[0].trim().toLowerCase();
  if (mediaType !== type) {
    return Response.json({ error: 'Expected ' + type }, { status: 415 });
  }
  const reader: ReadableStreamDefaultReader<Uint8Array> | undefined = request.body?.getReader();
  if (!reader) {
    return '';
  }
  const decoder = new TextDecoder();
  let bytes = 0;
  let text = '';
  while (true) {
    const { done, value } = await reader.read();
    if (done) {
      return text + decoder.decode();
    }
    bytes += value.byteLength;
    if (bytes > maxBytes) {
      await reader.cancel();
      return Response.json({ error: 'Body exceeds 4096 bytes' }, { status: 413 });
    }
    text += decoder.decode(value, { stream: true });
  }
}

export function validName(value: string | null | undefined): value is string {
  return !!value && Array.from(value).length <= 64 && !/\p{Cc}/u.test(value);
}
