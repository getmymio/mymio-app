'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { ExternalLink, LayoutDashboard, Link2, LoaderCircle, Mic2, Palette, Radio, Save, ShieldCheck,MessageSquare,ListChecks,Sparkles,Settings2,Layers,Wrench } from 'lucide-react';
import { application, appUrl } from '@/lib/application';
import { StreamerProvider, useStreamer } from '@/lib/streamer-context';
import { useHeart } from './workspace';
import { OverlayEditor, VoiceRouting } from './live';
import { Connections } from './connections';
import {NavigationOverflow} from './navigation-overflow';
import { StreamerDashboard } from './streamer-dashboard';
import { StreamerModeration } from './streamer-moderation';
import {LiveQueue} from './live-queue';
import {LiveChat} from './live-chat';
import {DonationAnalysis} from './donation-analysis';
import {useInterfaceMode} from './interface-mode';
import './streamer-navigation.css';
import './streamer-simplicity.css';
import {StreamerSetupGuide} from './streamer-setup-guide';
import {LiveProcessingPresets} from './processing-presets';
import {ChatDialog} from './chat-dialog';
import {ChatOverlaySetup} from './chat-overlay-setup';
import {ActivityWidgetTools,CountdownTools} from './stream-widget-tools';
import {StreamCounters} from './stream-counters';
import {StreamAutomationPanel} from './stream-automation';
import './streamer-declutter.css';

export type StreamerTab = 'dashboard' | 'tools' | 'overlay' | 'voices' | 'analysis' | 'moderation' | 'connections'|'queue'|'chat';
const tabs = [
  { id: 'dashboard', name: 'Dashboard', group:'operate', icon: LayoutDashboard, summary: 'Follow donations and goals, check readiness and test a live alert.' },
  {id:'queue',name:'Review queue',group:'operate',icon:ListChecks,summary:'Review held alerts and control speech generation and playback.'},
  {id:'tools',name:'Stream tools',group:'operate',icon:Wrench,summary:'Set up automations, counters, and widgets for your stream.'},
  { id: 'connections', name: 'Connections', group:'setup', icon: Link2, summary: 'Connect StreamElements or Streamlabs to receive donation alerts.' },
  { id: 'voices', name: 'Voice Rules', group:'setup', icon: Mic2, summary: 'Choose a saved voice for alerts and optionally map different voices to donation rules.' },
  {id:'chat',name:'Chat persona',group:'setup',icon:MessageSquare,summary:'Shape your persona and choose how it reads, comments on or answers donations.'},
  { id: 'analysis', name: 'Donation analysis', group:'setup', icon: Sparkles, summary: 'Repair compressed text, restore language characters and choose how emotes are spoken.' },
  { id: 'moderation', name: 'Moderation', group:'setup', icon: ShieldCheck, summary: 'Choose which words and symbols to filter. Held alerts appear in the review queue.' },
  { id: 'overlay', name: 'Overlay & OBS', group:'setup', icon: Palette, summary: 'Set up alert and chat overlays for OBS.' },
] as const;
const groups=[{id:'operate',label:'Live operations'},{id:'setup',label:'Stream setup'}] as const;
const validTab = (value: string | null): value is StreamerTab => tabs.some(tab => tab.id === value);

function StreamerContent({ initialTab,queuePanelOpen }: { initialTab: StreamerTab;queuePanelOpen:boolean }) {
  const {advanced}=useInterfaceMode();
  const [tab, setTab] = useState<StreamerTab>(initialTab);
  const [sectionLink,setSectionLink]=useState(0);
  const [utility,setUtility]=useState<'setup'|'presets'|null>(null);
  const [discardOpen,setDiscardOpen]=useState(false);
  const [presetsVisited,setPresetsVisited]=useState(false);
  const [connectionsVisited,setConnectionsVisited]=useState(initialTab==='connections');
  const [analysisVisited,setAnalysisVisited]=useState(initialTab==='analysis'),[analysisDraft,setAnalysisDraft]=useState({dirty:false,busy:false}),[processingRevision,setProcessingRevision]=useState(0);
  const reportAnalysisDraft=useCallback((dirty:boolean,busy:boolean)=>setAnalysisDraft(current=>current.dirty===dirty&&current.busy===busy?current:{dirty,busy}),[]);
  const [navigationReady,setNavigationReady]=useState(false);
  const { health } = useHeart();
  const { connected, saving, dirty, designDirty, otherSettingsDirty, loaded, saveAll, player, loadError, reloadSettings, discardDraft, draftNotice,overlayRestartNeeded,setup } = useStreamer();
  const [retrying, setRetrying] = useState(false);
  const focusContent = useRef(false), sectionHeading = useRef<HTMLHeadingElement>(null);
  const retrySettings = async () => { setRetrying(true); try { await reloadSettings(); } finally { setRetrying(false); } };
  useEffect(() => {
    const read = () => { const next = new URL(window.location.href).searchParams.get('tab'); setTab(validTab(next) ? next : initialTab);setSectionLink(current=>current+1); };
    read(); setNavigationReady(true); window.addEventListener('popstate', read);
    return () => window.removeEventListener('popstate', read);
  }, [initialTab]);
  useEffect(() => {
    if(!navigationReady)return;
    const id=window.location.hash.slice(1);
    // Cross-tab setup links arrive after their destination panel mounts.
    let target:HTMLElement|null=null;
    if(id==='overlay-browser-source-url')target=document.getElementById(id);
    if(id==='overlay-design-step'||id==='streamer-message-rules')target=document.getElementById(id)?.querySelector('h2')??null;
    if(target){
      if(target.tagName==='H2')target.tabIndex=-1;
      focusContent.current=false;
      target.focus({preventScroll:true});target.scrollIntoView({block:'center'});
    }else if(focusContent.current){
      focusContent.current=false;sectionHeading.current?.focus();
    }
  },[tab,navigationReady,sectionLink]);
  useEffect(()=>{if(tab==='connections')setConnectionsVisited(true);},[tab]);
  useEffect(()=>{if(tab==='analysis')setAnalysisVisited(true);},[tab]);
  const navigate = (next: StreamerTab, focusSection = false, replace = false) => {
    if (next === tab) return;
    focusContent.current = focusSection;
    setTab(next);
    const url = new URL(window.location.href);
    url.searchParams.set('tab', next);
    url.searchParams.delete('setup');
    url.hash='';
    // Next copies its router state for native history calls. Passing its __NA
    // state back would bypass the search-parameter notification.
    window.history[replace ? 'replaceState' : 'pushState'](null, '', `${url.pathname}${url.search}${url.hash}`);
  };
  const visibleTabs=tabs.filter(item=>advanced||item.id!=='analysis'||item.id===tab);
  const current = tabs.find(item => item.id === tab)!;
  const showSharedSave=dirty||saving;
  const inOverlay=tab==='overlay';
  const canSaveOverlay=Boolean(health&&loaded&&!overlayRestartNeeded);
  let saveTitle=dirty?'Apply your alert settings':'Alert settings';
  let saveHelp='Saves overlay design, voice rules and filters.';
  if(inOverlay){
    saveTitle=saving?'Saving changes…':designDirty?(otherSettingsDirty?'Unsaved design and alert settings':'Unsaved overlay design'):'Unsaved alert settings';
    saveHelp=health&&loaded?(designDirty&&otherSettingsDirty?'Save all pending design and alert settings together.':designDirty?'Save to make this design available for future alerts.':'Save to apply your alert settings to future alerts.'):
      health?'Your draft is here. Load the saved settings before saving.':'Reconnect to Mymio to save your draft.';
  }
  if(overlayRestartNeeded){
    saveTitle='Restart Mymio to publish this design';
    saveHelp='Keep this tab open. Between streams, quit Mymio from the tray, reopen Mymio Live, then check again. Your edits stay in this tab.';
  }
  return <div className={`streamer-workspace${inOverlay?' is-editing-overlay':''}`} onClickCapture={event=>{
    if(event.button!==0||event.ctrlKey||event.metaKey||event.shiftKey||event.altKey)return;
    const anchor=(event.target as HTMLElement).closest<HTMLAnchorElement>('a[href]');
    if(!anchor||anchor.target==='_blank'||anchor.hasAttribute('download')||!anchor.getAttribute('href')?.includes('?'))return;
    const nextUrl=new URL(anchor.href),currentUrl=new URL(window.location.href),next=nextUrl.searchParams.get('tab');
    if(nextUrl.origin!==currentUrl.origin||nextUrl.pathname!==currentUrl.pathname||!validTab(next))return;
    // Next can retain this page while changing only its query. Keep its tab and
    // setup handoff in the same navigation transaction, preserving local drafts.
    event.preventDefault();setUtility(null);focusContent.current=true;setTab(next);setSectionLink(current=>current+1);
    window.history.pushState(null,'',`${nextUrl.pathname}${nextUrl.search}${nextUrl.hash}`);
    if(next===tab&&nextUrl.hash)window.dispatchEvent(new HashChangeEvent('hashchange',{oldURL:currentUrl.href,newURL:nextUrl.href}));
  }}>
    <div className="streamer-page-heading"><div><h1>Streamer</h1></div><div className="streamer-utility-actions"><button type="button" className="button small" onClick={()=>setUtility('setup')}><Settings2 size={15}/>Setup checklist</button><button type="button" className="button small" onClick={()=>{setPresetsVisited(true);setUtility('presets');}}><Layers size={15}/>Processing presets</button></div></div>
    {loadError && <div className="workspace-feedback is-error" role="alert"><ShieldCheck size={18}/><p><strong>Saved Streamer settings could not load.</strong>{loadError} Your draft is kept here until the connection recovers.</p><button className="button small" disabled={!health || retrying || saving} onClick={() => void retrySettings()}>{retrying ? 'Retrying...' : 'Retry loading settings'}</button></div>}
    {draftNotice && <div className="workspace-feedback" role="status"><Save size={18}/><p>{draftNotice}</p></div>}
    {setup.notice&&utility!=='setup'&&<p className="workspace-feedback" role="status">{setup.notice}</p>}
    <div id="streamer-sections" className="streamer-navigation streamer-grouped-navigation" role="tablist" aria-label="Streamer sections" aria-busy={!navigationReady}>{groups.map(group=><div key={group.id} className={`streamer-navigation-group group-${group.id}`} role="presentation"><span className="streamer-navigation-label" id={`streamer-group-${group.id}`}>{group.label}</span><div className="streamer-navigation-items" role="presentation">{visibleTabs.filter(item=>item.group===group.id).map(item => {const index=visibleTabs.findIndex(candidate=>candidate.id===item.id);return <button type="button" role="tab" disabled={!navigationReady} tabIndex={tab === item.id ? 0 : -1} id={`streamer-tab-${item.id}`} aria-controls="streamer-section" aria-describedby={`streamer-group-${group.id}`} aria-selected={tab === item.id} key={item.id} onClick={() => navigate(item.id)} onKeyDown={event => {
      const offset = event.key === 'ArrowRight' ? 1 : event.key === 'ArrowLeft' ? -1 : 0;
      const next = event.key === 'Home' ? visibleTabs[0] : event.key === 'End' ? visibleTabs[visibleTabs.length - 1] : offset ? visibleTabs[(index + offset + visibleTabs.length) % visibleTabs.length] : null;
      if (next) { event.preventDefault(); navigate(next.id, false, true); document.getElementById(`streamer-tab-${next.id}`)?.focus(); }
    }}><item.icon size={16}/>{item.name}</button>;})}</div></div>)}</div><NavigationOverflow target="streamer-sections" label="Streamer sections"/>
    <div className="streamer-section-heading"><div><h2 ref={sectionHeading} tabIndex={-1}>{current.name}</h2>{tab!=='dashboard'&&<p>{current.summary}</p>}</div><span className={`streamer-feed-state ${connected ? 'is-connected' : ''}`}><span className={`status-dot ${connected ? 'online' : ''}`}/>{connected ? 'Alert feed connected' : 'Alert feed offline'}</span></div>
    {player.blocked && <div className="streamer-audio-permission" role="status"><Radio size={18}/><p>Your browser needs permission to play alert audio.</p><button className="button" onClick={player.resume}>Enable preview audio</button></div>}
    <section id="streamer-section" role="tabpanel" aria-labelledby={`streamer-tab-${tab}`}>
      {tab === 'dashboard' && <StreamerDashboard onNavigate={next => navigate(next, true)}/>}
      {tab === 'overlay' && <OverlayEditor relatedSources={<section id="streamer-other-obs-sources" tabIndex={-1} className="streamer-related-sources" aria-label="Other OBS sources">
        <ChatOverlaySetup/><button type="button" className="button" onClick={()=>navigate('tools',true)}>Countdowns, counters and event list</button>
        {application === 'live' && <>
          <a className="button" href={appUrl('live','/facecast/index.html')} target="_blank" rel="noopener noreferrer">
            Mymio Facecast avatar camera<ExternalLink size={14} aria-hidden="true"/><span className="sr-only"> (opens in a new tab)</span>
          </a>
          <a className="button" href={appUrl('live','/facecast/index.html?tab=interactions')} target="_blank" rel="noopener noreferrer">
            Facecast viewer interactions<ExternalLink size={14} aria-hidden="true"/><span className="sr-only"> (opens in a new tab)</span>
          </a>
        </>}
      </section>}/>}
      {tab === 'tools' && <div className="stream-tools-stack">
        <nav className="stream-tool-links" aria-label="Stream tools"><a href="#stream-tool-counters">Counters</a><a href="#stream-tool-countdown">Countdown timer</a><a href="#stream-tool-events">Event list overlay</a><a href="#stream-tool-automations">Automation rules</a></nav>
        <div id="stream-tool-counters" tabIndex={-1}><StreamCounters/></div>
        <div id="stream-tool-countdown" tabIndex={-1}><CountdownTools/></div>
        <div id="stream-tool-events" tabIndex={-1}><ActivityWidgetTools/></div>
        <div id="stream-tool-automations" tabIndex={-1}><StreamAutomationPanel/></div>
      </div>}
      {tab === 'voices' && <VoiceRouting/>}
      {(analysisVisited||tab==='analysis')&&<div className="streamer-retained-section" hidden={tab!=='analysis'}><DonationAnalysis refreshVersion={processingRevision} onDraftStateChanged={reportAnalysisDraft}/></div>}
      {tab === 'moderation' && <StreamerModeration/>}
      {(connectionsVisited||tab==='connections')&&<div className="streamer-retained-section" hidden={tab!=='connections'}><Connections embedded active={tab==='connections'}/></div>}
      {tab==='queue'&&<LiveQueue suspended={queuePanelOpen}/>}
      {tab==='chat'&&<LiveChat/>}
    </section>
    {showSharedSave&&<aside className={`streamer-save-footer ${dirty?'is-dirty':''} ${inOverlay?'overlay-save-footer':''}`} data-ready={inOverlay?canSaveOverlay:undefined} aria-label="Save shared alert settings">
      <div><strong role={inOverlay?'status':undefined}>{saveTitle}</strong><small id="streamer-save-help">{saveHelp}</small></div>
      <div className="streamer-header-actions"><button type="button" className="button small overlay-discard" disabled={saving} aria-haspopup="dialog" onClick={()=>setDiscardOpen(true)}>Discard draft</button>{!inOverlay&&<span className={`streamer-save-state ${dirty ? 'is-dirty' : ''}`} role="status">{dirty ? health ? 'Unsaved design or rules' : 'Unsaved local draft' : loaded ? 'Design & rules saved' : loadError && !retrying ? 'Settings unavailable' : health ? 'Loading settings…' : 'Local preview'}</span>}
      {overlayRestartNeeded?<button type="button" className="button primary" aria-describedby="streamer-save-help" disabled={retrying||saving} onClick={()=>void retrySettings()}>{retrying?'Checking…':'Check again'}</button>:<button type="button" className="button primary" aria-describedby="streamer-save-help" disabled={!health || !loaded || saving || !dirty} onClick={() => void saveAll()}>{saving ? <LoaderCircle size={16} className="spin"/> : <Save size={16}/>}Save changes</button>}</div></aside>}
    {utility==='setup'&&<ChatDialog id="streamer-setup" title="Stream setup" closeLabel="Close stream setup" onClose={()=>setUtility(null)}><StreamerSetupGuide tab={tab} beforeNavigate={()=>setUtility(null)} onNavigate={next=>navigate(next)}/></ChatDialog>}
    {presetsVisited&&<ChatDialog id="streamer-presets" title="Processing presets" open={utility==='presets'} closeLabel="Close processing presets" onClose={()=>setUtility(null)}><LiveProcessingPresets embedded analysisDirty={analysisDraft.dirty} analysisBusy={analysisDraft.busy} onApplied={()=>setProcessingRevision(current=>current+1)}/></ChatDialog>}
    {discardOpen&&<ChatDialog id="streamer-discard" title="Discard Streamer draft?" size="compact" onClose={()=>setDiscardOpen(false)}>
      <p>{designDirty&&otherSettingsDirty?'This clears the unsaved overlay design and alert settings, including changes in other Streamer sections.':designDirty?'This clears the unsaved overlay design.':'This clears unsaved alert settings, including changes in other Streamer sections.'} The saved settings will be shown again.</p>
      <div className="streamer-header-actions spaced"><button type="button" className="button primary" onClick={()=>setDiscardOpen(false)}>Keep editing</button><button type="button" className="button" disabled={saving} onClick={()=>{
        discardDraft();setDiscardOpen(false);requestAnimationFrame(()=>sectionHeading.current?.focus({preventScroll:true}));
      }}>Discard unsaved changes</button></div>
    </ChatDialog>}
  </div>;
}

export function Streamer({ initialTab = 'dashboard',queuePanelOpen=false }: { initialTab?: StreamerTab;queuePanelOpen?:boolean }) {
  return <StreamerProvider><StreamerContent initialTab={initialTab} queuePanelOpen={queuePanelOpen}/></StreamerProvider>;
}
