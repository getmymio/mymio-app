'use client';

import {useEffect, useRef, useState, type KeyboardEvent} from 'react';
import {
  Activity, AudioLines, Camera, ChevronRight, Cpu, FlaskConical, Headphones, Link2,
  ListChecks, MessageSquare, Mic2, MonitorPlay, Puzzle, Radio, Search,
  Palette, Settings2, ShieldCheck, SlidersHorizontal, Upload, Video, X, type LucideIcon,
} from 'lucide-react';
import Link from './app-link';
import {useAddOns} from './add-ons-context';
import {useHeart} from './heart-context';
import {addOnIcons, canOpenAddOn} from '@/lib/add-ons';
import {lockWorkspaceScroll, restoreWorkspaceDialogFocus} from './workspace-dialog-focus';

type Destination = {
  label: string;
  section: string;
  href: string;
  icon: LucideIcon;
  keywords?: string;
  external?: boolean;
};

const tools: Destination[] = [
  {label:'My voices', section:'Library', href:'/voices/', icon:Mic2, keywords:'profiles collection'},
  {label:'Record a voice', section:'My voices', href:'/voices/?section=create', icon:Mic2, keywords:'new add microphone'},
  {label:'Upload audio', section:'My voices', href:'/voices/?section=create&source=upload', icon:Upload, keywords:'add wav file sample'},
  {label:'Import YouTube or media', section:'My voices', href:'/voices/?section=create&source=media', icon:Video, keywords:'add video link split'},
  {label:'Recordings', section:'My voices', href:'/voices/?section=recordings', icon:Headphones, keywords:'samples reference'},
  {label:'Review generated audio', section:'My voices', href:'/voices/?section=review', icon:AudioLines, keywords:'tune repair'},
  {label:'Speech sandbox', section:'Workspace', href:'/sandbox/', icon:FlaskConical, keywords:'private test preview greenroom tts donation'},
  {label:'Dashboard', section:'Streamer', href:'/streamer/', icon:Radio, keywords:'alerts live'},
  {label:'Review queue', section:'Streamer', href:'/streamer/?tab=queue', icon:ListChecks, keywords:'held donations playback'},
  {label:'Facecast', section:'Streamer', href:'/streamer/?tab=facecast', icon:Camera, keywords:'avatars effects camera'},
  {label:'Connections', section:'Streamer', href:'/streamer/?tab=connections', icon:Link2, keywords:'providers donation OBS'},
  {label:'Voice rules', section:'Streamer', href:'/streamer/?tab=voices', icon:AudioLines},
  {label:'Chat persona', section:'Streamer', href:'/streamer/?tab=chat', icon:MessageSquare, keywords:'personality responses'},
  {label:'Donation analysis', section:'Streamer', href:'/streamer/?tab=analysis', icon:SlidersHorizontal, keywords:'text pronunciation emotes'},
  {label:'Moderation', section:'Streamer', href:'/streamer/?tab=moderation', icon:ShieldCheck, keywords:'filters'},
  {label:'Overlay & OBS', section:'Streamer', href:'/streamer/?tab=overlay', icon:MonitorPlay, keywords:'layout alerts design'},
  {label:'Speech models', section:'Voice tools', href:'/models/', icon:Cpu, keywords:'download install'},
  {label:'Fine-tuning', section:'Voice tools', href:'/models/?tab=training', icon:SlidersHorizontal, keywords:'training dataset'},
  {label:'Add-ons', section:'Workspace', href:'/addons/', icon:Puzzle, keywords:'extensions install'},
  {label:'Settings', section:'Workspace', href:'/settings/', icon:Settings2, keywords:'status setup'},
  {label:'Appearance', section:'Settings', href:'/settings/#appearance', icon:Palette, keywords:'theme color colour scheme light dark warm'},
  {label:'Performance', section:'Settings', href:'/settings/#processing', icon:Cpu, keywords:'processor CPU GPU memory hardware'},
  {label:'Speech defaults', section:'Settings', href:'/settings/#voice-expression', icon:SlidersHorizontal, keywords:'expression'},
  {label:'Data & privacy', section:'Settings', href:'/settings/#local-data', icon:ShieldCheck, keywords:'storage'},
  {label:'Logs & progress', section:'Settings', href:'/settings/#observability-settings', icon:Activity},
  {label:'Observability', section:'Workspace', href:'/observability/', icon:Activity, keywords:'logs history activity'},
];

function normalize(value: string) {
  return value.toLowerCase().normalize('NFKD').replace(/\p{Mark}/gu,'').replaceAll('ł','l').trim();
}

export function WorkspaceJump() {
  const [open, setOpen] = useState(false);
  const trigger = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    function shortcut(event: globalThis.KeyboardEvent) {
      if (!(event.ctrlKey || event.metaKey) || event.altKey || event.shiftKey || event.repeat ||
          event.defaultPrevented || event.key.toLowerCase() !== 'k' || event.isComposing) return;
      if (document.querySelector('dialog[open], [aria-modal="true"]:not([hidden])') ||
          (event.target instanceof HTMLElement && (event.target.isContentEditable || event.target.matches('input,textarea,select')))) return;
      event.preventDefault();
      trigger.current?.click();
    }
    window.addEventListener('keydown', shortcut);
    return () => window.removeEventListener('keydown', shortcut);
  }, []);
  return <>
    <button ref={trigger} className="jump-trigger" type="button" aria-label="Find tools and voices"
      title="Find tools and voices" aria-haspopup="dialog" aria-keyshortcuts="Control+k Meta+k" onClick={() => setOpen(true)}>
      <Search size={17}/><span>Find tools and voices</span><kbd>Ctrl K</kbd>
    </button>
    {open && <JumpDialog close={() => setOpen(false)}/>}
  </>;
}

function JumpDialog({close}: {close: () => void}) {
  const {profiles} = useHeart();
  const {extensions} = useAddOns();
  const dialog = useRef<HTMLDialogElement>(null);
  const search = useRef<HTMLInputElement>(null);
  const [query, setQuery] = useState('');
  useEffect(() => {
    const node = dialog.current!;
    const previous = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const url = window.location.href;
    const release = lockWorkspaceScroll();
    node.showModal();
    search.current?.focus();
    return () => {node.close(); release(); restoreWorkspaceDialogFocus(previous, url);};
  }, []);
  const text = normalize(query);
  const terms = text.split(/\s+/);
  const all: Destination[] = [
    ...tools.slice(0,1),
    ...(extensions ?? []).filter(canOpenAddOn).map(item => ({
      label:item.name, section:'Installed add-on', href:item.open_path, external:true,
      keywords:item.id==='studio'?'video editor clip farm twitch vod':item.description, icon:addOnIcons(item.id),
    })),
    ...tools.slice(1),
    ...profiles.map(profile => ({
      label:profile.name, section:'Saved voice', icon:Mic2, href:'/voices/#voice-profile-'+encodeURIComponent(profile.id),
    })),
  ];
  const results = text ? all.filter(item => {
    const tokens = normalize([item.label,item.section,item.keywords].join(' '));
    return terms.every(term => tokens.includes(term));
  }).sort((a,b) => Number(normalize(b.label).startsWith(text)) - Number(normalize(a.label).startsWith(text))) : all;

  function navigate(event: KeyboardEvent<HTMLDialogElement>) {
    if (event.nativeEvent.isComposing) return;
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      close();
      return;
    }
    const list = Array.from(dialog.current!.querySelectorAll<HTMLAnchorElement>('a'));
    if (!list.length) return;
    const index = list.indexOf(document.activeElement as HTMLAnchorElement);
    if (event.key === 'Enter' && event.target === search.current) {
      event.preventDefault();
      list[0].click();
    } else if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      if (index === 0 && event.key === 'ArrowUp') search.current?.focus();
      else list[event.key === 'ArrowDown' ? (index+1)%list.length : index < 0 ? list.length-1 : index-1].focus();
    }
  }

  return <dialog ref={dialog} className="jump-dialog" aria-label="Find tools and voices" onKeyDown={navigate}
    onCancel={close} onClick={event => {if (event.target === event.currentTarget) close();}}>
    <div className="jump-content">
      <div className="jump-search">
        <Search size={20}/>
        <input ref={search} type="search" aria-label="Search tools, add-ons and saved voices"
          placeholder="Search tools, add-ons and saved voices" value={query} onChange={event => {
            setQuery(event.target.value);
            dialog.current?.querySelector('.jump-list')?.scrollTo(0,0);
          }}/>
        <button type="button" className="icon-button" aria-label="Close search" onClick={close}><X/></button>
      </div>
      <div className="jump-list">
        {results.map(({label,href,icon:Icon,section,external}) => {
          const Result = external ? 'a' : Link;
          return <Result key={href} href={href} onClick={close}>
            <Icon size={18}/><strong>{label}</strong><span>{section}</span><ChevronRight size={15}/>
          </Result>;
        })}
        {!results.length && <p role="status">No matches. Try a tool name or part of a voice name.</p>}
      </div>
      <footer><span role="status">{results.length} {results.length===1?'result':'results'}</span>
        <span>Arrow keys to move</span><span>Enter to open</span><span>Esc to close</span>
      </footer>
    </div>
  </dialog>;
}
