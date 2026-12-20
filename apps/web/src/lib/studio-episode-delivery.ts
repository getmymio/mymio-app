export type EditRange = {start:number;end:number;offset:number};
export type EpisodeExport = {
  id:string;source_id:string|null;name:string;format:string;time:string|null;duration:number;ranges:EditRange[];
  video_url:string;vertical_url:string|null;has_captions:boolean;
};

export function episodeTime(seconds:number){
  const value=Math.max(0,Math.floor(seconds||0));
  const hours=Math.floor(value/3600),minutes=Math.floor(value/60)%60,second=String(value%60).padStart(2,'0');
  return hours?`${hours}:${String(minutes).padStart(2,'0')}:${second}`:`${minutes}:${second}`;
}

export function comparePosition(from:EpisodeExport,to:EpisodeExport,at:number){
  const clock=Math.max(0,Math.min(at,to.duration-.04));
  if(!from.source_id||from.source_id!==to.source_id||!from.ranges.length||!to.ranges.length){
    return {time:clock,kind:'clock' as const};
  }
  const original=from.ranges.find(range=>at>=range.offset&&at<range.offset+range.end-range.start);
  if(!original)return {time:clock,kind:'clock' as const};
  const source=original.start+at-original.offset;
  const destination=to.ranges.find(range=>source>=range.start&&source<range.end);
  if(destination)return {time:destination.offset+source-destination.start,kind:'matched' as const};
  // The exact shot can be cut from one version. Take the nearest kept edge.
  const edges=to.ranges.flatMap(range=>[
    {source:range.start,time:range.offset},{source:range.end,time:Math.max(range.offset,range.offset+range.end-range.start-.04)},
  ]);
  const nearest=edges.reduce((best,item)=>Math.abs(item.source-source)<Math.abs(best.source-source)?item:best);
  return {time:nearest.time,kind:'nearest' as const};
}
