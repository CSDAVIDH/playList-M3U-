import 'server-only';

export async function readRequestBody(request: Request, limit: number): Promise<string> {
  if (Number(request.headers.get('content-length') || 0) > limit || !request.body) throw new Error('Solicitud demasiado grande o vacía.');
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let length = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    length += value.length;
    if (length > limit) {
      await reader.cancel();
      throw new Error('Solicitud demasiado grande.');
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString('utf8');
}
