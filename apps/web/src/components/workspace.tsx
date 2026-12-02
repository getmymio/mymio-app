'use client';
import Link from '@/components/app-link';
import dynamic from 'next/dynamic';
import { application, applicationName, appUrl } from '@/lib/application';
import { useCallback, useEffect, useRef, useState } from 'react';
import {Heart,useHeart} from './heart-context';
export {useHeart} from './heart-context';
import { AudioLines, Radio, LayoutGrid, ArrowUpRight, PanelLeftClose, CircleHelp, Check, X, RefreshCw, Monitor, Settings2,FlaskConical,Sparkles } from 'lucide-react';
import { API, api, type Checkpoint, type Reference, type Profile, type Health } from '@/lib/api';
import {MYMIO_RELEASE_TAG} from '@/lib/release';
import {pollWhileVisible} from '@/lib/visible-polling';
import './workspace-review.css';
const Studio = dynamic(() => import('./studio-workspace').then(module => module.StudioWorkspace),{loading:()=> <div className="workspace-loading" role="status"><AudioLines size={22}/><p>Opening Studio…</p></div>});
const Streamer = dynamic(() => import('./streamer').then(module => module.Streamer),{loading:()=> <div className="workspace-loading" role="status"><Radio size={22}/><p>Opening Streamer…</p></div>});
const Launchpad = dynamic(() => import('./launchpad').then(module => module.Launchpad),{loading:()=> <p className="workspace-loading" role="status">Opening Launchpad…</p>});
const SpeechSandbox = dynamic(() => import('./speech-sandbox').then(module => module.SpeechSandbox),{loading:()=> <div className="workspace-loading" role="status"><FlaskConical size={22}/><p>Opening the speech sandbox…</p></div>});
import { Settings } from './tools';
import {VoiceLibrary} from './voice-library';
import {VoiceModelWorkspace} from './voice-model-workspace';
import { HelpDialog } from './help-dialog';
import {SetupWizard} from './setup-wizard';
import {TourLauncher} from './tours/tour-launcher';
import {WorkspaceGuideContext} from './tours/dialog-tour-launcher';
import {InterfaceModeProvider,InterfaceModeSwitch,useInterfaceMode} from './interface-mode';
import {WorkspaceNavigation,WorkspaceObservabilityLink,MobileWorkspaceNavigation} from './workspace-navigation';
import {SetupRepairLink} from './setup-continuation';
import {ObservabilityFooterSlot,ObservabilityProvider,ObservabilityToggle} from './observability-provider';
import {LiveQueueDock,LiveQueueLauncher} from './live-queue-launcher';
import {WorkspaceVoiceCommand} from './workspace-voice-command';
import './workspace-width.css';
import './ux-journey.css';
import './visual-system.css';
const ObservabilityPage=dynamic(()=>import('./observability-page').then(module=>module.ObservabilityPage),{loading:()=> <p className="workspace-loading" role="status">Opening Observability…</p>});

export type View = 'studio' | 'streamer' | 'live' | 'launchpad' | 'voices' | 'models' | 'training' | 'connections' | 'settings'|'sandbox'|'observability';
const titles: Record<View, string> = { voices: 'My Voices', studio:'Studio', streamer: 'Streamer', live: 'Streamer', launchpad:'Launchpad', connections: 'Streamer', models: 'Voice models & training', training: 'Voice models & training', settings: 'Settings',sandbox:'Speech Sandbox',observability:'Observability' };
let rememberedQueueOpen=false;

export function Workspace({view='voices'}:{view?:View}) {
  return <InterfaceModeProvider><WorkspaceContent view={view}/></InterfaceModeProvider>;
}

function WorkspaceContent({view}:{view:View}) {
  const [mediaActive,setMediaActive]=useState(false);
  const [queueOpen,updateQueueOpen]=useState(false);
  const setQueueOpen=useCallback((open:boolean)=>{rememberedQueueOpen=open;updateQueueOpen(open);},[]);
  const {mode}=useInterfaceMode();
  const [health, setHealth] = useState<Health | null>(null);
  const [checkpoints, setCheckpoints] = useState<Checkpoint[]>([]), [references, setReferences] = useState<Reference[]>([]), [profiles, setProfiles] = useState<Profile[]>([]);
  const [toast, setToast] = useState<{ message: string; error: boolean } | null>(null);
  const [toastHover, setToastHover] = useState(false), [toastFocus, setToastFocus] = useState(false);
  const [wizard, setWizard] = useState(false), [wizardChecked,setWizardChecked]=useState(false);
  const [watchingGuide,setWatchingGuide]=useState(false);
  const [help, setHelp] = useState(false), [collapsed, setCollapsed] = useState(false), [navReady, setNavReady] = useState(false);
  const [refreshing, setRefreshing] = useState(true), [connection, setConnection] = useState<'checking' | 'online' | 'offline'>('checking');
  const [resourceError, setResourceError] = useState<string | null>(null);
  const mounted = useRef(true), sequence = useRef(0), request = useRef<AbortController | null>(null);
  const notify = useCallback((message: string, error = false) => setToast({ message, error }), []);
  const refresh = useCallback(async () => {
    const version = ++sequence.current;
    request.current?.abort();
    const controller = new AbortController(); request.current = controller;
    const timeout = setTimeout(() => controller.abort(), 8000);
    setRefreshing(true);
    try {
      const report = await api<Health>('/api/health', { signal: controller.signal });
      if (!mounted.current || version !== sequence.current) return;
      setHealth(report); setConnection('online');
      const result = await Promise.allSettled([
        api<Checkpoint[]>('/api/checkpoints', { signal: controller.signal }),
        api<Reference[]>('/api/references', { signal: controller.signal }),
        api<Profile[]>('/api/profiles', { signal: controller.signal }),
      ]);
      if (!mounted.current || version !== sequence.current) return;
      const failed: string[] = [];
      if (result[0].status === 'fulfilled') setCheckpoints(result[0].value); else failed.push('speech models');
      if (result[1].status === 'fulfilled') setReferences(result[1].value); else failed.push('reference recordings');
      if (result[2].status === 'fulfilled') setProfiles(result[2].value); else failed.push('voice profiles');
      setResourceError(failed.length ? `Heart is connected, but ${failed.join(' and ')} could not be refreshed. Your last loaded lists are kept.` : null);
    } catch {
      if (!mounted.current || version !== sequence.current) return;
      setHealth(null); setConnection('offline'); setResourceError(null);
    } finally {
      clearTimeout(timeout);
      if (mounted.current && version === sequence.current) setRefreshing(false);
    }
  }, []);
  useEffect(() => {
    mounted.current = true;
    const stop=pollWhileVisible(()=>void refresh(),15000);
    return () => { mounted.current = false; sequence.current++; request.current?.abort(); stop(); };
  }, [refresh]);
  useEffect(() => {
    try { setCollapsed(localStorage.getItem('mymio-nav-collapsed') === 'true'); } catch {}
    setNavReady(true);
    if(application==='live'&&rememberedQueueOpen)updateQueueOpen(true);
  }, []);
  useEffect(() => { if (navReady) try { localStorage.setItem('mymio-nav-collapsed', String(collapsed)); } catch {} }, [collapsed, navReady]);
  useEffect(() => { document.title = `${view==='voices'&&mediaActive?'Add a voice · YouTube / media':titles[view]} - ${applicationName}`; }, [view,mediaActive]);
  useEffect(() => {
    if (!toast || toast.error || toastHover || toastFocus) return;
    const timer = setTimeout(() => setToast(null), 6500);
    return () => clearTimeout(timer);
  }, [toast, toastHover, toastFocus]);
  useEffect(()=>{
    if(wizardChecked||help||watchingGuide||queueOpen||refreshing||connection!=='online'||resourceError)return;
    setWizardChecked(true);
    const voiceHome=view==='voices'&&!window.location.search&&!window.location.hash;
    if(application==='live'&&!voiceHome)return;
    try{if(!localStorage.getItem('mymio:setup-wizard:v1')&&!sessionStorage.getItem('mymio:setup-wizard:postponed')&&!profiles.length)setWizard(true);}catch{}
  },[wizardChecked,help,watchingGuide,queueOpen,refreshing,connection,resourceError,profiles.length,view]);
  const isStreamer = ['streamer', 'live', 'connections'].includes(view);
  const canShowScreenGuide=navReady&&!help&&!wizard&&!queueOpen&&(wizardChecked||connection==='offline'||Boolean(resourceError));
  const speechMissing=Boolean(health&&(!health.engine_available||health.ffmpeg_available===false));
  const speechBanner=speechMissing&&(view==='sandbox'||view==='voices'&&mediaActive);
  const setupReturn=view==='voices'&&mediaActive?'/voices/?section=create&source=media':view==='connections'?'/streamer/?tab=connections':isStreamer?'/streamer/':view==='training'?'/fine-tuning/':view==='launchpad'?'/launchpad/board/':`/${view}/`;
  return <Heart.Provider value={{ health, checkpoints, references, profiles, refresh, notify, refreshing, resourceError }}>
    <WorkspaceGuideContext.Provider value={{view,voiceTab:'library',automatic:canShowScreenGuide}}>
    <ObservabilityProvider online={Boolean(health)}>
    <a className="skip-link" href="#main-content">Skip to content</a>
    <div className={`workspace application-${application} ${collapsed ? 'collapsed' : ''}`} data-interface-mode={mode}>
      <aside className="sidebar" aria-label="Workspace navigation">
        <Link href="/" className="brand" aria-label="Mymio home"><span className="brand-mark"><AudioLines size={24}/></span><span>mymio<span className="brand-dot">.</span></span></Link>
        <div className="workspace-picker"><span className="workspace-avatar">{application === 'studio' ? 'S' : 'M'}</span><div><strong>{applicationName}</strong><small>{application === 'studio' ? 'Video & voiceovers' : application === 'live' ? 'Voices for your stream' : 'Local workspace'}</small></div></div>
        <WorkspaceNavigation view={view}/>
        <div className="sidebar-bottom"><Link className="local-storage-link" href="/settings/#local-data" aria-label="Storage & privacy" title="Storage & privacy"><Monitor size={16}/><span>Storage & privacy</span><ArrowUpRight size={13}/></Link>
          <Link className={`nav-item ${view === 'settings' ? 'active' : ''}`} href="/settings/" aria-label="Settings" title="Settings" aria-current={view === 'settings' ? 'page' : undefined}><Settings2 size={18}/><span>Settings</span></Link>
          {application==='live'&&<WorkspaceObservabilityLink view={view}/>}
          <button className="nav-item" aria-label="Help and getting started" title="Help and getting started" disabled={!navReady} onClick={() => setHelp(true)}><CircleHelp size={18}/><span>Help & getting started</span><ArrowUpRight size={14}/></button>
          <div className="sidebar-footer"><span className="user-avatar">M</span><div><strong>My personal space</strong><small>Mymio - {MYMIO_RELEASE_TAG}</small></div><button className="icon-button" aria-label={collapsed ? 'Expand navigation' : 'Collapse navigation'} title={collapsed ? 'Expand navigation' : 'Collapse navigation'} aria-expanded={!collapsed} disabled={!navReady} onClick={() => setCollapsed(current => !current)}><PanelLeftClose size={16}/></button></div>
        </div>
      </aside>
      <MobileWorkspaceNavigation view={view} ready={navReady} onHelp={()=>setHelp(true)}/>
      <div className="main-shell">
        <header className="topbar">
          <div className="breadcrumbs"><LayoutGrid size={15}/><span className="workspace-app-name">{applicationName}</span><span className="slash">/</span><strong>{titles[view]}</strong></div>
          <div className="topbar-right">
            <WorkspaceVoiceCommand/>
            {speechMissing&&!speechBanner&&view!=='settings'?<SetupRepairLink className="local-pill" label="Review speech setup" fallback={setupReturn}/>:<span className="local-pill" role="status"><span className={`status-dot ${health ? 'online' : ''}`}/>{connection === 'checking' ? 'Connecting…' : health ? speechMissing ? 'Speech setup needed' : 'Connected' : 'Offline'}</span>}
            <details className="workspace-app-menu" onKeyDown={event=>{if(event.key==='Escape'){event.preventDefault();event.currentTarget.open=false;event.currentTarget.querySelector('summary')?.focus();}}} onBlur={event=>{if(!(event.relatedTarget instanceof Node)||!event.currentTarget.contains(event.relatedTarget))event.currentTarget.open=false;}}>
              <summary aria-label="Switch Mymio app" title="Switch Mymio app"><LayoutGrid size={15}/><span aria-hidden="true">Apps</span></summary>
              <nav aria-label="Choose Mymio app">
                <a href={application==='workspace'?`${API}/studio/editor/`:appUrl('studio','/editor/')} aria-current={application==='studio'?'true':undefined}><AudioLines size={16}/><span>Mymio Studio</span>{application==='studio'&&<Check size={15} aria-hidden="true"/>}</a>
                <a href={application==='workspace'?`${API}/live/voices/`:appUrl('live')} aria-current={application==='live'?'true':undefined}><Radio size={16}/><span>Mymio Live</span>{application==='live'&&<Check size={15} aria-hidden="true"/>}</a>
              </nav>
            </details>
            <button className="icon-button" aria-label="Refresh connection" title="Refresh connection" disabled={refreshing} onClick={() => void refresh()}><RefreshCw size={15} className={refreshing ? 'spin' : undefined}/></button>
            <button className="icon-button mobile-help" aria-label="Help and getting started" title="Help and getting started" disabled={!navReady} onClick={() => setHelp(true)}><CircleHelp size={15}/></button>
            <Link href="/settings/" className="icon-button" aria-label="Workspace settings"><Settings2 size={15}/></Link>
            <button className="icon-button" aria-label="Open setup wizard" title="Setup wizard" onClick={()=>setWizard(true)}><Sparkles size={16}/></button>
            {application==='live'&&<LiveQueueLauncher open={queueOpen} onOpenChange={setQueueOpen}/>}
            <ObservabilityToggle/>
          </div>
        </header>
         <main id="main-content" data-view={view} tabIndex={-1}>
          <InterfaceModeSwitch guide={<TourLauncher key={view} view={view} allowAutomatic={canShowScreenGuide} onOpenChange={setWatchingGuide}/>}/>
          {resourceError && <div className="workspace-feedback is-error" role="alert"><CircleHelp size={18}/><p>{resourceError}</p><button className="button small" disabled={refreshing} onClick={() => void refresh()}>Retry loading</button></div>}
          {connection === 'offline' && <div className="workspace-feedback" role="status"><Radio size={18}/><p><strong>Heart is offline.</strong> Open the Mymio shortcut on Windows or setup.command on Mac to start the local app, then choose Retry connection.</p><button className="button small" disabled={refreshing} onClick={() => void refresh()}>Retry connection</button><SetupRepairLink label="Setup help" className="text-button" fallback={setupReturn} focusHelp/></div>}
          {speechBanner && <div className="workspace-feedback" role="status"><CircleHelp size={18}/><p><strong>Speech setup needs attention.</strong> Finish setup before generating audio.</p><SetupRepairLink fallback={setupReturn}/></div>}
          {view === 'sandbox' && <SpeechSandbox/>}{view === 'studio' && <Studio/>}{isStreamer && <Streamer initialTab={view === 'connections' ? 'connections' : 'dashboard'} queuePanelOpen={queueOpen}/>}{view === 'voices' && <VoiceLibrary onMediaActive={setMediaActive}/>}{(view === 'models'||view === 'training')&&<VoiceModelWorkspace initialSection={view==='models'?'models':'training'}/>}{view === 'settings' && <Settings/>}
          {view === 'observability' && <ObservabilityPage/>}
          {view === 'launchpad' && <Launchpad embedded/>}
        </main>
        <ObservabilityFooterSlot/>
      </div>
      {application==='live'&&<LiveQueueDock open={queueOpen} onClose={()=>setQueueOpen(false)}/>}
      {toast && <div role={toast.error ? 'alert' : 'status'} className={`toast ${toast.error ? 'error' : ''}`} onMouseEnter={() => setToastHover(true)} onMouseLeave={() => setToastHover(false)} onFocus={() => setToastFocus(true)} onBlur={event => { if (!(event.relatedTarget instanceof Node) || !event.currentTarget.contains(event.relatedTarget)) setToastFocus(false); }}>{toast.error ? <CircleHelp size={18}/> : <Check size={18}/>}<span>{toast.message}</span><button className="icon-button" onClick={() => setToast(null)} aria-label="Dismiss notification"><X size={16}/></button></div>}
      {help && <HelpDialog onClose={() => setHelp(false)} onSetup={()=>{setHelp(false);setWizard(true);}}/>}
      {wizard && <SetupWizard onClose={()=>{try{sessionStorage.setItem('mymio:setup-wizard:postponed','1');}catch{}setWizard(false);}}/>}
    </div>
    </ObservabilityProvider>
    </WorkspaceGuideContext.Provider>
  </Heart.Provider>;
}
