'use client';

import {useEffect, useRef, useState} from 'react';
import {backingFileProblem, maxTakeBytes, maxTakeSeconds, maximumBpm, minimumBpm, mixChant, mixRate, type ChantArrangement} from '@/lib/chant-arrangement';
import {ChatDialog} from './chat-dialog';
import './chant-arrangement.css';

function readDuration(blob: Blob, signal: AbortSignal) {
  return new Promise<number>((resolve, reject) => {
    signal.throwIfAborted();
    const audio = new Audio();
    const url = URL.createObjectURL(blob);
    function finish(duration?: number) {
      clearTimeout(timeout);
      signal.removeEventListener('abort', abort);
      audio.onloadedmetadata = audio.onerror = null;
      audio.removeAttribute('src');
      audio.load();
      URL.revokeObjectURL(url);
      if (signal.aborted) reject(signal.reason);
      else if (duration !== undefined && Number.isFinite(duration) && duration > 0 && duration <= maxTakeSeconds) resolve(duration);
      else reject(new Error('Choose a readable WAV or MP3 with up to 20 seconds of audio.'));
    }
    const abort = () => finish();
    const timeout = setTimeout(abort, 12000);
    signal.addEventListener('abort', abort, {once: true});
    audio.onloadedmetadata = () => finish(audio.duration);
    audio.onerror = abort;
    audio.preload = 'metadata';
    audio.src = url;
  });
}

async function decodeTake(blob: Blob, name: string, signal: AbortSignal) {
  try {
    if (!blob.size || blob.size > maxTakeBytes) throw new Error('Choose a file of up to 8 MiB.');
    await readDuration(blob, signal);
    const context = new OfflineAudioContext(1, 1, mixRate);
    const decoded = await context.decodeAudioData(await blob.arrayBuffer());
    signal.throwIfAborted();
    if (!decoded.length || decoded.duration > maxTakeSeconds || decoded.numberOfChannels > 2) {
      throw new Error('Choose mono or stereo audio of up to 20 seconds.');
    }
    const mono = decoded.getChannelData(0).slice();
    if (decoded.numberOfChannels === 2) {
      const right = decoded.getChannelData(1);
      for (let i = 0; i < mono.length; i++) mono[i] = (mono[i] + right[i]) / 2;
    }
    return mono;
  } catch (problem) {
    signal.throwIfAborted();
    throw new Error(`${name} — ${problem instanceof Error ? problem.message : 'The audio could not be decoded.'}`);
  }
}

const modeHelp: Record<ChantArrangement, string> = {
  repeat: 'The lead repeats once on the next beat after the phrase ends.',
  double: 'Two quieter, slightly offset copies widen the same performance. Use independent takes in unison for distinct crowd voices.',
  unison: 'Use takes of the same words at a similar pace. The lead stays centred, with backing voices spread across the stereo field.',
  response: 'The lead speaks first. The backing takes answer together on the next beat after the lead ends.',
};

export default function ChantArrangementDialog({source, duration, open, close}: {source: string; duration: number; open: boolean; close: () => void}) {
  const [mode, setMode] = useState<ChantArrangement>('repeat');
  const [pulse, setPulse] = useState('110');
  const [files, setFiles] = useState<File[]>([]);
  const [error, setError] = useState('');
  const [working, setWorking] = useState(false);
  const [result, setResult] = useState<{url: string; duration: number} | null>(null);
  const active = useRef<AbortController | null>(null);
  const dryPlayer = useRef<HTMLAudioElement>(null), mixPlayer = useRef<HTMLAudioElement>(null);
  const lead = useRef<Float32Array | null>(null), backing = useRef(new WeakMap<File, Float32Array>());
  const group = mode === 'unison' || mode === 'response';
  const timed = mode === 'repeat' || mode === 'response';
  const fileProblem = group ? backingFileProblem(files) : '';
  const pulseInvalid = timed && (!pulse.trim() || !Number.isInteger(Number(pulse)) || Number(pulse) < minimumBpm || Number(pulse) > maximumBpm);
  const issue = duration > maxTakeSeconds ? 'Generate a shorter private preview. The lead can be up to 20 seconds.' :
    fileProblem || (pulseInvalid ? 'Set a whole-number pulse from 50 to 200 BPM.' : '');
  useEffect(() => () => active.current?.abort(), []);
  useEffect(() => () => { if (result) URL.revokeObjectURL(result.url); }, [result]);
  function resetMix() {
    setResult(null);
    setError('');
  }
  function dismiss() {
    active.current?.abort();
    active.current = null;
    setWorking(false);
    dryPlayer.current?.pause();
    mixPlayer.current?.pause();
    close();
  }
  async function build() {
    if (active.current || issue || (group && !files.length)) return;
    const controller = new AbortController();
    const {signal} = controller;
    active.current = controller;
    setWorking(true);
    resetMix();
    try {
      if (!lead.current) {
        const response = await fetch(source, {signal, redirect: 'error'});
        if (!response.ok) throw new Error('The private preview could not be opened. Generate a fresh preview and try again.');
        if (Number(response.headers.get('Content-Length')) > maxTakeBytes) throw new Error('Use a private preview of up to 8 MiB.');
        lead.current = await decodeTake(await response.blob(), 'Private lead', signal);
      }
      const layers: Float32Array[] = [];
      for (const file of group ? files : []) {
        let samples = backing.current.get(file);
        if (!samples) {
          samples = await decodeTake(file, file.name, signal);
          backing.current.set(file, samples);
        }
        layers.push(samples);
      }
      signal.throwIfAborted();
      const {wav, duration} = mixChant(lead.current, layers, mode, Number(pulse));
      setResult({url: URL.createObjectURL(wav), duration});
    } catch (problem) {
      if (!signal.aborted) setError(problem instanceof Error ? problem.message : 'The mix could not be prepared.');
    } finally {
      if (active.current === controller) { active.current = null; setWorking(false); }
    }
  }
  return <ChatDialog id="private-chant-arrangement" title="Arrange a chant or crowd" eyebrow="Speech sandbox" open={open} onClose={dismiss} description="Mix the generated lead with local performances. Download the mix to keep it.">
    <label>Arrangement<select aria-label="Arrangement" data-guide-navigation="chant-arrangement" value={mode} disabled={working} onChange={event => { setMode(event.target.value as ChantArrangement); resetMix(); }}>
      <option value="repeat">Repeat the lead</option><option value="double">Double one voice</option><option value="unison">Crowd in unison</option><option value="response">Leader and response</option>
    </select></label>
    <p className="sandbox-field-help">{modeHelp[mode]}</p>
    {timed && <label>Pulse (BPM)<input type="number" inputMode="numeric" min={minimumBpm} max={maximumBpm} step={1} value={pulse} disabled={working} onChange={event => { setPulse(event.target.value); resetMix(); }}/></label>}
    {group && <div><label>Backing voices<input type="file" accept=".wav,.mp3" multiple disabled={working} onChange={event => { setFiles(Array.from(event.target.files ?? [])); resetMix(); }}/></label>
      <p className="sandbox-field-help">Choose one to three local WAV or MP3 takes together, up to 20 seconds and 8 MiB each. Trim leading silence for a closer entrance.</p>
      {files.length > 0 && <p className="sandbox-field-help">{files.map(file => file.name).join(' · ')}</p>}
    </div>}
    {(error || issue) && <p role="alert" className="notice error-text">{error || issue}</p>}
    <div><button type="button" className="button primary" disabled={working || !!issue || (group && !files.length)} onClick={() => void build()}>{working ? 'Preparing mix…' : 'Prepare mix'}</button></div>
    <div><span>Dry lead</span><audio aria-label="Dry lead" controls preload="none" ref={dryPlayer} src={source} onPlay={() => mixPlayer.current?.pause()}/></div>
    {result && <div><p role="status">Stereo mix ready · {result.duration.toFixed(1)} s</p><audio ref={mixPlayer} aria-label="Arranged mix" controls preload="none" src={result.url} onPlay={() => dryPlayer.current?.pause()}/>
      <a className="button small" href={result.url} download={`mymio-${mode}.wav`}>Download stereo WAV</a></div>}
  </ChatDialog>;
}
