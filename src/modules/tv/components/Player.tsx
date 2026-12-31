'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import Hls from 'hls.js';
import type { LoadPolicy } from 'hls.js';
import { mediaErrorDetail } from '../../../shared/playbackFormat';
import type { PlaybackType } from '../../../shared/playbackFormat';

type Props = {
  streamUrl: string;
  sourceType?: PlaybackType;
  inspectionUrl?: string;
  resumeAt?: number;
  onProgress?: (position: number, duration: number, completed: boolean) => void;
  onPlaybackStarted?: () => void;
};

function noRateLimitRetries(policy: LoadPolicy): LoadPolicy {
  const retry = policy.default.errorRetry;
  return { default: { ...policy.default, errorRetry: retry && {
    ...retry,
    shouldRetry: (config, count, timeout, response, allowed) =>
      response?.code !== 429 && response?.code !== 503 && (retry.shouldRetry?.(config, count, timeout, response, allowed) ?? allowed),
  } } };
}

export default function Player({ streamUrl, sourceType = 'unknown', inspectionUrl, resumeAt = 0, onProgress, onPlaybackStarted }: Props) {
  const videoRef = useRef<HTMLVideoElement>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [resumeWarning, setResumeWarning] = useState('');
  const [resolvedType, setResolvedType] = useState<PlaybackType>(sourceType);
  const [inspecting, setInspecting] = useState(sourceType === 'unknown' && !!inspectionUrl);
  const [diagnostics, setDiagnostics] = useState<string[]>([]);
  const pendingResume = useRef(resumeAt > 0);
  const lastProgress = useRef(0);
  const started = useRef(false);
  const progressCallback = useRef(onProgress);
  progressCallback.current = onProgress;
  const recordDiagnostic = useCallback((detail: string) => {
    setDiagnostics(previous => [...previous.slice(-19), detail]);
    console.warn('Diagnóstico de reproducción:', detail);
  }, []);

  useEffect(() => {
    if (resolvedType !== 'unknown' || !inspectionUrl) return;
    const controller = new AbortController();
    setInspecting(true);
    fetch(inspectionUrl, { signal: controller.signal, cache: 'no-store' }).then(async response => {
      const body: { type?: unknown; mime?: unknown; code?: unknown; upstreamStatus?: unknown } = await response.json();
      if (controller.signal.aborted) return;
      const code = typeof body.code === 'string' && /^[a-z_]{1,40}$/.test(body.code) ? body.code : 'unknown';
      const status = Number.isInteger(body.upstreamStatus) && Number(body.upstreamStatus) >= 100 && Number(body.upstreamStatus) <= 599 ? Number(body.upstreamStatus) : response.status;
      const mime = typeof body.mime === 'string' && /^[a-z0-9.+-]+\/[a-z0-9.+-]+$/.test(body.mime) ? body.mime : 'no identificado';
      if (response.ok && (body.type === 'hls' || body.type === 'file')) {
        recordDiagnostic(`Formato detectado: ${body.type}; MIME: ${mime}; HTTP: ${status}.`);
        setResolvedType(body.type);
      } else {
        recordDiagnostic(`Formato sin confirmar; código: ${code}; MIME: ${mime}; HTTP: ${status}.`);
      }
    }).catch(error => {
      if (controller.signal.aborted || (error instanceof Error && error.name === 'AbortError')) return;
      recordDiagnostic('No se pudo consultar el formato: error de conexión.');
    }).finally(() => { if (!controller.signal.aborted) setInspecting(false); });
    return () => controller.abort();
  }, [inspectionUrl, resolvedType, recordDiagnostic]);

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
    if (!video || !streamUrl || resolvedType === 'unknown') return;
    let cancelled = false;
    setLoading(true);
    setError('');
    const play = () => {
      video.play().catch(reason => {
        const name = reason instanceof Error ? reason.name : '';
        if (cancelled || name === 'AbortError') return;
        setLoading(false);
        if (name === 'NotAllowedError') setError('Pulsa reproducir para comenzar.');
        else if (!video.error) {
          recordDiagnostic(`Inicio de reproducción fallido: ${name === 'NotSupportedError' ? 'formato no admitido' : 'error de reproducción'}.`);
          setError(name === 'NotSupportedError' ? 'No se pudo abrir este formato en el navegador.' : 'No se pudo iniciar la reproducción.');
        }
      });
    };

    if (resolvedType === 'file') {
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
      const hls = new Hls({
        manifestLoadPolicy: noRateLimitRetries(Hls.DefaultConfig.manifestLoadPolicy),
        playlistLoadPolicy: noRateLimitRetries(Hls.DefaultConfig.playlistLoadPolicy),
        fragLoadPolicy: noRateLimitRetries(Hls.DefaultConfig.fragLoadPolicy),
        keyLoadPolicy: noRateLimitRetries(Hls.DefaultConfig.keyLoadPolicy),
      });
      hls.loadSource(streamUrl);
      hls.attachMedia(video);
      hls.on(Hls.Events.MANIFEST_PARSED, () => {
        play();
      });
      hls.on(Hls.Events.ERROR, (_event, data) => {
        if (cancelled || data.details === Hls.ErrorDetails.INTERNAL_ABORTED) return;
        const detail = Object.values(Hls.ErrorDetails).includes(data.details) ? data.details : 'unknown';
        const status = data.response?.code;
        recordDiagnostic(`HLS ${data.fatal ? 'fatal' : 'no fatal'}: ${detail}${Number.isInteger(status) && status! >= 100 && status! <= 599 ? `; HTTP ${status}` : ''}.`);
        if (data.fatal) {
          setLoading(false);
          setError(status === 403 ? 'El proveedor no permite acceder a este flujo.'
            : status === 404 || status === 410 ? 'El proveedor indica que este flujo no está disponible.'
              : status === 429 || status === 503 ? 'El proveedor limita o no puede atender la reproducción. Inténtalo más tarde.'
            : detail === Hls.ErrorDetails.MANIFEST_INCOMPATIBLE_CODECS_ERROR || detail === Hls.ErrorDetails.BUFFER_INCOMPATIBLE_CODECS_ERROR || detail === Hls.ErrorDetails.BUFFER_ADD_CODEC_ERROR
              ? 'El navegador no pudo configurar los códecs de este flujo HLS.'
              : /manifest|level|frag.*Load/i.test(detail) ? 'No se pudo cargar el manifiesto o un segmento HLS.'
                : 'No se pudo reproducir el flujo HLS.');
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
  }, [streamUrl, resolvedType, recordDiagnostic]);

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
        onPlaying={event => { started.current = true; setLoading(false); setError(''); onPlaybackStarted?.(); if (!pendingResume.current) report(event.currentTarget); }}
        onCanPlay={event => { setLoading(false); resume(event.currentTarget, true); }}
        onTimeUpdate={event => { if (!pendingResume.current && Date.now() - lastProgress.current >= 5000) report(event.currentTarget); }}
        onPause={event => { if (!pendingResume.current) report(event.currentTarget); }}
        onEnded={event => report(event.currentTarget, true)}
        onError={event => {
          const code = event.currentTarget.error?.code;
          if (!code || code === 1) return;
          setLoading(false);
          recordDiagnostic(mediaErrorDetail(code, event.currentTarget.error?.message));
          setError(code === 2 ? 'Error de red al cargar el vídeo.'
            : code === 3 ? 'El navegador no pudo decodificar el vídeo o el audio.'
              : 'No se pudo abrir el contenido; comprueba el formato y la conexión.');
        }}
      />
      {resolvedType === 'unknown' && <div className="player-format">
        <p>{inspecting ? 'Comprobando formato...' : 'Formato sin confirmar. Elige cómo intentar la reproducción:'}</p>
        <button type="button" onClick={() => { setInspecting(false); setResolvedType('file'); }}>Probar archivo</button>
        <button type="button" onClick={() => { setInspecting(false); setResolvedType('hls'); }}>Probar HLS</button>
      </div>}
      {resolvedType !== 'unknown' && loading && !error && <span className="player-message" role="status">Cargando vídeo...</span>}
      {error && <span className="player-message player-error" role="alert">{error}</span>}
      {resumeWarning && !error && <span className="player-message" role="status">{resumeWarning}</span>}
      {diagnostics.length > 0 && <details className="player-diagnostics"><summary>Detalles técnicos</summary><ul>{diagnostics.map((detail, index) => <li key={index}>{detail}</li>)}</ul></details>}
    </div>
  );
}