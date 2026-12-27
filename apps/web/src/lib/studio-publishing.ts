import type { Clip } from '@/components/studio-clip-week';

export const origins = {edit:'Video editor', clip:'Clip Farm', voiceover:'Voiceover', local:'Local file'};
export type PublishingVideo = Clip & {
  kind:keyof typeof origins;
  created_at:string;
  uploaded_at?:string;
  edit_id?:string;
  variant?:'video'|'vertical';
  missing?:boolean;
  srt_url?:string;
};
export const stages = {
  all:'All videos', review:'Needs review', ready:'Ready', sending:'Transfers',
  upcoming:'Upcoming', history:'History', attention:'Needs attention', archived:'Set aside',
};
export type Stage = keyof typeof stages;
export const isSending=(v:PublishingVideo)=>v.status==='queued'||v.status==='uploading';
export const isReceipt=(v:PublishingVideo)=>['public','unlisted','private','scheduled'].includes(v.status);

export function stageOf(v:PublishingVideo, now:number):Stage {
  if (isReceipt(v)) return v.status==='scheduled' && Date.parse(v.publish_at || '') > now ? 'upcoming' : 'history';
  if (isSending(v)) return 'sending';
  if (v.missing || v.status==='failed') return 'attention';
  if (v.status==='approved') return 'ready';
  if (v.status==='rejected') return 'archived';
  return 'review';
}
export function statusText(v:PublishingVideo,now:number) {
  if (v.missing && !isReceipt(v)) return 'File missing';
  switch (v.status) {
    case 'scheduled': return stageOf(v,now)==='upcoming'?'Scheduled':'Schedule elapsed';
    case 'approved': return 'Ready';
    case 'rejected': return 'Set aside';
    case 'available': return 'New';
    case 'failed': return 'Upload failed';
    case 'uploading': return 'Uploading '+v.progress+'%';
    default: return v.status.slice(0,1).toUpperCase()+v.status.slice(1);
  }
}
export function sortTime(v:PublishingVideo,stage:Stage) {
  const stamp = stage==='upcoming' ? v.publish_at : stage==='history' ? v.uploaded_at : v.created_at;
  return Date.parse(stamp || v.created_at) || 0;
}
export function stamp(iso?:string) {
  if (!iso || !Number.isFinite(Date.parse(iso))) return '';
  return new Date(iso).toLocaleString(undefined,{dateStyle:'medium', timeStyle:'short'});
}
export const revisionOf=(v:Clip)=>({id:v.id,revision:v.revision});
export function descriptionSize(text:string) {
  return new TextEncoder().encode(text).length;
}
export function metadataProblem(title:string,description:string) {
  if (!title.trim()) return 'Enter a video title.';
  if (title.length>100) return 'Shorten the title to 100 characters.';
  if (/[<>]/.test(title+description)) return 'Remove angle brackets from the title and description.';
  if (descriptionSize(description)>5000) return 'Shorten the description to 5,000 bytes.';
  return '';
}
