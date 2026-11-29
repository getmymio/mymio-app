'use client';
import {memo} from 'react';
import type {Block} from '@/lib/api';

/** Playback moves the playhead, while these clips change only with project data. */
export const StudioTimelineClips=memo(function StudioTimelineClips({blocks,duration,peaks,rendered}:{blocks:Block[];duration:number;peaks:number[];rendered:boolean}){
  const extent=Math.max(duration,1);
  return <><div className="track audio-track">{blocks.map((block,index)=><div className={`audio-clip ${rendered?'rendered':''}`} key={block.id} style={{width:`${(block.end-block.start)/extent*100}%`}}><div className="mini-wave">{Array.from({length:30},(_,n)=><i key={n} style={{height:`${Math.round(peaks.length?3+Math.min(1,peaks[Math.min(599,Math.floor((block.start+(block.end-block.start)*n/30)/extent*600))]??0)*90:4)}%`}}/>)}</div><span>{rendered?'Voice':'Block'} {String(index+1).padStart(2,'0')}</span></div>)}</div><div className="track subtitle-track">{blocks.map(block=><div key={block.id} title={block.text} style={{width:`${(block.end-block.start)/extent*100}%`}}>{block.text}</div>)}</div></>;
});
