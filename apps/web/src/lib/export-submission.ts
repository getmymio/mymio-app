import type {Job} from './api';

export type ExportSubmission={
  version:1;request_id:string;created_at:number;attempted:boolean;project:string;settings:string;
  file:{name:string;size:number;last_modified:number;type:string};
  body:{audio_id:string;trim_start:number;trim_end:number|null;original_volume:number;burn_captions:boolean};
};
export type ExportSubmissionState='not_found'|'pending'|'accepted'|'unavailable';
export type ExportSubmissionLookup={request_id:string;state:ExportSubmissionState;job:Job|null};
const identifier=/^[a-f0-9]{32}$/;
const resource=/^[-a-zA-Z0-9_]{1,80}$/;
const object=(value:unknown):value is Record<string,unknown>=>Boolean(value)&&typeof value==='object'&&!Array.isArray(value);
const finite=(value:unknown):value is number=>typeof value==='number'&&Number.isFinite(value);
export function readExportSubmission(raw:string|null):ExportSubmission|null{
  if(raw===null)return null;
  if(raw.length>6500)throw new Error('The pending export reference is too large to restore.');
  const value:unknown=JSON.parse(raw);
  if(!object(value)||value.version!==1||typeof value.request_id!=='string'||!identifier.test(value.request_id)||!finite(value.created_at)||value.created_at<0||value.created_at>Date.now()+60000||typeof value.attempted!=='boolean'||typeof value.project!=='string'||value.project.length>200||typeof value.settings!=='string'||value.settings.length>1800||!object(value.file)||!object(value.body))throw new Error('The pending export reference could not be restored.');
  const file=value.file,body=value.body;
  if(typeof file.name!=='string'||!file.name||file.name.length>512||!finite(file.size)||!Number.isInteger(file.size)||file.size<1||file.size>250*1024*1024||!finite(file.last_modified)||file.last_modified<0||typeof file.type!=='string'||file.type.length>128||typeof body.audio_id!=='string'||!resource.test(body.audio_id)||!finite(body.trim_start)||body.trim_start<0||body.trim_start>=7200||!(body.trim_end===null||finite(body.trim_end)&&body.trim_end>body.trim_start&&body.trim_end<=7200)||!finite(body.original_volume)||body.original_volume<0||body.original_volume>1||typeof body.burn_captions!=='boolean')throw new Error('The pending export details could not be restored.');
  return value as unknown as ExportSubmission;
}
export function newExportSubmission({file,audioId,start,end,volume,burn,project,settings}:{file:File;audioId:string;start:number;end:number|null;volume:number;burn:boolean;project:string;settings:string}):ExportSubmission{
  const request_id=crypto.randomUUID().replaceAll('-','');
  const value:ExportSubmission={version:1,request_id,created_at:Date.now(),attempted:false,project:project.slice(0,200),settings,file:{name:file.name,size:file.size,last_modified:file.lastModified,type:file.type},body:{audio_id:audioId,trim_start:start,trim_end:end,original_volume:volume,burn_captions:burn}};
  const valid=readExportSubmission(JSON.stringify(value));if(!valid)throw new Error('The export reference could not be prepared.');return valid;
}
export function sameExportFile(file:File|null,submission:ExportSubmission):boolean{
  // The server binds the real video bytes. This local comparison only guides
  // re-selection after reload, where browser file timestamps can differ.
  return Boolean(file&&file.size===submission.file.size);
}
export function confirmedExportJob(value:unknown,requestId:string):Job{
  if(!object(value)||typeof value.id!=='string'||!resource.test(value.id)||value.kind!=='video_export'||value.request_id!==requestId||!['queued','running','complete','failed','cancelled'].includes(String(value.status))||typeof value.message!=='string')throw new Error('The engine returned a different export reference. Check the pending submission before trying again.');
  if(value.progress!=null&&(!finite(value.progress)||value.progress<0||value.progress>100)||value.eta_seconds!=null&&(!finite(value.eta_seconds)||value.eta_seconds<0)||value.status==='complete'&&(!object(value.result)||value.result.video_url!==`/api/studio/exports/${value.id}`))throw new Error('The export response is incomplete. Your pending details are kept; check the submission again before trying another export.');
  return value as unknown as Job;
}
export function exportSubmissionLookup(value:unknown,requestId:string):ExportSubmissionLookup{
  if(!object(value)||value.request_id!==requestId||!['not_found','pending','accepted','unavailable'].includes(String(value.state)))throw new Error('The local engine did not return a valid export-recovery result. Check Status & setup before trying again.');
  if(value.state==='accepted')return{request_id:requestId,state:'accepted',job:confirmedExportJob(value.job,requestId)};
  if(value.job!==null)throw new Error('The export-recovery result could not be confirmed. Your pending reference is kept.');
  return{request_id:requestId,state:value.state as ExportSubmissionState,job:null};
}
export function exportSubmissionForm(submission:ExportSubmission,file:File):FormData{
  const form=new FormData();form.set('request_id',submission.request_id);form.set('video',file);form.set('audio_id',submission.body.audio_id);form.set('trim_start',String(submission.body.trim_start));if(submission.body.trim_end!==null)form.set('trim_end',String(submission.body.trim_end));form.set('original_volume',String(submission.body.original_volume));form.set('burn_captions',String(submission.body.burn_captions));return form;
}
