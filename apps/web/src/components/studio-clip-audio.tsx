'use client';

import { useRef } from 'react';
import { Volume2, VolumeX } from 'lucide-react';
import type { Spec } from '@/lib/studio-clip-farm';
import type { VideoSource } from '@/lib/studio-video';

export type ClipAudio = { volume?: number; fade_in?: number; fade_out?: number };

/** The same linear ramp and trim limits as the audio filters on export. */
export function previewVolume(spec: Spec, time: number): number {
  const { start, end, audio } = spec;
  if (!audio) return 1;
  const limit = (end - start) / 2;
  const fadeIn = Math.min(audio.fade_in ?? 0, limit);
  const fadeOut = Math.min(audio.fade_out ?? 0, limit);
  const gain = Math.min(1, fadeIn ? (time - start) / fadeIn : 1, fadeOut ? (end - time) / fadeOut : 1);
  return Math.max(0, gain) * (audio.volume ?? 1);
}

type Props = {
  source: VideoSource;
  spec: Spec;
  change: (s: Spec) => void;
  proxy: boolean;
  makeProxy: () => void;
  locked: boolean;
};

export function ClipAudioPanel({ source, spec, change, proxy, makeProxy, locked }: Props) {
  const lastVolume = useRef(1);
  if (!source.has_audio) {
    return (
      <>
        <h3>Silent recording</h3>
        <p>This recording has no audio track. Your clip will be silent.</p>
      </>
    );
  }

  const volume = spec.audio?.volume ?? 1;
  const percent = Math.round(volume * 100);
  const duration = spec.end - spec.start;
  const maxFade = Math.min(3, duration / 2);
  const fadeIn = Math.min(spec.audio?.fade_in ?? 0, maxFade);
  const fadeOut = Math.min(spec.audio?.fade_out ?? 0, maxFade);
  const tracks = source.audio_tracks ?? [];
  const track = spec.audio_track + 1;
  const adjusted = volume !== 1 || fadeIn > 0 || fadeOut > 0;
  function update(patch: ClipAudio) {
    if (patch.volume === 0 && volume > 0) lastVolume.current = volume;
    change({ ...spec, audio: { ...spec.audio, ...patch } });
  }
  const y = 42 - volume * 36;
  const outline = `M0,42 L${(fadeIn / duration) * 240},${y} L${(1 - fadeOut / duration) * 240},${y} L240,42`;

  return (
    <>
      <div className="cf-row cf-between">
        <h3>Clip audio</h3>
        <button disabled={locked || !adjusted} onClick={() => change({ ...spec, audio: undefined })}>
          Reset audio
        </button>
      </div>
      {tracks.length > 1 && (
        <>
          <label>
            Clip audio track
            <select
              aria-label="Clip audio track"
              value={spec.audio_track}
              disabled={locked}
              onChange={(e) => change({ ...spec, audio_track: Number(e.target.value) })}
            >
              {tracks.map((item) => (
                <option key={item.index} value={item.index}>
                  Track {item.index + 1} {item.title}
                </option>
              ))}
            </select>
          </label>
          <small>Changing tracks keeps the captions and highlights from the scan.</small>
        </>
      )}
      {proxy ? (
        <small>Playing track {track}. Export uses the same track from the original recording.</small>
      ) : tracks.length > 1 ? (
        <>
          <small>The browser may play a different track. Export uses track {track}.</small>
          <button className="cf-wide" onClick={makeProxy} disabled={locked}>
            Preview track {track}
          </button>
        </>
      ) : (
        <small>Volume and fades apply to both playback and export.</small>
      )}
      <div className="cf-row cf-between">
        <h4>Volume · {percent}%</h4>
        <button
          disabled={locked}
          onClick={() => update({ volume: volume ? 0 : lastVolume.current })}
        >
          {volume ? <VolumeX size={16} /> : <Volume2 size={16} />}
          {volume ? 'Mute clip' : 'Unmute clip'}
        </button>
      </div>
      <input
        aria-label="Clip volume"
        aria-valuetext={percent + '%'}
        type="range"
        min={0}
        max={100}
        step={1}
        value={percent}
        disabled={locked}
        onChange={(e) => update({ volume: e.target.valueAsNumber / 100 })}
      />
      <svg aria-hidden="true" width="100%" height={48} viewBox="0 0 240 48" preserveAspectRatio="none">
        <rect width="240" height="48" rx="5" fill="var(--cf-panel)" />
        <path d={outline} fill="var(--accent)" fillOpacity=".14" stroke="var(--accent)" strokeWidth="1.5" />
      </svg>
      {(['fade_in', 'fade_out'] as const).map((key) => {
        const name = key === 'fade_in' ? 'Fade in' : 'Fade out';
        const value = key === 'fade_in' ? fadeIn : fadeOut;
        const text = value ? Number(value.toFixed(2)) + ' s' : 'Off';
        return (
          <label key={key}>
            <span className="cf-row cf-between">
              {name} <strong>{text}</strong>
            </span>
            <input
              aria-label={name}
              aria-valuetext={text}
              type="range"
              min={0}
              max={maxFade}
              step={0.01}
              value={value}
              disabled={locked || volume === 0}
              onChange={(e) => update({ [key]: e.target.valueAsNumber })}
            />
          </label>
        );
      })}
      <small>
        {!volume
          ? 'Muted for preview and export. Unmute to adjust fades.'
          : 'Fades start and end inside the cut. Intro and outro screens stay silent.'}
        {maxFade < 3 && !!volume && ' Each fade can cover up to half this clip.'}
      </small>
    </>
  );
}
