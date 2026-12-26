'use client';
import Link from '@/components/app-link';
import dynamic from 'next/dynamic';
import { application, applicationName, productName } from '@/lib/application';
import { useCallback, useEffect, useRef, useState } from 'react';
import {Heart,useHeart} from './heart-context';
export {useHeart} from './heart-context';
import { AudioLines, Radio, CircleCheck, CloudOff, PanelLeftClose, CircleHelp, Check, X, RefreshCw, Monitor, Settings2,FlaskConical,ListChecks } from 'lucide-react';
import { api, type Checkpoint, type Reference, type Profile, type Health } from '@/lib/api';
import {MYMIO_RELEASE_TAG} from '@/lib/release';
import {pollWhileVisible} from '@/lib/visible-polling';
import {speechRuntimeAvailable} from '@/lib/voice-checkpoint';
import './workspace-review.css';
const Studio = dynamic(() => import('./studio-workspace').then(module => module.StudioWorkspace),{loading:()=> <div className="workspace-loading" role="status"><AudioLines size={22}/><p>Opening Studio…</p></div>});
const Streamer = dynamic(() => import('./streamer').then(module => module.Streamer),{loading:()=> <div className="workspace-loading" role="status"><Radio size={22}/><p>Opening Streamer…</p></div>});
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
import {AddOnsProvider} from './add-ons-context';
import {ExtensionsSettings} from './extensions-settings';
import {ProductionToolHandoff} from './production-tool-handoff';
import './workspace-width.css';
import './ux-journey.css';
import './visual-system.css';
import {WorkspaceJump} from './workspace-jump';
import {ThemePicker} from './workspace-theme';
import './console.css';
import './appearance.css';
const ObservabilityPage=dynamic(()=>import('./observability-page').then(module=>module.ObservabilityPage),{loading:()=> <p className="workspace-loading" role="status">Opening Observability…</p>});

export type View = 'studio' | 'streamer' | 'live' | 'launchpad' | 'voices' | 'models' | 'training' | 'connections' | 'settings'|'sandbox'|'cue-cards'|'chat-lens'|'observability'|'addons';
const titles: Record<View, string> = { voices: 'My Voices', studio:'Studio', streamer: 'Streamer', live: 'Streamer', launchpad:'Launchpad', connections: 'Streamer', models: 'Voice models & training', training: 'Voice models & training', settings: 'Settings',sandbox:'Speech Sandbox','cue-cards':'Cue Cards','chat-lens':'Chat Lens',observability:'Observability',addons:'Add-ons' };
let rememberedQueueOpen=false;
let postponedWithoutSession=false;

function setupDismissed(){
  try{if(localStorage.getItem('mymio:setup-wizard:v1'))return true;}catch{/* Check this tab independently. */}
  try{return Boolean(sessionStorage.getItem('mymio:setup-wizard:postponed'));}
  catch{return postponedWithoutSession;}
}

export function Workspace({view='voices'}:{view?:View}) {
  if(view==='launchpad'||view==='cue-cards'||view==='chat-lens')return <ProductionToolHandoff tool={view}/>;
  return <InterfaceModeProvider><AddOnsProvider><WorkspaceContent view={view}/></AddOnsProvider></InterfaceModeProvider>;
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
    if(voiceHome&&!profiles.length&&!setupDismissed())setWizard(true);
  },[wizardChecked,help,watchingGuide,queueOpen,refreshing,connection,resourceError,profiles.length,view]);
  const isStreamer = ['streamer', 'live', 'connections'].includes(view);
  const canShowScreenGuide=navReady&&!help&&!wizard&&!queueOpen&&(wizardChecked||connection==='offline'||Boolean(resourceError));
  const speechMissing=view!=='chat-lens'&&Boolean(health&&!speechRuntimeAvailable(health,checkpoints));
  const speechBanner=speechMissing&&(view==='sandbox'&&application==='studio'||view==='voices'&&mediaActive);
  const setupReturn=view==='voices'&&mediaActive?'/voices/?section=create&source=media':view==='connections'?'/streamer/?tab=connections':isStreamer?'/streamer/':view==='training'?'/fine-tuning/':view==='launchpad'?'/launchpad/board/':`/${view}/`;
  return <Heart.Provider value={{ health, checkpoints, references, profiles, refresh, notify, refreshing, resourceError }}>
    <WorkspaceGuideContext.Provider value={{view,voiceTab:'library',automatic:canShowScreenGuide}}>
    <ObservabilityProvider online={Boolean(health)}>
    <a className="skip-link" href="#main-content">Skip to content</a>
    <div className={`workspace application-${application} ${collapsed ? 'collapsed' : ''}`} data-interface-mode={mode}>
      <aside className="sidebar" aria-label="Workspace navigation">
        <div className="brand-row">
          <Link href="/" className="brand" aria-label={`${productName} home`}>
            <svg className="brand-mark" viewBox="0 0 36 36" aria-hidden="true" fill="none" stroke="currentColor" strokeWidth="4" strokeLinecap="round">
              <path d="M4 11v7m7-13v19m7-10v17m7-23v13m7-10v4"/>
            </svg>
            <span>Yap<span className="brand-dot">!</span></span>
          </Link>
          <button className="icon-button collapse-toggle" aria-label={collapsed ? 'Expand navigation' : 'Collapse navigation'} title={collapsed ? 'Expand navigation' : 'Collapse navigation'} aria-expanded={!collapsed} disabled={!navReady} onClick={() => setCollapsed(current => !current)}><PanelLeftClose size={16}/></button>
        </div>
        <WorkspaceNavigation view={view}/>
        <div className="sidebar-bottom"><Link className="local-storage-link" href="/settings/#local-data" aria-label="Storage & privacy" title="Storage & privacy"><Monitor size={16}/><span>Storage & privacy</span></Link>
          <Link className={`nav-item ${view === 'settings' ? 'active' : ''}`} href="/settings/" aria-label="Settings" title="Settings" aria-current={view === 'settings' ? 'page' : undefined}><Settings2 size={18}/><span>Settings</span></Link>
          {application==='live'&&<WorkspaceObservabilityLink view={view}/>}
          <button className="nav-item" aria-label="Help and getting started" title="Help and getting started" disabled={!navReady} onClick={() => setHelp(true)}><CircleHelp size={18}/><span>Help & guides</span></button>
          <div className="sidebar-footer"><small>Yap! by Mymio</small><small>{MYMIO_RELEASE_TAG}</small></div>
        </div>
      </aside>
      <MobileWorkspaceNavigation view={view} ready={navReady} onHelp={()=>setHelp(true)}/>
      <div className="main-shell">
        <main id="main-content" data-view={view} tabIndex={-1}>
          <header className="topbar interface-view-bar">
            <WorkspaceJump/>
            <InterfaceModeSwitch guide={<TourLauncher key={view} view={view} allowAutomatic={canShowScreenGuide} onOpenChange={setWatchingGuide}/>}/>
            <div className="topbar-right">
              <WorkspaceVoiceCommand/>
              {speechMissing&&!speechBanner&&view!=='settings'?<SetupRepairLink className="local-pill" label="Review speech setup" fallback={setupReturn}/>:<span className="local-pill" role="status">{connection==='checking'?null:health?<CircleCheck size={15} aria-hidden="true"/>:<CloudOff size={15} aria-hidden="true"/>}{connection === 'checking' ? 'Connecting…' : health ? speechMissing ? 'Speech setup needed' : 'Connected' : 'Offline'}</span>}
              <button className="icon-button" aria-label="Refresh connection" title="Refresh connection" disabled={refreshing} onClick={() => void refresh()}><RefreshCw size={15} className={refreshing ? 'spin' : undefined}/></button>
              <button className="icon-button mobile-help" aria-label="Help and getting started" title="Help and getting started" disabled={!navReady} onClick={() => setHelp(true)}><CircleHelp size={15}/></button>
              <ThemePicker/>
              <Link href="/settings/" className="icon-button" aria-label="Workspace settings" title="Settings"><Settings2 size={16}/></Link>
              <button className="icon-button open-setup" aria-label="Open setup wizard" title="Setup wizard" onClick={()=>setWizard(true)}><ListChecks size={17}/><span>Setup</span></button>
              {application==='live'&&<LiveQueueLauncher open={queueOpen} onOpenChange={setQueueOpen}/>}
              <ObservabilityToggle/>
            </div>
          </header>
          {resourceError && <div className="workspace-feedback is-error" role="alert"><CircleHelp size={18}/><p>{resourceError}</p><button className="button small" disabled={refreshing} onClick={() => void refresh()}>Retry loading</button></div>}
          {connection === 'offline' && <div className="workspace-feedback" role="status"><Radio size={18}/><p><strong>Yap! is offline.</strong> Open the Yap! launcher on Windows or setup.command on Mac, then choose Retry connection.</p><button className="button small" disabled={refreshing} onClick={() => void refresh()}>Retry connection</button><SetupRepairLink label="Setup help" className="text-button" fallback={setupReturn} focusHelp/></div>}
          {speechBanner && <div className="workspace-feedback" role="status"><CircleHelp size={18}/><p><strong>Speech setup needs attention.</strong> Finish setup before generating audio.</p><SetupRepairLink fallback={setupReturn}/></div>}
          {view === 'sandbox' && <SpeechSandbox/>}{view === 'studio' && <Studio/>}{isStreamer && <Streamer initialTab={view === 'connections' ? 'connections' : 'dashboard'} queuePanelOpen={queueOpen}/>}{view === 'voices' && <VoiceLibrary onMediaActive={setMediaActive}/>}{(view === 'models'||view === 'training')&&<VoiceModelWorkspace initialSection={view==='models'?'models':'training'}/>}{view === 'settings' && <Settings/>}
          {view === 'observability' && <ObservabilityPage/>}
          {view === 'addons' && <div className="addons-workspace">
            <header className="tool-page-heading">
              <div>
                <h1>Add-ons</h1>
                <p>Open installed tools or add something new to your workspace.</p>
              </div>
            </header>
            <ExtensionsSettings/>
          </div>}
        </main>
        <ObservabilityFooterSlot/>
      </div>
      {application==='live'&&<LiveQueueDock open={queueOpen} onClose={()=>setQueueOpen(false)}/>}
      {toast && <div role={toast.error ? 'alert' : 'status'} className={`toast ${toast.error ? 'error' : ''}`} onMouseEnter={() => setToastHover(true)} onMouseLeave={() => setToastHover(false)} onFocus={() => setToastFocus(true)} onBlur={event => { if (!(event.relatedTarget instanceof Node) || !event.currentTarget.contains(event.relatedTarget)) setToastFocus(false); }}>{toast.error ? <CircleHelp size={18}/> : <Check size={18}/>}<span>{toast.message}</span><button className="icon-button" onClick={() => setToast(null)} aria-label="Dismiss notification"><X size={16}/></button></div>}
      {help && <HelpDialog onClose={() => setHelp(false)} onSetup={()=>{setHelp(false);setWizard(true);}}/>}
      {wizard && <SetupWizard onClose={()=>{
        try{sessionStorage.setItem('mymio:setup-wizard:postponed','1');}catch{postponedWithoutSession=true;}
        setWizard(false);
      }}/>}
    </div>
    </ObservabilityProvider>
    </WorkspaceGuideContext.Provider>
  </Heart.Provider>;
}
