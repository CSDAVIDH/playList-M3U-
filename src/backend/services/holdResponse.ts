import 'server-only';

export function holdResponse(response: Response, signal: AbortSignal, release: () => void): Response {
  if (!response.body) { release(); return response; }
  const reader = response.body.getReader();
  let finished = false;
  const finish = () => {
    if (finished) return;
    finished = true;
    signal.removeEventListener('abort', abort);
    release();
  };
  const abort = () => { void reader.cancel().catch(() => console.error('No se pudo cancelar la respuesta multimedia.')).finally(finish); };
  const body = new ReadableStream<Uint8Array>({
    start() {
      if (signal.aborted) abort();
      else signal.addEventListener('abort', abort, { once: true });
    },
    async pull(output) {
      try {
        const result = await reader.read();
        if (result.done) { finish(); output.close(); }
        else output.enqueue(result.value);
      } catch (error) {
        finish();
        output.error(error);
      }
    },
    async cancel() {
      try { await reader.cancel(); } finally { finish(); }
    },
  }, { highWaterMark: 0 });
  return new Response(body, { status: response.status, statusText: response.statusText, headers: response.headers });
}
