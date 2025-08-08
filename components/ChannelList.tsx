'use client';

import { Channel } from '../lib/parseM3U';

type Props = {
  channels: Channel[];
  onSelect: (channel: Channel) => void;
  currentUrl: string;
};

export default function ChannelList({ channels, onSelect, currentUrl }: Props) {
  return (
    <div className="overflow-y-auto h-[70vh] p-2 bg-zinc-900 rounded-xl text-white w-[300px]">
      <h2 className="text-xl font-semibold mb-2">Canales</h2>
      <ul>
        {channels.map((channel, index) => (
          <li
            key={index}
            className={`p-2 rounded cursor-pointer hover:bg-zinc-700 ${
              channel.url === currentUrl ? 'bg-zinc-700' : ''
            }`}
            onClick={() => onSelect(channel)}
          >
            <div className="flex items-center gap-2">
              {channel.tvgLogo && (
                <img
                  src={channel.tvgLogo}
                  alt={channel.name}
                  className="w-8 h-6 object-contain"
                />
              )}
              <div>
                <p className="text-sm">{channel.name}</p>
                <p className="text-xs text-zinc-400">{channel.groupTitle}</p>
              </div>
            </div>
          </li>
        ))}
      </ul>
    </div>
  );
}