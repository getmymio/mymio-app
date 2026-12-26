import {API} from './api';
import {readChapters,type ChapterSettings} from './studio-chapters';
import {validMarkerAlignment,type StudioMarkerSettings} from './studio-markers';
import {captionInRange,exportCaption,mergeCaptions} from './studio-captions';
import {readRoomTone,tonePatches,type RoomToneEdit} from './studio-room-tone';

export type VideoRange={start:number;end:number};
export type VideoWord=VideoRange & {text:string};
export type VideoCue=VideoWord & {words?:VideoWord[];editedFrom?:string;savedBeforeWordTiming?:boolean};
export type VideoSuggestion=VideoRange & {title:string;reason:string};
export type AudioTrack={index:number;title:string;language:string;codec?:string;sample_rate?:number};
export type EpisodeTrack={source_id:string;name:string;kind:'camera'|'screen'|'audio';offset_seconds:number;duration:number;participant_id?:string;accuracy_seconds?:number|null;has_audio?:boolean;request_type?:'pickup'|'live'|'later';pickup_range?:[number,number]|null};
export type EpisodeMix={gain_db:number;muted:boolean;cleanup:'off'|'light'|'room';include_pickup?:boolean};
export type EpisodeEdit={layout:'program'|'grid'|'speaker'|'presentation';featured:string|null;switch_pace:'calm'|'natural'|'quick';smart_mute:boolean;mix:Record<string,EpisodeMix>};
export type TwitchSource = {vod_id:string;group:string;start:number;end:number;chat_version:string;message_count:number;emote_count:number;notice:string};
export type VideoSource={twitch?:TwitchSource;id:string;name:string;duration:number;width:number;height:number;has_audio:boolean;audio_tracks?:AudioTrack[];video_codec?:string;timing_warning?:string;media_url:string;origin?:'obs_replay'|'obs_recording'|'episode_track'|'episode_preview';created_at?:string;episode_id?:string;episode_title?:string;episode_duration?:number;episode_tracks?:EpisodeTrack[]};
export type VideoAnalysis={start:number;end:number;language:string|null;cues:VideoCue[];suggestions:VideoSuggestion[];portrait_focus?:'left'|'center'|'right'|null};
export type HighlightScan=VideoRange & {methods:string[];notice:string;moments:{time:number;evidence:string[]}[]};
export function validHighlightScan(value:unknown):value is HighlightScan{
  const scan=value as HighlightScan|null;
  return !!scan&&Number.isFinite(scan.start)&&Number.isFinite(scan.end)&&scan.start>=0&&scan.end>scan.start&&
    typeof scan.notice==='string'&&Array.isArray(scan.methods)&&scan.methods.every(m=>typeof m==='string')&&
    Array.isArray(scan.moments)&&scan.moments.length<=8&&scan.moments.every(m=>m&&Number.isFinite(m.time)&&m.time>=scan.start&&m.time<=scan.end&&Array.isArray(m.evidence)&&m.evidence.length>0&&m.evidence.every(s=>typeof s==='string'));
}
export function contextAroundMoment(time:number,seconds:number,duration:number):VideoRange{
  const length=Math.min(seconds,duration);
  const start=Math.round(Math.max(0,Math.min(duration-length,time-length*.6))*1000)/1000;
  return {start,end:Math.min(duration,Math.round((start+length)*1000)/1000)};
}
export type VideoCut=VideoRange & {key:string;title:string;roomTone?:RoomToneEdit[]};
export type VideoFormat='source'|'vertical'|'square'|'landscape'|'channel_pair';
export type VideoFraming='fit'|'fill';
export type CropFocus='left'|'center'|'right'|'top'|'bottom';
export type VideoResult={video_url:string;vertical_url?:string;srt_url:string|null;duration:number;reused_video?:boolean};
type EarlierExport=VideoResult & {finishedAt?:string};
type SavedExport=EarlierExport & {fingerprint:string};
export type PendingJob={id:string;kind:'analyze'|'export'|'scout'|'prepare';fingerprint?:string;submission?:Record<string,unknown>};
export type AutoEditResult=VideoRange & {
  mode:'highlights'|'speech';
  audio_track:number;
  clips:VideoSuggestion[];
  analyses:VideoAnalysis[];
  methods:string[];
  notices:string[];
  needs_whisper?:boolean;
};
export function validAutoEdit(value:unknown):value is AutoEditResult{
  const v=value as AutoEditResult|null;
  if(!v||!storedRange(v)||!['highlights','speech'].includes(v.mode)||!Number.isInteger(v.audio_track)||v.audio_track<0)return false;
  const within=(r:VideoRange)=>r&&storedRange(r)&&r.start>=v.start-.001&&r.end<=v.end+.001;
  return Array.isArray(v.clips)&&v.clips.length<=32&&v.clips.every(r=>within(r)&&typeof r.title==='string'&&typeof r.reason==='string')&&
    Array.isArray(v.analyses)&&v.analyses.length<=4&&v.analyses.every(a=>within(a)&&Array.isArray(a.cues)&&a.cues.every(c=>within(c)&&typeof c.text==='string')&&Array.isArray(a.suggestions))&&
    Array.isArray(v.methods)&&v.methods.every(m=>typeof m==='string')&&Array.isArray(v.notices)&&v.notices.every(m=>typeof m==='string');
}
type TrackAnnotations={cues:VideoCue[];suggestions:VideoSuggestion[];scans?:HighlightScan[];language:string|null;windows:VideoRange[]};
type TrackChoices={analysisTrack?:number;exportTrack?:number;otherTracks?:Record<string,TrackAnnotations>};
export type VideoDraft=StudioMarkerSettings & TrackChoices & TrackAnnotations & {chapters?:ChapterSettings;autoEdit?:AutoEditResult;episode?:EpisodeEdit;sourceId:string;captionVersion?:1;cuts:VideoCut[];format:VideoFormat;framing:VideoFraming;focus:CropFocus;portraitSuggestion?:VideoAnalysis['portrait_focus'];captions:boolean;pending:PendingJob|null;output:SavedExport|null;history?:EarlierExport[]};
type SavedSource=Pick<VideoSource,'id'|'name'>;
const storagePrefix='mymio:studio-video:v1:'+API+':';
export const validStudioId=(id:unknown):id is string=>typeof id==='string'&&/^[a-f0-9]{32}$/.test(id);
export const MAX_STUDIO_CUTS=180;
export const MAX_STUDIO_CAPTIONS=6000;
export const VIDEO_ACCEPT='.mp4,.mov,.m4v,.mkv,.webm,.ts';

export function switchAnalysisTrack(draft:VideoDraft,index:number):VideoDraft{
  const current=draft.analysisTrack??0;
  if(index===current)return draft;
  const otherTracks={...draft.otherTracks};
  const restored=otherTracks[index]??{cues:[],suggestions:[],windows:[],language:null,scans:[]};
  delete otherTracks[index];
  const {cues,suggestions,scans,language,windows}=draft;
  if(cues.length||suggestions.length||scans?.length||windows.length)otherTracks[current]={cues,suggestions,scans,language,windows};
  return {...draft,...restored,scans:restored.scans??[],analysisTrack:index,otherTracks};
}

export function newVideoDraft(sourceId:string):VideoDraft{
  return {sourceId,captionVersion:1,cuts:[],cues:[],suggestions:[],windows:[],language:null,format:'source',framing:'fit',focus:'center',captions:true,pending:null,output:null};
}
export function videoTime(value:number,precise=false){
  const ms=Math.max(0,Math.round(value*1000)),s=Math.floor(ms/1000),h=Math.floor(s/3600);
  return (h?h+':':'')+String(Math.floor(s/60)%60).padStart(h?2:1,'0')+':'+String(s%60).padStart(2,'0')+(precise&&ms%1000?'.'+String(ms%1000).padStart(3,'0').replace(/0+$/,''):'');
}
export function parseVideoTime(value:string){
  const raw=value.trim();
  if(!/^(?:\d+:){0,2}\d+(?:[.,]\d{1,3})?$/.test(raw))return NaN;
  const fields=raw.replace(',','.').split(':').map(Number);
  if(fields.slice(1).some(n=>n>=60))return NaN;
  return fields.reduce((sum,n)=>sum*60+n,0);
}
export const cutTime=(r:VideoRange)=>r.end-r.start;
export function rangeProblem(range:VideoRange,duration:number){
  if(!Number.isFinite(range.start)||!Number.isFinite(range.end))return 'Enter both times as seconds or minutes:seconds.';
  if(range.start<0||range.end>duration+.0001)return 'Keep both points within the source recording.';
  if(cutTime(range)<.1-.000001)return 'The end must be at least 0.1 seconds after the start.';
  return '';
}
export function sequenceProblem(ranges:VideoRange[],duration:number,episode=false){
  if(ranges.length>MAX_STUDIO_CUTS)return `An edit can contain up to ${MAX_STUDIO_CUTS} cuts. Remove a cut or combine nearby moments.`;
  const maxMinutes=episode?120:30;
  if(ranges.reduce((total,r)=>total+cutTime(r),0)>maxMinutes*60+.0001)return `An export can be up to ${maxMinutes} minutes. Shorten the selected footage.`;
  return ranges.map(r=>rangeProblem(r,duration)).find(Boolean)??'';
}
export function speechCuts(cues:VideoCue[]):VideoRange[]{
  const result:VideoRange[]=[];
  for(const cue of [...cues].sort((a,b)=>a.start-b.start)){
    const previous=result.at(-1);
    if(previous&&cue.start-previous.end<=.6)previous.end=Math.max(previous.end,cue.end);
    else result.push({start:cue.start,end:cue.end});
  }
  return result.filter(r=>cutTime(r)>=.1-.000001);
}
export function editCues(cuts:VideoRange[],cues:VideoCue[]){
  return cuts.flatMap(cut=>cues.map(cue=>captionInRange(cue,cut)).filter((cue):cue is VideoCue=>cue!==null));
}
export function mergeAnalysis(draft:VideoDraft,analysis:VideoAnalysis):VideoDraft{
  const outside=(r:VideoRange)=>r.end<=analysis.start||r.start>=analysis.end;
  const byStart=(a:VideoRange,b:VideoRange)=>a.start-b.start||a.end-b.end;
  const windows:VideoRange[]=[];
  for(const r of [...draft.windows,{start:analysis.start,end:analysis.end}].sort(byStart)){
    const last=windows.at(-1);
    if(last&&r.start<=last.end+.001)last.end=Math.max(last.end,r.end);
    else windows.push({...r});
  }
  return {...draft,cues:mergeCaptions(draft.cues,analysis.cues,analysis),suggestions:[...draft.suggestions.filter(outside),...analysis.suggestions].sort(byStart),language:analysis.language,windows};
}
export function exportFingerprint(draft:VideoDraft){
  const frame=draft.format!=='source'&&draft.framing==='fill'?['fill',draft.focus]:[];
  if(draft.exportTrack)frame.push('audio-track',String(draft.exportTrack));
  if(draft.episode)frame.push('episode',JSON.stringify(draft.episode));
  const patches=tonePatches(draft);
  if(patches.length)frame.push('room-tone',JSON.stringify(patches));
  return JSON.stringify([draft.cuts.map(r=>[r.start,r.end]),draft.format,draft.captions?relevantCaptions(draft):[],...frame]);
}
export function relevantCaptions(draft:VideoDraft){
  return draft.cues.filter(cue=>cue.text.trim()&&draft.cuts.some(cut=>cue.end>cut.start&&cue.start<cut.end))
    .map(cue=>exportCaption(cue,draft.cuts));
}
export function readStudioLibrary():{items:SavedSource[];active:string|null}{
  try{
    const value=JSON.parse(localStorage.getItem(storagePrefix+'library')??'{}');
    const items:SavedSource[]=Array.isArray(value.items)?value.items.filter((s:SavedSource)=>s&&validStudioId(s.id)&&typeof s.name==='string'):[];
    return {items,active:items.some(s=>s.id===value.active)?value.active:null};
  }catch{return {items:[],active:null};}
}
export function writeStudioLibrary(items:SavedSource[],active:string|null){
  localStorage.setItem(storagePrefix+'library',JSON.stringify({items,active}));
}
const storedRange=(r:VideoRange)=>r&&Number.isFinite(r.start)&&Number.isFinite(r.end)&&r.start>=0&&r.end>r.start;
export function readVideoDraft(id:string,firstCut?:VideoCut):VideoDraft{
  let saved:VideoDraft|null=null;
  try {
    const raw=localStorage.getItem(storagePrefix+id);
    seenDrafts.set(id,raw);
    const privateDraft=sessionStorage.getItem(storagePrefix+'tab:'+id);
    saved=JSON.parse(privateDraft??raw??'null');
  }catch{}
  return restoreVideoDraft(id,saved,firstCut);
}
export function restoreVideoDraft(id:string,v:VideoDraft|null,firstCut?:VideoCut):VideoDraft{
  const initial=newVideoDraft(id);
  if(firstCut)initial.cuts=[firstCut];
  try{
    if(!v||v.sourceId!==id)return initial;
    if(v.chapters)initial.chapters=readChapters(v.chapters);
    if(typeof v.analysisTrack==='number'&&Number.isSafeInteger(v.analysisTrack)&&v.analysisTrack>0)initial.analysisTrack=v.analysisTrack;
    if(typeof v.exportTrack==='number'&&Number.isSafeInteger(v.exportTrack)&&v.exportTrack>0)initial.exportTrack=v.exportTrack;
    if(v.otherTracks&&typeof v.otherTracks==='object'){
      initial.otherTracks={};
      for(const [index,work] of Object.entries(v.otherTracks)){
        if(!/^\d+$/.test(index)||!work||!Array.isArray(work.cues)||!Array.isArray(work.windows)||!Array.isArray(work.suggestions))continue;
        initial.otherTracks[index]={cues:work.cues.filter(r=>storedRange(r)&&typeof r.text==='string'),
          suggestions:work.suggestions.filter(r=>storedRange(r)&&typeof r.title==='string'&&typeof r.reason==='string'),
          windows:work.windows.filter(storedRange),scans:Array.isArray(work.scans)?work.scans.filter(validHighlightScan).slice(0,24):[],
          language:typeof work.language==='string'?work.language:null};
      }
    }
    if(Array.isArray(v.cuts))initial.cuts=v.cuts.filter(r=>storedRange(r)&&typeof r.key==='string'&&typeof r.title==='string')
      .slice(0,MAX_STUDIO_CUTS).map(c=>c.roomTone?{...c,roomTone:readRoomTone(c.roomTone)}:c);
    if(v.episode&&['program','grid','speaker','presentation'].includes(v.episode.layout)&&['calm','natural','quick'].includes(v.episode.switch_pace)){
      const mix=Object.fromEntries(Object.entries(v.episode.mix??{}).filter(([key,value])=>validStudioId(key)&&value&&Number.isFinite(value.gain_db)&&value.gain_db>=-48&&value.gain_db<=12&&typeof value.muted==='boolean'&&['off','light','room'].includes(value.cleanup)).slice(0,24));
      initial.episode={layout:v.episode.layout,switch_pace:v.episode.switch_pace,featured:validStudioId(v.episode.featured)?v.episode.featured:null,
        smart_mute:v.episode.smart_mute===true,mix};
    }
    if(Array.isArray(v.cues))initial.cues=v.cues.filter(r=>storedRange(r)&&typeof r.text==='string')
      .map(c=>v.captionVersion===1?c:{...c,savedBeforeWordTiming:true});
    if(Array.isArray(v.suggestions))initial.suggestions=v.suggestions.filter(r=>storedRange(r)&&typeof r.title==='string'&&typeof r.reason==='string');
    if(Array.isArray(v.windows))initial.windows=v.windows.filter(storedRange);
    if(typeof v.language==='string')initial.language=v.language;
    if(['vertical','square','landscape','channel_pair'].includes(v.format))initial.format=v.format;
    if(v.framing==='fill')initial.framing='fill';
    if(['left','right','top','bottom'].includes(v.focus))initial.focus=v.focus;
    if(v.portraitSuggestion===null||v.portraitSuggestion==='left'||v.portraitSuggestion==='center'||v.portraitSuggestion==='right')initial.portraitSuggestion=v.portraitSuggestion;
    if(typeof v.captions==='boolean')initial.captions=v.captions;
    if(Array.isArray(v.scans))initial.scans=v.scans.filter(validHighlightScan).slice(0,24);
    if(v.pending&&validStudioId(v.pending.id)&&['analyze','export','scout','prepare'].includes(v.pending.kind))initial.pending=v.pending;
    if(validAutoEdit(v.autoEdit))initial.autoEdit=v.autoEdit;
    if(v.output&&typeof v.output.fingerprint==='string'&&validVideoResult(v.output))initial.output=v.output;
    if(Array.isArray(v.history))initial.history=v.history.filter(r=>r&&validVideoResult(r)).slice(0,5);
    if(v.markerAlignments&&typeof v.markerAlignments==='object'){
      initial.markerAlignments=Object.fromEntries(Object.entries(v.markerAlignments).filter(([,match])=>validMarkerAlignment(match)));
    }
  }catch{}
  return initial;
}
export function fullReplayCut(source:VideoSource):VideoCut|undefined{
  const range={start:0,end:source.duration};
  return sequenceProblem([range],source.duration)?undefined:{...range,key:'replay-'+source.id,title:'Full replay'};
}
export function firstStudioCut(source:VideoSource):VideoCut|undefined{
  if(source.origin==='obs_replay')return fullReplayCut(source);
  if(source.episode_id){
    const range={start:0,end:Math.min(source.duration,120*60)};
    if(!sequenceProblem([range],source.duration,true))return {...range,key:'episode-'+source.id,title:'Episode recording'};
  }
}
export function validVideoResult(v:VideoResult){
  const match=typeof v.video_url==='string'&&/^\/api\/studio\/video\/exports\/([a-f0-9]{32})\/video$/.exec(v.video_url);
  return Boolean(match&&(v.srt_url===null||v.srt_url==='/api/studio/video/exports/'+match[1]+'/captions')&&
    (v.vertical_url===undefined||v.vertical_url==='/api/studio/video/exports/'+match[1]+'/vertical')&&Number.isFinite(v.duration));
}
export function finishExport(draft:VideoDraft,result:VideoResult):VideoDraft{
  const fingerprint=draft.pending?.fingerprint??'';
  const history=[...(draft.history??[])];
  if(draft.output&&draft.output.fingerprint!==fingerprint){
    // A fingerprint can contain the full subtitle track. History only needs the downloads.
    const {video_url,vertical_url,srt_url,duration,finishedAt}=draft.output;
    history.unshift({video_url,vertical_url,srt_url,duration,finishedAt});
  }
  return {...draft,output:{...result,fingerprint,finishedAt:new Date().toISOString()},history:history.slice(0,5),pending:null};
}
// Preserve both timelines when two desktop tabs edit the same recording.
const seenDrafts=new Map<string,string|null>();
export function writeVideoDraft(draft:VideoDraft,allowDisk=false):'shared'|'tab'|'disk'{
  const id=draft.sourceId,key=storagePrefix+id,tabKey=storagePrefix+'tab:'+id;
  const raw=JSON.stringify(draft),current=localStorage.getItem(key);
  if(current!==raw&&(sessionStorage.getItem(tabKey)!==null||(seenDrafts.has(id)&&current!==seenDrafts.get(id)))){
    sessionStorage.setItem(tabKey,raw);
    return 'tab';
  }
  if(current!==raw){
    try{localStorage.setItem(key,raw);}catch(error){
      // Only fall back on shared writes. A failed private write must never replace another tab's draft.
      if(!allowDisk)throw error;
      return 'disk';
    }
  }
  seenDrafts.set(id,raw);
  sessionStorage.removeItem(tabKey);
  return 'shared';
}
export function removeVideoDraft(id:string){
  localStorage.removeItem(storagePrefix+id);
  sessionStorage.removeItem(storagePrefix+'tab:'+id);
  seenDrafts.delete(id);
}
