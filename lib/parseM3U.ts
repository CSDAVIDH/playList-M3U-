export type Channel = {
  name: string;
  url: string;
  tvgLogo?: string;
  groupTitle?: string;
};

export function parseM3U(content: string): Channel[] {
  const lines = content.split('\n');
  const channels: Channel[] = [];

  for (let i = 0; i < lines.length; i++) {
    if (lines[i].startsWith('#EXTINF')) {
      const info = lines[i];
      const url = lines[i + 1];
      const name = info.split(',').pop()?.trim() || 'Sin nombre';
      const logoMatch = info.match(/tvg-logo="(.*?)"/);
      const groupMatch = info.match(/group-title="(.*?)"/);

      channels.push({
        name,
        url,
        tvgLogo: logoMatch?.[1],
        groupTitle: groupMatch?.[1],
      });
    }
  }

  return channels;
}