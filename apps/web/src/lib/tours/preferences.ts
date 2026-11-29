import {useSyncExternalStore} from 'react';

export const AUTO_GUIDES_KEY='mymio:guides:v1:automatic';
const seenPrefix='mymio:guides:v1:seen:';
const fallbackPrefix='mymio:guide-fallback:';
const screenSlug=/^[a-z0-9][a-z0-9_.:-]{0,95}$/i;
const unsaved=new Map<string,string>();
const listeners=new Set<()=>void>();
export type GuidePersistence='browser'|'tab'|'page';

function read(key:string):string|null{
  if(typeof window==='undefined')return null;
  const latest=unsaved.get(key);
  if(latest!==undefined)return latest;
  // A previous write in this tab may have failed because localStorage was full.
  // Its session copy supersedes the older value until a permanent write succeeds.
  try{
    const fallback=window.sessionStorage.getItem(fallbackPrefix+key);
    if(fallback!==null)return fallback;
  }catch{/* Some browser configurations block both stores. */}
  try{return window.localStorage.getItem(key);}catch{return null;}
}

function clearFallback(key:string){
  unsaved.delete(key);
  try{window.sessionStorage.removeItem(fallbackPrefix+key);}catch{/* In-memory state already updated. */}
}

function emit(){for(const listener of listeners)listener();}

function write(key:string,value:string):GuidePersistence{
  let persistence:GuidePersistence='browser';
  try{
    window.localStorage.setItem(key,value);
    clearFallback(key);
  }catch{
    unsaved.set(key,value);
    try{window.sessionStorage.setItem(fallbackPrefix+key,value);persistence='tab';}
    catch{persistence='page';}
  }
  emit();
  return persistence;
}

function onStorage(event:StorageEvent){
  try{if(event.storageArea&&event.storageArea!==window.localStorage)return;}
  catch{return;}
  if(event.key===null){
    unsaved.clear();
    try{
      // Only discard our own session fallbacks on a cross-tab storage reset.
      for(let i=window.sessionStorage.length-1;i>=0;i--){
        const key=window.sessionStorage.key(i);
        if(key?.startsWith(fallbackPrefix))window.sessionStorage.removeItem(key);
      }
    }catch{/* A fresh read still works with blocked session storage. */}
  }else if(event.key===AUTO_GUIDES_KEY||event.key.startsWith(seenPrefix))clearFallback(event.key);
  else return;
  emit();
}

export function subscribeGuidePreferences(listener:()=>void){
  if(listeners.size===0)window.addEventListener('storage',onStorage);
  listeners.add(listener);
  return ()=>{
    listeners.delete(listener);
    if(listeners.size===0)window.removeEventListener('storage',onStorage);
  };
}

export function automaticGuidesEnabled(){return read(AUTO_GUIDES_KEY)!=='off';}
export function setAutomaticGuidesEnabled(enabled:boolean){return write(AUTO_GUIDES_KEY,enabled?'on':'off');}
const defaultEnabled=()=>true;
export function useAutomaticGuides(){return useSyncExternalStore(subscribeGuidePreferences,automaticGuidesEnabled,defaultEnabled);}

// Each static screen gets its own key. Two tabs visiting different screens
// can mark them concurrently without overwriting each other's history.
export function hasSeenGuide(screenKey:string){
  return screenSlug.test(screenKey)&&read(seenPrefix+screenKey)==='1';
}
export function markGuideSeen(screenKey:string){
  if(screenSlug.test(screenKey)&&!hasSeenGuide(screenKey))write(seenPrefix+screenKey,'1');
}
