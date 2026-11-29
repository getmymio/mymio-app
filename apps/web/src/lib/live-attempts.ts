import type {Donation} from './api';

export const attemptKey=(donation:Donation)=>donation.id+'/'+(donation.delivered_at??'');
export const expiredAlert=(donation:Donation)=>Date.parse(donation.expires_at??'')<=Date.now();
type Progress='intro'|'speech'|'finished';
const storageKey='mymio:overlay-playback:v1';
const recent=new Map<string,Progress>();
let restored=false;

export function playbackProgress(donation:Donation,scope:string){
  if(!restored){
    restored=true;
    try{
      const items:unknown=JSON.parse(sessionStorage.getItem(storageKey)??'[]');
      if(Array.isArray(items))for(const row of items.slice(-200)){
        if(Array.isArray(row)&&typeof row[0]==='string'&&['intro','speech','finished'].includes(row[1]))recent.set(row[0],row[1]);
      }
    }catch{/* Storage can be unavailable in an embedded source. */}
  }
  return donation.delivered_at?recent.get(scope+'/'+attemptKey(donation)):undefined;
}

export function rememberPlayback(donation:Donation,scope:string,state:Progress){
  if(!donation.delivered_at||playbackProgress(donation,scope)===state)return;
  const key=scope+'/'+attemptKey(donation);
  recent.delete(key);
  if(recent.size>=200)recent.delete(recent.keys().next().value!);
  recent.set(key,state);
  try{sessionStorage.setItem(storageKey,JSON.stringify([...recent]));}catch{/* In-page deduplication is still active. */}
}
