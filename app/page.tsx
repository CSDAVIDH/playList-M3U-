"use client";

import { useEffect, useState } from "react";
import { parseM3U, Channel } from "../lib/parseM3U";
import Player from "../components/Player";
import ChannelList from "../components/ChannelList";

export default function Home() {
  const [channels, setChannels] = useState<Channel[]>([]);
  const [currentChannel, setCurrentChannel] = useState<Channel | null>(null);

  useEffect(() => {
    async function loadM3U() {
      const res = await fetch(
        "https://raw.githubusercontent.com/helenfernanda/gratis/main/iptvlegal.m3u"
      );
      const text = await res.text();
      const parsed = parseM3U(text);
      setChannels(parsed);
      setCurrentChannel(parsed[0]);
    }

    loadM3U();
  }, []);

  return (
    <div className="min-h-screen bg-zinc-950 text-white p-4">
      <h1 className="text-3xl font-bold mb-6">IPTV Player Web (Estilo VLC)</h1>
      <div className="flex gap-4">
        <ChannelList
          channels={channels}
          onSelect={setCurrentChannel}
          currentUrl={currentChannel?.url || ""}
        />
        <div className="flex-1">
          {currentChannel ? (
            <>
              <h2 className="text-xl font-semibold mb-2">
                {currentChannel.name}
              </h2>
              <Player streamUrl={currentChannel.url} />
            </>
          ) : (
            <p>Cargando canal...</p>
          )}
        </div>
      </div>
    </div>
  );
}
