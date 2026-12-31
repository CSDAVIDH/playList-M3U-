export type PlaybackType = 'hls' | 'file' | 'unknown';

export function mediaErrorDetail(code: number, message?: string): string {
  const known = ['DEMUXER_ERROR_COULD_NOT_OPEN', 'DEMUXER_ERROR_NO_SUPPORTED_STREAMS', 'PIPELINE_ERROR_DECODE'];
  const reason = known.find(value => message?.includes(value));
  return `HTMLMediaElement: MediaError ${code}${reason ? `; ${reason}` : ''}.`;
}

export function playbackType(options: { declared?: string; mime?: string; url?: string }): PlaybackType {
  const declared = options.declared?.toLowerCase();
  if (declared === 'hls') return 'hls';
  if (declared && ['file', 'mp4', 'mov', 'webm'].includes(declared)) return 'file';
  const mime = options.mime?.split(';')[0].trim().toLowerCase();
  if (mime && ['application/vnd.apple.mpegurl', 'application/x-mpegurl', 'audio/mpegurl', 'audio/x-mpegurl'].includes(mime)) return 'hls';
  if (mime && /^(video\/(mp4|webm|quicktime|mp2t|ogg)|audio\/(mpeg|aac|mp4|ogg|webm|opus|wav|x-wav|flac))$/.test(mime)) return 'file';
  if (mime && mime !== 'application/octet-stream') return 'unknown';
  let path: string;
  try { path = new URL(options.url || '').pathname.toLowerCase(); }
  catch { return 'unknown'; }
  if (path.endsWith('.m3u8')) return 'hls';
  if (/\.(mp4|m4v|mov|webm|mp3|aac|ogg|oga|ogv|m4a|opus|wav|flac|ts)$/.test(path)) return 'file';
  return 'unknown';
}

export function samplePlaybackType(body: Uint8Array, mime?: string): PlaybackType {
  const text = new TextDecoder().decode(body.subarray(0, 64)).replace(/^\uFEFF/, '').trimStart();
  if (/^<(?:!doctype|html)/i.test(text)) return 'unknown';
  if (text.startsWith('#EXTM3U')) return 'hls';
  if (body.length >= 12 && new TextDecoder().decode(body.subarray(4, 8)) === 'ftyp') return 'file';
  if (body.length >= 4 && body[0] === 0x1a && body[1] === 0x45 && body[2] === 0xdf && body[3] === 0xa3) return 'file';
  if (body.length >= 376 && body[0] === 0x47 && body[188] === 0x47) return 'file';
  if (text.startsWith('ID3')) return 'file';
  return playbackType({ mime });
}
