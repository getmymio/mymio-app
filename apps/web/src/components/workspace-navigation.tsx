'use client';

import {useEffect,useRef,useState} from 'react';
import {Activity,Clapperboard,Mic2,Radio,Grid2X2,FlaskConical,Globe2,MoreHorizontal,Settings2,CircleHelp,ArrowUpRight,X} from 'lucide-react';
import Link from './app-link';
import {application,appUrl} from '@/lib/application';
import {useInterfaceMode} from './interface-mode';
import type {View} from './workspace';
import {keepDialogTabInside,keepWorkspaceDialogFocus,lockWorkspaceScroll,restoreWorkspaceDialogFocus} from './workspace-dialog-focus';
import {enterGuideMenu} from '@/lib/tours/menu-entry';
import './workspace-navigation.css';

const observabilityItem={id:'observability',label:'Observability',short:'Observability',href:'/observability/',icon:Activity,group:'tools'} as const;
const items=[
  {id:'voices',label:'My voices',short:'My voices',href:'/voices/',icon:Mic2,group:'work'},
  {id:'streamer',label:'Streamer',short:'Streamer',href:'/streamer/',icon:Radio,group:'work'},
  {id:'launchpad',label:'Launchpad',short:'Launchpad',href:'/launchpad/board/',icon:Grid2X2,group:'work'},
  {id:'studio',label:'Studio',short:'Studio',href:'/studio/?tool=video',icon:Clapperboard,group:'work'},
  {id:'sandbox',label:'Speech sandbox',short:'Sandbox',href:'/sandbox/',icon:FlaskConical,group:'work'},
  {id:'models',label:'Voice models & training',short:'Voice models',href:'/models/',icon:Globe2,group:'tools'},
  observabilityItem,
] as const;
const available=()=>items.filter(item=>application!=='studio'||(item.id!=='streamer'&&item.id!=='launchpad'));
const selected=(id:string,view:View)=>view===id||(id==='streamer'&&['live','connections'].includes(view))||(id==='models'&&view==='training');

function DesktopNavigationLink({item,view}:{item:typeof items[number];view:View}){
  const active=selected(item.id,view);
  return <Link href={item.href} aria-label={item.label} title={item.label} aria-current={active?'page':undefined} className={`nav-item ${active?'active':''}`} onClick={event=>{
    if(event.button===0&&!event.defaultPrevented&&!event.metaKey&&!event.ctrlKey&&!event.altKey&&!event.shiftKey)enterGuideMenu(item.id,event.currentTarget);
  }}><item.icon size={18}/><span>{item.id==='models'?'Models & training':item.label}</span></Link>;
}

export function WorkspaceObservabilityLink({view}:{view:View}){
  return <DesktopNavigationLink item={observabilityItem} view={view}/>;
}

export function WorkspaceNavigation({view}:{view:View}){
  return <nav aria-label="Main navigation" className="desktop-workspace-navigation">
    {(['work','tools'] as const).map(group=><div className="workspace-navigation-group" key={group} role="group" aria-labelledby={`navigation-${group}`}>
      <p className="nav-label" id={`navigation-${group}`}>{group==='work'?'YOUR WORKSPACE':'VOICE TOOLS'}</p>
      {available().filter(item=>item.group===group&&(application!=='live'||item.id!=='observability')).map(item=><DesktopNavigationLink key={item.id} item={item} view={view}/>)}
    </div>)}
  </nav>;
}

function MoreNavigation({view,onClose,onHelp}:{view:View;onClose:()=>void;onHelp:()=>void}){
  const dialog=useRef<HTMLDialogElement>(null);
  const {advanced}=useInterfaceMode();
  useEffect(()=>{
    const previous=document.querySelector<HTMLButtonElement>('.mobile-primary-navigation button[aria-haspopup="dialog"]')??(document.activeElement instanceof HTMLElement?document.activeElement:null);
    const popup=dialog.current;
    const returnUrl=window.location.href;
    const unlock=lockWorkspaceScroll();
    popup?.showModal();
    return()=>{
      popup?.close();unlock();
      restoreWorkspaceDialogFocus(previous,returnUrl);
    };
  },[]);
  useEffect(()=>{keepWorkspaceDialogFocus(dialog.current);},[advanced]);
  return <dialog ref={dialog} id="workspace-more-navigation" className="workspace-more-dialog" aria-labelledby="workspace-more-title" onCancel={event=>{event.preventDefault();onClose();}} onKeyDown={event=>{
    if(event.key==='Tab'&&keepDialogTabInside(event.currentTarget,event.shiftKey))event.preventDefault();
  }} onClick={event=>{
    if(event.target!==dialog.current)return;
    const bounds=dialog.current.getBoundingClientRect();
    if(event.clientX<bounds.left||event.clientX>bounds.right||event.clientY<bounds.top||event.clientY>bounds.bottom)onClose();
  }}>
    <div className="workspace-more-heading"><div><h2 id="workspace-more-title">More tools & settings</h2><p>Models, workspace preferences and help.</p></div><button type="button" className="icon-button" onClick={onClose} aria-label="Close more navigation"><X size={20}/></button></div>
    <nav aria-label="More navigation">
      {available().filter(item=>item.group==='tools'&&(!('advanced' in item)||advanced)).map(item=><Link key={item.id} href={item.href} aria-label={item.label} aria-describedby={`more-${item.id}-help`} aria-current={selected(item.id,view)?'page':undefined} onClick={onClose}><item.icon size={19}/><span>{item.label}<small id={`more-${item.id}-help`}>{item.id==='models'?'Manage speech models and fine-tuning':'Follow operation progress and search local logs'}</small></span><ArrowUpRight size={15}/></Link>)}
      <Link href="/settings/" aria-label="Settings" aria-describedby="more-settings-help" aria-current={view==='settings'?'page':undefined} onClick={onClose}><Settings2 size={19}/><span>Settings<small id="more-settings-help">Hardware, performance, speech defaults and privacy</small></span><ArrowUpRight size={15}/></Link>
      <button type="button" aria-label="Help and getting started" aria-describedby="more-help-description" onClick={()=>{onClose();onHelp();}}><CircleHelp size={19}/><span>Help & getting started<small id="more-help-description">Find your next step in Live or Studio</small></span></button>
    </nav>
    {!advanced&&<p className="workspace-more-note">Fine-tuning is available in Advanced view. Use the Simple / Advanced switch above any screen.</p>}
    {application!=='workspace'&&<a className="workspace-more-app" href={appUrl(application==='studio'?'live':'studio')}><ArrowUpRight size={16}/>Open {application==='studio'?'Mymio Live':'Mymio Studio'}</a>}
  </dialog>;
}

export function MobileWorkspaceNavigation({view,onHelp,ready}:{view:View;onHelp:()=>void;ready:boolean}){
  const [more,setMore]=useState(false);
  useEffect(()=>{const resize=()=>{if(window.innerWidth>650)setMore(false);};window.addEventListener('resize',resize);return()=>window.removeEventListener('resize',resize);},[]);
  return <>
    <nav className="mobile-primary-navigation" aria-label="Mobile navigation">
      {available().filter(item=>item.group==='work').map(item=><Link key={item.id} href={item.href} aria-label={item.label} aria-current={selected(item.id,view)?'page':undefined} className={selected(item.id,view)?'active':''}><item.icon size={20}/><span>{item.short}</span></Link>)}
      <button type="button" aria-label="More tools and settings" aria-haspopup="dialog" aria-controls={more?'workspace-more-navigation':undefined} aria-expanded={more} className={['models','training','settings','observability'].includes(view)?'active':''} disabled={!ready} onClick={()=>setMore(true)}><MoreHorizontal size={22}/><span>More</span></button>
    </nav>
    {more&&<MoreNavigation view={view} onClose={()=>setMore(false)} onHelp={onHelp}/>}
  </>;
}
