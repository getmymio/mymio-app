import type { Block } from './api';
import {maskSpeechBoundaries,speechBoundary} from './speech-controls';
const graphemes=new Intl.Segmenter(undefined,{granularity:'grapheme'});
const characters=(text:string)=>Array.from(graphemes.segment(text),item=>item.segment);
function sentences(line:string):string[]{
  const masked=maskSpeechBoundaries(line),parts:string[]=[];let start=0;
  for(const match of masked.matchAll(/[.!?。！？]+(?:["'”’»\)\]]+)?/gu)){
    const end=match.index!+match[0].length;
    // A leading ellipsis belongs to the following sentence. A line made only
    // of punctuation still remains in the script instead of disappearing.
    if(!/[^\s.!?。！？"'”’»()\[\]]/u.test(masked.slice(start,end))&&masked.slice(end).trim())continue;
    parts.push(line.slice(start,end));start=end;
  }
  if(line.slice(start).trim())parts.push(line.slice(start));
  return parts;
}
export function parseScript(text: string, mode: string = 'sentences', maxChars = 100): Block[] {
  const limit = Number.isFinite(maxChars) ? Math.max(1, Math.floor(maxChars)) : 100;
  const lines = text.split(/\r\n?|\n/);
  const parts = mode === 'lines' ? lines : lines.flatMap(sentences);
  const chunks: string[] = [];
  for (const part of parts) {
    // Keep joined emoji, combining accents and protected speech tokens whole.
    let remaining = characters(part.trim());
    while (remaining.length > limit||Array.from(remaining.join('')).length>1000) {
      let budget=0,maximum=0;
      for(const character of remaining.slice(0,limit)){
        const count=Array.from(character).length;if(budget+count>1000)break;
        budget+=count;maximum++;
      }
      // A single grapheme can contain many combining marks. Leave it whole;
      // the caller can explain that this indivisible cue exceeds the API cap.
      maximum=Math.max(1,maximum);
      let at = remaining.slice(0, maximum + 1).findLastIndex(character=>/^\s+$/u.test(character));
      if (at < maximum / 3) at = maximum;
      const source=remaining.join(''),offset=remaining.slice(0,at).join('').length;
      at=characters(source.slice(0,speechBoundary(source,offset))).length;
      const chunk = remaining.slice(0, at).join('').trim();
      if (chunk) chunks.push(chunk);
      remaining = characters(remaining.slice(at).join('').trim());
    }
    if (remaining.length) chunks.push(remaining.join(''));
  }
  let cursor = 0;
  return chunks.map((text, i) => { const start = cursor; cursor += Math.max(1, Array.from(text).length / 14); return { id: `block-${i + 1}`, text, start, end: cursor }; });
}
export function timestamp(seconds: number, vtt = false) { const ms = Math.round(seconds * 1000); return `${String(Math.floor(ms / 3600000)).padStart(2,'0')}:${String(Math.floor(ms / 60000) % 60).padStart(2,'0')}:${String(Math.floor(ms / 1000) % 60).padStart(2,'0')}${vtt ? '.' : ','}${String(ms % 1000).padStart(3,'0')}`; }
export function subtitles(blocks: Block[], vtt = false) { return (vtt ? 'WEBVTT\n\n' : '') + blocks.map((b, i) => `${vtt ? '' : `${i+1}\n`}${timestamp(b.start,vtt)} --> ${timestamp(b.end,vtt)}\n${b.text}\n`).join('\n'); }
export function clock(seconds: number) { return `${String(Math.floor(seconds / 60)).padStart(2,'0')}:${String(Math.floor(seconds % 60)).padStart(2,'0')}`; }
