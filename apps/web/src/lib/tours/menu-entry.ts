import type {WorkspaceMenu} from './types';

const key='mymio:guide-menu-entry';
export const menuEvent='mymio:guide-menu-navigation';
type Entry={view:WorkspaceMenu;path:string;at:number};
let pending:Entry|null=null;

// Keep a sidebar arrival separate from a directly linked tab. The short-lived
// copy also works when navigation loads a different static document.
export function enterGuideMenu(view:WorkspaceMenu,link:HTMLAnchorElement){
  const target=new URL(link.href);
  if(target.origin!==location.origin)return;
  pending={view,path:target.pathname,at:Date.now()};
  try{sessionStorage.setItem(key,JSON.stringify(pending));}catch{/* The in-document route can still use the entry. */}
  window.dispatchEvent(new Event(menuEvent));
}
export function takeGuideMenu(view:string):WorkspaceMenu|undefined{
  let entry=pending;
  try{if(!entry)entry=JSON.parse(sessionStorage.getItem(key)??'null') as Entry|null;}catch{/* Storage is optional. */}
  if(!entry||entry.view!==view||entry.path!==location.pathname)return;
  pending=null;
  try{sessionStorage.removeItem(key);}catch{/* Already cleared from memory. */}
  if(Date.now()-entry.at<30000)return entry.view;
}
