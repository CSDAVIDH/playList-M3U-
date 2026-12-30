'use client';

import { useEffect, useRef, useState } from 'react';
import Hls from 'hls.js';

type Props = {
  streamUrl: string;
  sourceType?: 'hls' | 'file';
  resumeAt?: number;
  onProgress?: (position: number, duration: number, completed: boolean) => void;
};

export default function Player({ streamUrl, sourceType = 'hls', resumeAt = 0, onProgress }: Props) {
  const videoRef = useRef<HTMLVideoElement>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [resumeWarning, setResumeWarning] = useState('');
  const pendingResume = useRef(resumeAt > 0);
  const lastProgress = useRef(0);
  const started = useRef(false);
  const progressCallback = useRef(onProgress);
  progressCallback.current = onProgress;

  useEffect(() => {
    const video = videoRef.current;
    if (!video) return;
    started.current = false;
    const flush = () => {
      if (started.current && !pendingResume.current && Number.isFinite(video.currentTime)) {
        progressCallback.current?.(video.currentTime, Number.isFinite(video.duration) ? video.duration : 0, video.ended);
      }
    };
    window.addEventListener('pagehide', flush);
    return () => { window.removeEventListener('pagehide', flush); flush(); };
  }, [streamUrl]);

  useEffect(() => {
    const video = videoRef.current;
    if (!video || !streamUrl) return;
    let cancelled = false;
    setLoading(true);
    setError('');
    const play = () => {
      video.play().catch(reason => {
        const name = reason instanceof Error ? reason.name : '';
        if (cancelled || name === 'AbortError') return;
        setLoading(false);
        setError(name === 'NotAllowedError' ? 'Pulsa reproducir para comenzar.' : 'No se pudo iniciar la reproducción.');
      });
    };

    if (sourceType === 'file') {
      video.src = streamUrl;
      play();
      return () => {
        cancelled = true;
        video.pause();
        video.removeAttribute('src');
        video.load();
      };
    } else if (video.canPlayType('application/vnd.apple.mpegurl')) {
      video.src = streamUrl;
      play();
      return () => { cancelled = true; };
    } else if (Hls.isSupported()) {
      const hls = new Hls();
      hls.loadSource(streamUrl);
      hls.attachMedia(video);
      hls.on(Hls.Events.MANIFEST_PARSED, () => {
        play();
      });
      hls.on(Hls.Events.ERROR, (_event, data) => {
        if (data.fatal && !cancelled) {
          setLoading(false);
          setError('No se pudo cargar el vídeo.');
        }
      });

      return () => {
        cancelled = true;
        hls.destroy();
      };
    }
    setLoading(false);
    setError('El navegador no admite este formato.');
    return () => { cancelled = true; };
  }, [streamUrl, sourceType]);

  const resume = (video: HTMLVideoElement, finalAttempt: boolean) => {
    if (!pendingResume.current) return;
    if (!Number.isFinite(video.duration) || video.duration <= 0) {
      if (finalAttempt) {
        pendingResume.current = false;
        setResumeWarning('No se pudo continuar desde el punto guardado.');
      }
      return;
    }
    const target = Math.min(resumeAt, Math.max(0, video.duration - 1));
    const seekable = Array.from({ length: video.seekable.length }, (_, index) => index)
      .some(index => video.seekable.start(index) <= target && video.seekable.end(index) >= target);
    if (!seekable) {
      if (finalAttempt) {
        pendingResume.current = false;
        setResumeWarning('No se pudo continuar desde el punto guardado.');
      }
      return;
    }
    try {
      video.currentTime = target;
      pendingResume.current = false;
    } catch {
      pendingResume.current = false;
      setResumeWarning('No se pudo continuar desde el punto guardado.');
    }
  };
  const report = (video: HTMLVideoElement, completed = false) => {
    if (started.current && progressCallback.current && Number.isFinite(video.currentTime)) {
      progressCallback.current(video.currentTime, Number.isFinite(video.duration) ? video.duration : 0, completed);
      lastProgress.current = Date.now();
    }
  };

  return (
    <div className="player-container">
      <video
        ref={videoRef}
        controls
        autoPlay
        className="video-player"
        onLoadStart={() => setLoading(true)}
        onWaiting={() => setLoading(true)}
        onLoadedMetadata={event => resume(event.currentTarget, false)}
        onPlaying={event => { started.current = true; setLoading(false); setError(''); if (!pendingResume.current) report(event.currentTarget); }}
        onCanPlay={event => { setLoading(false); resume(event.currentTarget, true); }}
        onTimeUpdate={event => { if (!pendingResume.current && Date.now() - lastProgress.current >= 5000) report(event.currentTarget); }}
        onPause={event => { if (!pendingResume.current) report(event.currentTarget); }}
        onEnded={event => report(event.currentTarget, true)}
        onError={() => { setLoading(false); setError('No se pudo cargar el vídeo.'); }}
      />
      {loading && !error && <span className="player-message" role="status">Cargando vídeo...</span>}
      {error && <span className="player-message player-error" role="alert">{error}</span>}
      {resumeWarning && !error && <span className="player-message" role="status">{resumeWarning}</span>}
    </div>
  );
}