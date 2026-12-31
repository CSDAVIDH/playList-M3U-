type SourceKind = 'tv' | 'radio' | 'vod';
type SourceDefinition = {
  id: string;
  name: string;
  url: string | null;
  kind: SourceKind;
  country: string | null;
  language: string | null;
  category: string;
  provider: string;
  enabledByDefault: boolean;
  authorized?: boolean;
  compatibility: 'existente' | 'sin verificar' | 'exclusiva de DangoPlayer';
  scope: 'live' | 'vod' | 'special';
};

export const sourceRegistry = [
  { id: 'original', name: 'Lista original', url: 'https://raw.githubusercontent.com/helenfernanda/gratis/main/iptvlegal.m3u', kind: 'tv', country: null, language: null, category: 'General', provider: 'Lista original', enabledByDefault: true, compatibility: 'existente', scope: 'live' },
  { id: 'international', name: 'Internacional', url: 'https://iptv-org.github.io/iptv/index.m3u', kind: 'tv', country: null, language: null, category: 'General', provider: 'IPTV-org', enabledByDefault: true, compatibility: 'existente', scope: 'live' },
  { id: 'spain', name: 'España', url: 'https://iptv-org.github.io/iptv/countries/es.m3u', kind: 'tv', country: 'ES', language: null, category: 'General', provider: 'IPTV-org', enabledByDefault: true, compatibility: 'existente', scope: 'live' },
  { id: 'brazil', name: 'Brasil', url: 'https://raw.githubusercontent.com/Free-TV/IPTV/master/playlists/playlist_brazil.m3u8', kind: 'tv', country: 'BR', language: null, category: 'General', provider: 'Free-TV', enabledByDefault: true, compatibility: 'existente', scope: 'live' },
  { id: 'manual', name: 'Canales añadidos', url: null, kind: 'tv', country: null, language: null, category: 'General', provider: 'M3UA', enabledByDefault: true, compatibility: 'existente', scope: 'live' },
  { id: 'telechancho', name: 'Telechancho Infinity', url: 'https://telechancho.github.io/telechancho-iptv/telechancho-infinity.m3u', kind: 'tv', country: null, language: null, category: 'General', provider: 'Telechancho', enabledByDefault: false, compatibility: 'sin verificar', scope: 'live' },
  { id: 'm3ucl-ar', name: 'M3U.CL Argentina', url: 'https://www.m3u.cl/lista/AR.m3u', kind: 'tv', country: 'AR', language: null, category: 'General', provider: 'M3U.CL', enabledByDefault: false, compatibility: 'sin verificar', scope: 'live' },
  { id: 'm3ucl-bo', name: 'M3U.CL Bolivia', url: 'https://www.m3u.cl/lista/BO.m3u', kind: 'tv', country: 'BO', language: null, category: 'General', provider: 'M3U.CL', enabledByDefault: false, compatibility: 'sin verificar', scope: 'live' },
  { id: 'm3ucl-br', name: 'M3U.CL Brasil', url: 'https://www.m3u.cl/lista/BR.m3u', kind: 'tv', country: 'BR', language: null, category: 'General', provider: 'M3U.CL', enabledByDefault: false, compatibility: 'sin verificar', scope: 'live' },
  { id: 'm3ucl-cl', name: 'M3U.CL Chile', url: 'https://www.m3u.cl/lista/CL.m3u', kind: 'tv', country: 'CL', language: null, category: 'General', provider: 'M3U.CL', enabledByDefault: false, compatibility: 'sin verificar', scope: 'live' },
  { id: 'm3ucl-co', name: 'M3U.CL Colombia', url: 'https://www.m3u.cl/lista/CO.m3u', kind: 'tv', country: 'CO', language: null, category: 'General', provider: 'M3U.CL', enabledByDefault: false, compatibility: 'sin verificar', scope: 'live' },
  { id: 'm3ucl-ec', name: 'M3U.CL Ecuador', url: 'https://www.m3u.cl/lista/EC.m3u', kind: 'tv', country: 'EC', language: null, category: 'General', provider: 'M3U.CL', enabledByDefault: false, compatibility: 'sin verificar', scope: 'live' },
  { id: 'm3ucl-es', name: 'M3U.CL España', url: 'https://www.m3u.cl/lista/ES.m3u', kind: 'tv', country: 'ES', language: null, category: 'General', provider: 'M3U.CL', enabledByDefault: false, compatibility: 'sin verificar', scope: 'live' },
  { id: 'm3ucl-mx', name: 'M3U.CL México', url: 'https://www.m3u.cl/lista/MX.m3u', kind: 'tv', country: 'MX', language: null, category: 'General', provider: 'M3U.CL', enabledByDefault: false, compatibility: 'sin verificar', scope: 'live' },
  { id: 'm3ucl-py', name: 'M3U.CL Paraguay', url: 'https://www.m3u.cl/lista/PY.m3u', kind: 'tv', country: 'PY', language: null, category: 'General', provider: 'M3U.CL', enabledByDefault: false, compatibility: 'sin verificar', scope: 'live' },
  { id: 'm3ucl-pe', name: 'M3U.CL Perú', url: 'https://www.m3u.cl/lista/PE.m3u', kind: 'tv', country: 'PE', language: null, category: 'General', provider: 'M3U.CL', enabledByDefault: false, compatibility: 'sin verificar', scope: 'live' },
  { id: 'm3ucl-do', name: 'M3U.CL República Dominicana', url: 'https://www.m3u.cl/lista/DO.m3u', kind: 'tv', country: 'DO', language: null, category: 'General', provider: 'M3U.CL', enabledByDefault: false, compatibility: 'sin verificar', scope: 'live' },
  { id: 'm3ucl-ve', name: 'M3U.CL Venezuela', url: 'https://www.m3u.cl/lista/VE.m3u', kind: 'tv', country: 'VE', language: null, category: 'General', provider: 'M3U.CL', enabledByDefault: false, compatibility: 'sin verificar', scope: 'live' },
  { id: 'm3ucl-music', name: 'M3U.CL Música', url: 'https://www.m3u.cl/lista/musica.m3u', kind: 'tv', country: null, language: null, category: 'Música', provider: 'M3U.CL', enabledByDefault: false, compatibility: 'sin verificar', scope: 'live' },
  { id: 'm3ucl-religion', name: 'M3U.CL Religiosos', url: 'https://www.m3u.cl/lista/religiosos.m3u', kind: 'tv', country: null, language: null, category: 'Religiosos', provider: 'M3U.CL', enabledByDefault: false, compatibility: 'sin verificar', scope: 'live' },
  { id: 'm3ucl-total', name: 'M3U.CL Total', url: 'https://www.m3u.cl/lista/total.m3u', kind: 'tv', country: null, language: null, category: 'General', provider: 'M3U.CL', enabledByDefault: false, compatibility: 'sin verificar', scope: 'live' },
  { id: 'iptvorg-spa', name: 'IPTV-ORG Español', url: 'https://iptv-org.github.io/iptv/languages/spa.m3u', kind: 'tv', country: null, language: 'es', category: 'General', provider: 'IPTV-org', enabledByDefault: false, compatibility: 'sin verificar', scope: 'live' },
  { id: 'tdt-tv', name: 'TDTChannels TV', url: 'https://www.tdtchannels.com/lists/tv.m3u8', kind: 'tv', country: 'ES', language: null, category: 'General', provider: 'TDTChannels', enabledByDefault: false, compatibility: 'sin verificar', scope: 'live' },
  { id: 'tdt-tv-mpd', name: 'TDTChannels TV con MPD', url: 'https://www.tdtchannels.com/lists/tv_mpd.m3u8', kind: 'tv', country: 'ES', language: null, category: 'TV y MPD', provider: 'TDTChannels', enabledByDefault: false, compatibility: 'sin verificar', scope: 'live' },
  { id: 'tdt-radio', name: 'TDTChannels Radio', url: 'https://www.tdtchannels.com/lists/radio.m3u8', kind: 'radio', country: 'ES', language: null, category: 'Radio', provider: 'TDTChannels', enabledByDefault: false, compatibility: 'sin verificar', scope: 'live' },
  { id: 'tdt-tvradio', name: 'TDTChannels TV y Radio', url: 'https://www.tdtchannels.com/lists/tvradio.m3u8', kind: 'tv', country: 'ES', language: null, category: 'TV y radio', provider: 'TDTChannels', enabledByDefault: false, compatibility: 'sin verificar', scope: 'live' },
  { id: 'tdt-tvradio-mpd', name: 'TDTChannels TV y Radio con MPD', url: 'https://www.tdtchannels.com/lists/tvradio_mpd.m3u8', kind: 'tv', country: 'ES', language: null, category: 'TV, radio y MPD', provider: 'TDTChannels', enabledByDefault: false, compatibility: 'sin verificar', scope: 'live' },
  { id: 'cinema', name: 'Cinema.m3u', url: null, kind: 'vod', country: null, language: null, category: 'Películas y series', provider: 'Cinema', enabledByDefault: true, authorized: true, compatibility: 'existente', scope: 'vod' },
  { id: 'raiseryt', name: 'RaiserYT', url: null, kind: 'vod', country: null, language: null, category: 'Películas y series', provider: 'RaiserYT', enabledByDefault: true, authorized: true, compatibility: 'sin verificar', scope: 'vod' },
  { id: 'dibujos', name: 'Dibujos animados', url: 'https://mametchikitty.github.io/Listas-IPTV/dibujos-animados.m3u', kind: 'vod', country: null, language: null, category: 'Animación', provider: 'Mametchi Kitty', enabledByDefault: false, compatibility: 'sin verificar', scope: 'vod' },
  { id: 'ghibli', name: 'Studio Ghibli Latino', url: 'https://mametchikitty.github.io/Listas-IPTV/studio-ghibli-latino.m3u', kind: 'vod', country: null, language: null, category: 'Animación', provider: 'Mametchi Kitty', enabledByDefault: false, compatibility: 'sin verificar', scope: 'vod' },
  { id: 'mario', name: 'Super Mario Bros. La película', url: 'https://mametchikitty.github.io/Listas-IPTV/super-mario-bros-la-pelicula.m3u', kind: 'vod', country: null, language: null, category: 'Películas', provider: 'Mametchi Kitty', enabledByDefault: false, compatibility: 'sin verificar', scope: 'vod' },
  { id: 'animal-crossing', name: 'Animal Crossing La película', url: 'https://mametchikitty.github.io/Listas-IPTV/animal-crossing.m3u', kind: 'vod', country: null, language: null, category: 'Películas', provider: 'Mametchi Kitty', enabledByDefault: false, compatibility: 'sin verificar', scope: 'vod' },
  { id: 'jefe', name: 'Un jefe en pañales', url: 'https://mametchikitty.github.io/Listas-IPTV/jefe-en-pañales.m3u', kind: 'vod', country: null, language: null, category: 'Películas', provider: 'Mametchi Kitty', enabledByDefault: false, compatibility: 'sin verificar', scope: 'vod' },
  { id: 'free-codecs', name: 'Free-Codecs Movies', url: 'https://www.free-codecs.com/tv/movies.m3u', kind: 'vod', country: 'Internacional', language: null, category: 'Películas', provider: 'Free-Codecs', enabledByDefault: false, compatibility: 'sin verificar', scope: 'vod' },
  { id: 'passion-wii', name: 'Passion Wii Streaming', url: 'http://gluvu.atspace.cc/Passion%20Wii%20Streaming', kind: 'tv', country: null, language: null, category: 'Especial', provider: 'Passion Wii', enabledByDefault: false, compatibility: 'exclusiva de DangoPlayer', scope: 'special' },
  { id: 'passion-kids', name: 'Passion Wii Streaming Zona Kids', url: 'http://gluvu.atspace.cc/Zona%20Kids', kind: 'tv', country: null, language: null, category: 'Infantil', provider: 'Passion Wii', enabledByDefault: false, compatibility: 'exclusiva de DangoPlayer', scope: 'special' },
] as const satisfies readonly SourceDefinition[];

type LiveSource = Extract<typeof sourceRegistry[number], { scope: 'live' }>;
export type TvSourceId = LiveSource['id'];
export const tvSources = sourceRegistry.filter((source): source is LiveSource => source.scope === 'live');

export function isTvSourceId(value: string): value is TvSourceId {
  return tvSources.some(source => source.id === value);
}
