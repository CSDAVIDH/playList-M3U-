import { createHash } from 'node:crypto';

export async function fetchPlaylist(url: string, expectedSha256?: string): Promise<string> {
  const response = await fetch(url, {
    cache: 'no-store',
    redirect: 'error',
    signal: AbortSignal.timeout(15000),
    ...(expectedSha256 ? { headers: { 'Accept-Encoding': 'identity' } } : {}),
  });
  if (!response.ok || !response.body || (expectedSha256 && response.status !== 200)) throw new Error(`HTTP ${response.status}`);
  const reader = response.body.getReader();
  const decoder = new TextDecoder('utf-8', { fatal: !!expectedSha256 });
  const hash = expectedSha256 ? createHash('sha256') : undefined;
  let content = '';
  let size = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > 8 * 1024 * 1024) throw new Error('Lista demasiado grande');
      hash?.update(value);
      content += decoder.decode(value, { stream: true });
    }
    content += decoder.decode();
  } finally {
    await reader.cancel();
  }
  if (hash && hash.digest('hex') !== expectedSha256) throw new Error('La lista está incompleta o no coincide con la revisión configurada.');
  if (!content.trimStart().startsWith('#EXTM3U')) throw new Error('Lista M3U inválida');
  return content;
}
