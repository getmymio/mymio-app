import {mediaUrl,type Job} from './api';

export const MAX_VOICE_PACKAGE_BYTES=256*1024*1024;
export type VoicePackageMode='export'|'import';
export type VoicePackageResult={download_url?:string;filename?:string;profile_count?:number;reference_count?:number;warnings?:string[];imported_profile_ids?:string[]};
export type VoicePackageWritable={write:(data:Uint8Array)=>Promise<void>;close:()=>Promise<void>;abort?:()=>Promise<void>};
export type VoicePackageDestination={name:string;createWritable:()=>Promise<VoicePackageWritable>};
type SavePicker=(options:{suggestedName:string;types:{description:string;accept:Record<string,string[]>}[]})=>Promise<VoicePackageDestination>;

export const packageRunning=(job:Job|null)=>Boolean(job&&['queued','running'].includes(job.status));
export const packageResult=(job:Job|null):VoicePackageResult=>job?.result as VoicePackageResult??{};
export const packageRequestId=()=>crypto.randomUUID().replaceAll('-','');
export const packageFilename=()=>`mymio-voices-${new Date().toISOString().slice(0,10)}.zip`;
export const packagePicker=()=>typeof window==='undefined'?undefined:(window as Window&{showSaveFilePicker?:SavePicker}).showSaveFilePicker;
export const pickerCancelled=(failure:unknown)=>failure instanceof DOMException&&failure.name==='AbortError';
export function pickPackageDestination(filename:string){
  const picker=packagePicker();
  return picker?picker.call(window,{suggestedName:filename,types:[{description:'Mymio voice package',accept:{'application/zip':['.zip']}}]}):Promise.resolve(null);
}
export function packageProblem(failure:unknown):string{
  const name=failure&&typeof failure==='object'&&'name' in failure?String(failure.name):'';
  const fileProblems:Record<string,string>={
    NotAllowedError:'The browser could not access that save location. Choose another folder, or allow file access when the browser asks.',
    SecurityError:'The browser did not allow the Save dialog. Open Mymio in Chrome or Edge on this computer and try again.',
    NotFoundError:'The chosen file or folder is no longer available. Choose a save location again.',
    QuotaExceededError:'There is not enough free space to save this ZIP. Free some space or choose another drive.',
    NoModificationAllowedError:'The chosen location is read-only or the file is in use. Close the file or choose another folder.',
    InvalidStateError:'The chosen save file is no longer available. Choose a save location again.',
    NetworkError:'The ZIP download was interrupted. Keep Mymio open and try saving again.',
    UnknownError:'The browser could not write the ZIP. Choose another folder and try again.',
  };
  return fileProblems[name]??(failure instanceof Error?failure.message:'Mymio could not finish this voice transfer. Your existing voices are kept.');
}

/** The chosen file is committed only after the complete ZIP has been written. */
export async function saveVoicePackage(job:Job,destination:VoicePackageDestination|null,onProgress:(value:number|null)=>void,signal:AbortSignal):Promise<'saved'|'started'>{
  const address=mediaUrl(`/api/voice-packages/exports/${encodeURIComponent(job.id)}`);
  let writable:VoicePackageWritable|null=null;
  let response:Response|null=null;
  try{
    response=await fetch(address,{signal});
    if(!response.ok){
      const body=await response.json().catch(()=>null);
      throw Object.assign(new Error(typeof body?.detail==='string'?body.detail:'The ZIP is not available to download. Create the export again.'),{status:response.status});
    }
    if(!destination){
      // Check availability without buffering a large ZIP in browser memory.
      // The browser then owns its normal attachment download and save dialog.
      await response.body?.cancel();
      if(signal.aborted)throw new DOMException('The file save was stopped.','AbortError');
      const link=document.createElement('a');link.href=address;link.download=packageResult(job).filename??packageFilename();
      document.body.appendChild(link);link.click();link.remove();return 'started';
    }
    writable=await destination.createWritable();
    const total=Number(response.headers.get('Content-Length'));
    let received=0;
    if(response.body){
      const reader=response.body.getReader();
      try{
        while(true){
          const {done,value}=await reader.read();if(done)break;
          if(signal.aborted)throw new DOMException('The file save was stopped.','AbortError');
          await writable.write(value);received+=value.byteLength;
          onProgress(Number.isFinite(total)&&total>0?Math.min(100,100*received/total):null);
        }
      }finally{reader.releaseLock();}
    }else{
      const bytes=new Uint8Array(await response.arrayBuffer());
      if(signal.aborted)throw new DOMException('The file save was stopped.','AbortError');
      await writable.write(bytes);received=bytes.byteLength;
    }
    if(!received)throw new Error('The downloaded ZIP was empty. Create the export again.');
    if(Number.isFinite(total)&&total>0&&received!==total)throw new Error('The ZIP download stopped before the whole file arrived. Please save it again.');
    if(signal.aborted)throw new DOMException('The file save was stopped.','AbortError');
    await writable.close();writable=null;onProgress(100);return 'saved';
  }catch(failure){
    await response?.body?.cancel().catch(()=>{});
    if(writable)await writable.abort?.().catch(()=>{});
    if(signal.aborted)throw new DOMException('The file save was stopped.','AbortError');
    if([404,410].includes((failure as {status?:number})?.status??0))throw new Error(`${packageProblem(failure)} Create another export to get a fresh ZIP.`);
    throw new Error(`${packageProblem(failure)} The ZIP is still ready in Mymio; choose another save location to try again.`);
  }
}
