import {wavBlob} from './audio';

export type ChantArrangement = 'repeat' | 'double' | 'unison' | 'response';
export const mixRate = 24_000;
export const maxTakeSeconds = 20;
export const maxBackingTakes = 3;
export const maxTakeBytes = 8 * 1024 * 1024;
export const minimumBpm = 50;
export const maximumBpm = 200;

export function backingFileProblem(files: readonly Pick<File, 'name' | 'size'>[]) {
  if (files.length > maxBackingTakes) return 'Choose up to three backing takes.';
  const invalid = files.find(file => !/\.(mp3|wav)$/i.test(file.name) || !file.size || file.size > maxTakeBytes);
  return invalid ? `Choose a WAV or MP3 between 1 byte and 8 MiB for “${invalid.name}”.` : '';
}

function voiceLevel(samples: Float32Array) {
  if (!samples.length || samples.length > mixRate * maxTakeSeconds) {
    throw new Error('Each take must have audio and be 20 seconds or shorter.');
  }
  let peak = 0;
  for (const value of samples) {
    if (!Number.isFinite(value)) throw new Error('A take contains invalid audio samples.');
    peak = Math.max(peak, Math.abs(value));
  }
  if (peak < 0.0001) throw new Error('A take is silent. Choose a recording with audible speech.');
  let power = 0, count = 0;
  for (const value of samples) {
    if (Math.abs(value) >= peak * 0.05) { power += value * value; count++; }
  }
  return Math.sqrt(power / count);
}

export function mixChant(lead: Float32Array, backing: Float32Array[], mode: ChantArrangement, bpm: number) {
  if (!['repeat', 'double', 'unison', 'response'].includes(mode)) throw new Error('Choose an arrangement.');
  const group = mode === 'unison' || mode === 'response';
  if (backing.length > maxBackingTakes || (group && !backing.length) || (!group && backing.length)) {
    throw new Error('Use the lead alone for a repeat or double. Unison and response need one to three backing takes.');
  }
  const timed = mode === 'repeat' || mode === 'response';
  if (timed && (!Number.isInteger(bpm) || bpm < minimumBpm || bpm > maximumBpm)) {
    throw new Error('Set a whole-number pulse from 50 to 200 BPM.');
  }
  const leadLevel = voiceLevel(lead);
  const tracks = [{samples: lead, start: 0, left: 1, right: 1}];
  const beat = timed ? mixRate * 60 / bpm : 1;
  const nextBeat = timed ? Math.round(Math.ceil((lead.length + mixRate * 0.08) / beat) * beat) : 0;
  if (mode === 'repeat') tracks.push({...tracks[0], start: nextBeat});
  if (mode === 'double') {
    // Slightly different replay speeds keep the two quiet copies from forming a single static echo.
    for (const copy of [{speed: 1.003, delay: 0.021, left: 0.26, right: 0.05},
                        {speed: 0.997, delay: 0.037, left: 0.05, right: 0.23}]) {
      const samples = new Float32Array(Math.ceil(lead.length / copy.speed));
      for (let i = 0; i < samples.length; i++) {
        const position = i * copy.speed, frame = Math.floor(position), fraction = position - frame;
        samples[i] = lead[frame] * (1 - fraction) + (lead[frame + 1] ?? 0) * fraction;
      }
      tracks.push({samples, start: Math.round(mixRate * copy.delay), left: copy.left, right: copy.right});
    }
  }
  backing.forEach((samples, index) => {
    const level = voiceLevel(samples);
    // Match excessive backing levels to the lead before balancing the group.
    const groupGain = mode === 'unison' ? 0.55 : 1;
    const gain = groupGain * Math.min(1, leadLevel / level) / Math.sqrt(backing.length);
    const pan = [-0.55, 0.55, 0][index];
    const start = nextBeat + Math.round(mixRate * [0.015, 0.031, 0.006][index]);
    tracks.push({samples, start, left: gain * Math.sqrt((1 - pan) / 2), right: gain * Math.sqrt((1 + pan) / 2)});
  });
  const frames = Math.max(...tracks.map(track => track.start + track.samples.length));
  const mix = new Float32Array(frames * 2);
  for (const track of tracks) {
    let offset = track.start * 2;
    for (const value of track.samples) {
      mix[offset++] += value * track.left;
      mix[offset++] += value * track.right;
    }
  }
  let peak = 0;
  for (const sample of mix) peak = Math.max(peak, Math.abs(sample));
  const attenuation = Math.min(1, 0.88 / peak);
  if (attenuation < 1) for (let i = 0; i < mix.length; i++) mix[i] *= attenuation;
  return {wav: wavBlob(mix, mixRate, 2), duration: frames / mixRate};
}
