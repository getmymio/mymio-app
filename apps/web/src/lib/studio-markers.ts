import type {VideoRange} from './studio-video';

export type StudioSourceCue = VideoRange & {title:string; source:string; moment?:number;highlight?:boolean;recordingId?:string};
export type MarkerAlignment = {broadcast:number; recording:number};
export type StudioMarkerSettings = {markerAlignments?:Record<string, MarkerAlignment>};

export function validMarkerAlignment(value:unknown): value is MarkerAlignment {
  if (!value || typeof value !== 'object') return false;
  const candidate=value as MarkerAlignment;
  return [candidate.broadcast,candidate.recording].every(n=>Number.isFinite(n)&&n>=0);
}

export function markerRange(cue:StudioSourceCue, alignment:MarkerAlignment, duration:number):
  {range:VideoRange; shortened:boolean} | {problem:string} {
  if (!validMarkerAlignment(alignment) || alignment.recording>duration)
    return {problem:'Enter a matching time in the broadcast and a time inside this recording.'};
  const offset=alignment.recording-alignment.broadcast;
  const start=cue.start+offset, end=cue.end+offset;
  const moment=cue.moment===undefined ? undefined : cue.moment+offset;
  if (end<=0 || (moment!==undefined && moment<0))
    return {problem:'This moment happened before the recording started. Check the clock match or choose an earlier recording.'};
  if (start>=duration || (moment!==undefined && moment>duration))
    return {problem:'This moment is after the recording ends. Check the clock match or choose a longer recording.'};
  const clipped={start:Math.max(0,Math.round(start*1000)/1000),end:Math.min(duration,Math.round(end*1000)/1000)};
  if (![clipped.start,clipped.end].every(Number.isFinite) || clipped.end-clipped.start<.1-.000001)
    return {problem:'Less than a tenth of a second of this moment is available in the recording.'};
  return {range:clipped, shortened:start<0||end>duration};
}
