export type PlaybackType = 'hls' | 'file' | 'unknown';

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
