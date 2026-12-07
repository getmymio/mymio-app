'use client';

import {useEffect,useRef,useState,type MouseEvent} from 'react';
import {Activity,ChevronDown,Mic2,Radio,Puzzle,FlaskConical,Globe2,MoreHorizontal,Settings2,CircleHelp,ArrowUpRight,X} from 'lucide-react';
import Link from './app-link';
import {application} from '@/lib/application';
import {addOnIcons,canOpenAddOn} from '@/lib/add-ons';
import {useAddOns} from './add-ons-context';
import {useInterfaceMode} from './interface-mode';
import type {View} from './workspace';
import {keepDialogTabInside,keepWorkspaceDialogFocus,lockWorkspaceScroll,restoreWorkspaceDialogFocus} from './workspace-dialog-focus';
import {enterGuideMenu} from '@/lib/tours/menu-entry';
import type {WorkspaceMenu} from '@/lib/tours/types';
import './workspace-navigation.css';

const observabilityItem={id:'observability',label:'Observability',short:'Observability',href:'/observability/',icon:Activity,group:'tools'} as const;
const addOnsItem={id:'addons',label:'Add-ons',short:'Add-ons',href:'/addons/',icon:Puzzle} as const;
const items=[
  {id:'voices',label:'My voices',short:'My voices',href:'/voices/',icon:Mic2,group:'work'},
  {id:'streamer',label:'Streamer',short:'Streamer',href:'/streamer/',icon:Radio,group:'work'},
  {id:'sandbox',label:'Speech sandbox',short:'Sandbox',href:'/sandbox/',icon:FlaskConical,group:'work'},
  {id:'models',label:'Voice models & training',short:'Voice models',href:'/models/',icon:Globe2,group:'tools'},
  observabilityItem,
] as const;
const selected=(id:string,view:View)=>view===id||(id==='streamer'&&['live','connections'].includes(view))||(id==='models'&&view==='training');

function guideArrival(id: WorkspaceMenu, event: MouseEvent<HTMLAnchorElement>) {
  if (event.button === 0 && !event.defaultPrevented && !event.metaKey && !event.ctrlKey && !event.altKey && !event.shiftKey) {
    enterGuideMenu(id, event.currentTarget);
  }
}

function DesktopNavigationLink({item,view}:{item:typeof items[number] | typeof addOnsItem;view:View}){
  const active=selected(item.id,view);
  return <Link href={item.href} aria-label={item.label} title={item.label} aria-current={active?'page':undefined}
    className={`nav-item ${active?'active':''}`} onClick={event=>guideArrival(item.id,event)}>
    <item.icon size={18} aria-hidden="true"/><span>{item.id==='models'?'Models & training':item.label}</span>
  </Link>;
}

const shortcutPreference = 'mymio:add-on-shortcuts-collapsed';

function WorkspaceAddOns({view}: {view: View}) {
  const {extensions} = useAddOns();
  const openable = extensions?.filter(canOpenAddOn) ?? [];
  const [expanded, setExpanded] = useState(true);
  useEffect(() => {
    try { setExpanded(localStorage.getItem(shortcutPreference) !== 'true'); } catch {}
  }, []);

  function toggleShortcuts() {
    const next = !expanded;
    setExpanded(next);
    try { localStorage.setItem(shortcutPreference, String(!next)); } catch {}
  }

  return <div className="workspace-navigation-group workspace-add-ons" role="group" aria-label="Add-ons">
    <div className="workspace-add-ons-row">
      <DesktopNavigationLink item={addOnsItem} view={view}/>
      {openable.length > 0 && <button type="button" className="workspace-add-ons-toggle"
        aria-label={expanded ? 'Hide installed add-ons' : 'Show installed add-ons'}
        title={expanded ? 'Hide installed add-ons' : 'Show installed add-ons'}
        aria-expanded={expanded} aria-controls="workspace-add-on-shortcuts" onClick={toggleShortcuts}>
        <ChevronDown size={16} aria-hidden="true"/>
      </button>}
    </div>
    {openable.length > 0 && <ul id="workspace-add-on-shortcuts" className="workspace-add-on-links" hidden={!expanded}>
      {openable.map(extension => {
        const Icon = addOnIcons(extension.id);
        const active = selected(extension.id, view);
        return <li key={extension.id}>
          <a href={extension.open_path} title={extension.name} aria-current={active ? 'page' : undefined}
            className={`nav-item ${active ? 'active' : ''}`} onClick={event=>{
              const id=extension.id;
              if (id==='launchpad' || id==='studio') guideArrival(id,event);
            }}>
            <Icon size={16} aria-hidden="true"/><span>{extension.name}</span>
          </a>
        </li>;
      })}
    </ul>}
  </div>;
}

export function WorkspaceObservabilityLink({view}:{view:View}){
  return <DesktopNavigationLink item={observabilityItem} view={view}/>;
}

export function WorkspaceNavigation({view}:{view:View}){
  return <nav aria-label="Main navigation" className="desktop-workspace-navigation">
    <div className="workspace-navigation-group" role="group" aria-labelledby="navigation-work">
      <p className="nav-label" id="navigation-work">YOUR WORKSPACE</p>
      {items.filter(item=>item.group==='work').map(item=><DesktopNavigationLink key={item.id} item={item} view={view}/>)}
    </div>
    <WorkspaceAddOns view={view}/>
    <div className="workspace-navigation-group" role="group" aria-labelledby="navigation-tools">
      <p className="nav-label" id="navigation-tools">VOICE TOOLS</p>
      {items.filter(item=>item.group==='tools'&&(application!=='live'||item.id!=='observability')).map(item=><DesktopNavigationLink key={item.id} item={item} view={view}/>)}
    </div>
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
      {items.filter(item=>item.group==='tools'&&(!('advanced' in item)||advanced)).map(item=><Link key={item.id} href={item.href} aria-label={item.label} aria-describedby={`more-${item.id}-help`} aria-current={selected(item.id,view)?'page':undefined} onClick={onClose}><item.icon size={19}/><span>{item.label}<small id={`more-${item.id}-help`}>{item.id==='models'?'Manage speech models and fine-tuning':'Follow operation progress and search local logs'}</small></span><ArrowUpRight size={15}/></Link>)}
      <Link href="/settings/" aria-label="Settings" aria-describedby="more-settings-help" aria-current={view==='settings'?'page':undefined} onClick={onClose}><Settings2 size={19}/><span>Settings<small id="more-settings-help">Hardware, performance, speech defaults and privacy</small></span><ArrowUpRight size={15}/></Link>
      <button type="button" aria-label="Help and getting started" aria-describedby="more-help-description" onClick={()=>{onClose();onHelp();}}><CircleHelp size={19}/><span>Help & getting started<small id="more-help-description">Set up Mymio and find your tools</small></span></button>
    </nav>
    {!advanced&&<p className="workspace-more-note">Fine-tuning is available in Advanced view. Use the Simple / Advanced switch above any screen.</p>}
  </dialog>;
}

export function MobileWorkspaceNavigation({view,onHelp,ready}:{view:View;onHelp:()=>void;ready:boolean}){
  const [more,setMore]=useState(false);
  useEffect(()=>{const resize=()=>{if(window.innerWidth>650)setMore(false);};window.addEventListener('resize',resize);return()=>window.removeEventListener('resize',resize);},[]);
  return <>
    <nav className="mobile-primary-navigation" aria-label="Mobile navigation">
      {[...items.filter(item=>item.group==='work'),addOnsItem].map(item=>
        <Link key={item.id} href={item.href} aria-label={item.label} aria-current={selected(item.id,view)?'page':undefined}
          className={selected(item.id,view)?'active':''} onClick={event=>guideArrival(item.id,event)}>
          <item.icon size={20} aria-hidden="true"/><span>{item.short}</span>
        </Link>)}
      <button type="button" aria-label="More tools and settings" aria-haspopup="dialog" aria-controls={more?'workspace-more-navigation':undefined} aria-expanded={more} className={['models','training','settings','observability'].includes(view)?'active':''} disabled={!ready} onClick={()=>setMore(true)}><MoreHorizontal size={22}/><span>More</span></button>
    </nav>
    {more&&<MoreNavigation view={view} onClose={()=>setMore(false)} onHelp={onHelp}/>}
  </>;
}
