'use client';

import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from 'react';
import Link from '@/components/app-link';
import { ArrowRight, ArrowUpRight, Check, CircleCheck, Clock3, Coins, Edit3, Link2, LoaderCircle, Mic2, Pause, Play, Plus, Radio, RefreshCw, ShieldCheck, FlaskConical, PanelsTopLeft, Send, Target, Trash2, X } from 'lucide-react';
import { api, type Donation, type StreamGoal, type StreamerDashboard as DashboardSnapshot } from '@/lib/api';
import {pollWhileVisible} from '@/lib/visible-polling';
import {readDonationWebhooks,readyDonationWebhooks} from '@/lib/donation-webhook-status';
import { useStreamer,type TestAlertDraft } from '@/lib/streamer-context';
import { useHeart } from './workspace';
import {speechRuntimeAvailable} from '@/lib/voice-checkpoint';
import { OverlayPreview } from './live';
import type { ProviderConnection } from './connections';
import type { QueueSummary } from '@/lib/live-queue';
import {StreamerQueueSummary} from './streamer-queue-summary';
import {money,when} from '@/lib/streamer-format';
import {GoalSource} from './goal-source';
import {StreamSources} from './stream-sources';
import {LiveCaptionsPanel} from './live-captions';
import {ActivityWidgetTools} from './stream-widget-tools';
import './streamer-dashboard.css';

type StreamerDestination = 'dashboard' | 'overlay' | 'voices' | 'moderation' | 'connections' | 'queue';
const currencies = ['GBP', 'EUR', 'PLN', 'SEK', 'USD'] as const;
type GoalDraft = { name: string; currency: string; target_amount: string; active: boolean; include_test: boolean };
const freshGoal = (): GoalDraft => ({ name: '', currency: 'GBP', target_amount: '100', active: true, include_test: false });
const message = (error: unknown) => error instanceof Error ? error.message : 'This request could not finish. Please try again.';

export function StreamerDashboard({ onNavigate }: { onNavigate: (tab: StreamerDestination) => void }) {
  const { health, checkpoints, profiles, notify } = useHeart();
  const { voiceReadiness, voiceCheckError, refreshVoiceReadiness, player, connected, history, refreshHistory,testDraft,setTestDraft,setup,acknowledgeSetup,dirty } = useStreamer();
  const online = Boolean(health);
  const [snapshot, setSnapshot] = useState<DashboardSnapshot | null>(null);
  const [connections, setConnections] = useState<ProviderConnection[] | null>(null);
  const [webhookCount,setWebhookCount]=useState(0);
  const [queue, setQueue] = useState<QueueSummary|null>(null), [queueError, setQueueError] = useState('');
  const [loading, setLoading] = useState(false), [error, setError] = useState(''), [providerError, setProviderError] = useState('');
  const [includeTests, setIncludeTests] = useState(false), [expandedHistory, setExpandedHistory] = useState(false);
  const [goalFormOpen, setGoalFormOpen] = useState(false), [editingGoal, setEditingGoal] = useState<StreamGoal | null>(null);
  const [guideDestinations,setGuideDestinations]=useState<Array<HTMLDetailsElement|'goal'>>([]);
  const dashboard=useRef<HTMLDivElement>(null);
  const recentHeading=useRef<HTMLHeadingElement>(null);
  const showSection=(heading:HTMLHeadingElement|null)=>{
    heading?.scrollIntoView({block:'start'});
    heading?.focus({preventScroll:true});
  };
  useEffect(()=>{
    const root=dashboard.current;
    function selectGuide(event:Event){
      const target=event.target;
      if(!(target instanceof HTMLDetailsElement)||!target.dataset.guideDestination)return;
      setGuideDestinations(previous=>{
        const remaining=previous.filter(item=>item!==target);
        return target.open?[...remaining,target]:remaining;
      });
    }
    root?.addEventListener('toggle',selectGuide,true);
    return()=>root?.removeEventListener('toggle',selectGuide,true);
  },[]);
  const [draft, setDraft] = useState<GoalDraft>(freshGoal), [goalBusy, setGoalBusy] = useState(''), [deleteGoalId, setDeleteGoalId] = useState('');
  const {user:testUser,amount:testAmount,currency:testCurrency,text:testText,voice:testVoice,tier:testTier,sending:sendingTest,feedback:testFeedback}=testDraft;
  const changeTest=(patch:Partial<TestAlertDraft>)=>setTestDraft(current=>({...current,...patch}));
  const setTestUser=(user:string)=>changeTest({user}),setTestAmount=(amount:string)=>changeTest({amount}),setTestCurrency=(currency:string)=>changeTest({currency});
  const setTestText=(text:string)=>changeTest({text}),setTestVoice=(voice:string)=>changeTest({voice}),setTestTier=(tier:string)=>changeTest({tier});
  const setSendingTest=(sending:boolean)=>changeTest({sending}),setTestFeedback=(feedback:TestAlertDraft['feedback'])=>changeTest({feedback});
  const mounted = useRef(true), requestVersion = useRef(0),request=useRef<AbortController|null>(null);
  const goalNameInput=useRef<HTMLInputElement>(null),goalHeading=useRef<HTMLHeadingElement>(null),goalReturn=useRef<HTMLElement|null>(null),editorWasOpen=useRef(false);
  const sandbox=useRef<HTMLDetailsElement>(null),testSender=useRef<HTMLInputElement>(null);
  const setTestOpen=useCallback((open:boolean)=>setTestDraft(current=>current.open===open?current:{...current,open}),[setTestDraft]);
  const openTest=useCallback(()=>{
    if(!sandbox.current)return;
    setTestOpen(true);
    sandbox.current.open=true;
    testSender.current?.focus({preventScroll:true});
    sandbox.current.scrollIntoView({block:'start'});
  },[setTestOpen]);
  useEffect(()=>{
    if(new URL(window.location.href).searchParams.get('setup')!=='test')return;
    const frame=requestAnimationFrame(openTest);
    return()=>cancelAnimationFrame(frame);
  },[openTest]);
  const historyRevision = useMemo(() => history.map(item => item.id).join('|'), [history]);
  const lastHistoryRevision = useRef(historyRevision);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; requestVersion.current++;request.current?.abort(); }; }, []);
  useEffect(()=>{
    if(goalFormOpen){editorWasOpen.current=true;goalNameInput.current?.focus();}
    else if(!goalBusy&&editorWasOpen.current){editorWasOpen.current=false;(goalReturn.current?.isConnected?goalReturn.current:goalHeading.current)?.focus();}
  },[goalFormOpen,goalBusy,editingGoal]);

  const refresh = useCallback(async (signal?: AbortSignal) => {
    if (!online||signal?.aborted||request.current&&!request.current.signal.aborted) return;
    const version = ++requestVersion.current;
    const controller=new AbortController();request.current=controller;let expired=false;
    const abort=()=>controller.abort();signal?.addEventListener('abort',abort,{once:true});
    const timeout=setTimeout(()=>{expired=true;controller.abort();},10000);
    setLoading(true);
    try{
      const result = await Promise.allSettled([
        api<DashboardSnapshot>(`/api/streamer/dashboard?include_test=${includeTests}&view=summary`, { signal:controller.signal }),
        api<ProviderConnection[]>('/api/integrations', { signal:controller.signal }),
        api<QueueSummary>('/api/live/queue?view=summary', { signal:controller.signal }),
        readDonationWebhooks(controller.signal),
      ]);
      if (!mounted.current || signal?.aborted || version !== requestVersion.current||controller.signal.aborted&&!expired) return;
      if (result[0].status === 'fulfilled') { setSnapshot(result[0].value); setError(''); }
      else setError(expired?'The dashboard refresh timed out. Your last loaded contributions and goals are kept. Try refreshing again.':message(result[0].reason));
      if (result[1].status === 'fulfilled') { setConnections(result[1].value); setProviderError(''); }
      else setProviderError(expired?'Provider status did not respond in time. Your last loaded connections are kept.':message(result[1].reason));
      if (result[2].status === 'fulfilled') { setQueue(result[2].value); setQueueError(''); }
      else setQueueError(expired?'The queue did not respond in time. Open the review queue to retry.':'The queue could not be refreshed. Open the review queue to retry.');
      if(result[3].status==='fulfilled')setWebhookCount(readyDonationWebhooks(result[3].value));
    }finally{
      clearTimeout(timeout);signal?.removeEventListener('abort',abort);
      if(request.current===controller){request.current=null;if(mounted.current)setLoading(false);}
    }
  }, [online, includeTests]);
  useEffect(() => {
    if (!online) { setLoading(false); return; }
    const controller = new AbortController();
    const stop=pollWhileVisible(()=>void refresh(controller.signal),5000);
    return () => { controller.abort();request.current?.abort();stop(); };
  }, [online, refresh]);
  useEffect(() => {
    if (lastHistoryRevision.current !== historyRevision) { lastHistoryRevision.current = historyRevision; if(document.visibilityState==='visible')void refresh(); }
  }, [historyRevision, refresh]);

  const todayCount = snapshot?.today_totals.reduce((total, item) => total + item.count, 0);
  const providerCount = online && connections && !providerError ? connections.filter(item => item.status === 'connected').length+webhookCount : null;
  const recovering = connections?.some(item => item.dispatch_status && item.dispatch_status !== 'ready');
  const defaultVoice = profiles.find(item => item.id === voiceReadiness?.default_profile_id);
  const speaking = Boolean(voiceReadiness?.profile_ids.length);
  const needsRuntime=profiles.some(profile=>voiceReadiness?.profile_ids.includes(profile.id)&&!speechRuntimeAvailable(health,checkpoints,profile.checkpoint_id));
  const voiceLabel = !voiceReadiness ? (voiceCheckError?'Voice status unavailable':'Checking alert voices…')
    : defaultVoice?.name ?? (speaking?'Voices selected by rules':'Visual alerts only');
  const voiceHelp = !voiceReadiness ? 'Open voice rules to check the saved settings.'
    : voiceReadiness.issues[0]?.message ?? voiceReadiness.warnings?.[0]?.message ?? (needsRuntime ? 'Check the speech runtime for your alert voice in Models & training.'
    : !speaking ? 'Choose a voice to let your alerts speak.' : defaultVoice ? 'The saved voice files are available.'
    : 'Matching rules use speech. Other alerts are visual only.');
  const recheckVoiceMemory = voiceReadiness?.issues.some(issue=>issue.code==='insufficient_voice_memory') ||
    voiceReadiness?.warnings?.some(note=>note.code==='voice_memory_recheck');
  const recent = snapshot?.recent ?? [];
  const goals = snapshot?.goals ?? [];
  const firstAlert=setup.ready&&voiceReadiness!==null&&!speaking&&!setup.obsAdded&&!setup.filtersReviewed&&!setup.visualOnly&&
    !error&&snapshot?.donation_count===0&&!goals.length&&providerCount===0&&
    Boolean(connections?.every(item=>item.status==='disconnected'&&!item.token_configured))&&
    Boolean(online&&queue&&!queueError&&!queue.settings.paused&&!queue.scene?.paused&&!queue.active&&
      !queue.message&&!queue.voice_failure_count&&Object.values(queue.counts).every(count=>count===0));
  const viewIncludesTests = snapshot?.include_test ?? includeTests;
  const updateGoal = (goal: StreamGoal) => setSnapshot(current => current ? { ...current, goals: [...current.goals.filter(item => item.id !== goal.id), goal] } : current);
  const beginGoal = (goal?: StreamGoal) => {
    goalReturn.current=document.activeElement instanceof HTMLElement?document.activeElement:null;
    setEditingGoal(goal ?? null); setDeleteGoalId('');
    setDraft(goal ? { name: goal.name, currency: goal.currency, target_amount: String(goal.target_amount), active: goal.active, include_test: goal.include_test } : freshGoal());
    setGoalFormOpen(true);
    setGuideDestinations(previous=>[...previous.filter(target=>target!=='goal'),'goal']);
  };
  const saveGoal = async (event: FormEvent) => {
    event.preventDefault();
    const target = Number(draft.target_amount);
    if (!draft.name.trim() || !Number.isFinite(target) || target <= 0) return;
    setGoalBusy('save');
    try {
      const result = await api<StreamGoal>(editingGoal ? `/api/streamer/goals/${encodeURIComponent(editingGoal.id)}` : '/api/streamer/goals', { method: editingGoal ? 'PATCH' : 'POST', body: JSON.stringify({ name: draft.name.trim(), currency: draft.currency, target_amount: target, active: draft.active, include_test: draft.include_test }) });
      if (!mounted.current) return;
      requestVersion.current++; setLoading(false);
      updateGoal(result); setGoalFormOpen(false); setEditingGoal(null);
      notify(editingGoal ? 'Goal updated.' : 'Goal created. Future matching contributions will count toward it.');
      await refresh();
    } catch (reason) { if (mounted.current) notify(message(reason), true); }
    finally { if (mounted.current) setGoalBusy(''); }
  };
  const toggleGoal = async (goal: StreamGoal) => {
    setGoalBusy(goal.id);
    try {
      const result = await api<StreamGoal>(`/api/streamer/goals/${encodeURIComponent(goal.id)}`, { method: 'PATCH', body: JSON.stringify({ active: !goal.active }) });
      if (mounted.current) { requestVersion.current++; setLoading(false); updateGoal(result); notify(result.active ? 'Goal resumed.' : 'Goal paused. New contributions will not count until you resume it.'); }
    } catch (reason) { if (mounted.current) notify(message(reason), true); }
    finally { if (mounted.current) setGoalBusy(''); }
  };
  const removeGoal = async (goal: StreamGoal) => {
    setGoalBusy(goal.id);
    try {
      await api(`/api/streamer/goals/${encodeURIComponent(goal.id)}`, { method: 'DELETE' });
      if (!mounted.current) return;
      requestVersion.current++; setLoading(false);
      setSnapshot(current => current ? { ...current, goals: current.goals.filter(item => item.id !== goal.id) } : current);
      setDeleteGoalId(''); notify('Goal removed. Your contribution history is kept.');
    } catch (reason) { if (mounted.current) notify(message(reason), true); }
    finally { if (mounted.current) setGoalBusy(''); }
  };
  const sendTest = async (event: FormEvent) => {
    event.preventDefault();const submittedText=testText.trim(),submittedConfiguration=setup.testVersion;acknowledgeSetup('test',false);setTestFeedback(null);setSendingTest(true);
    const controller=new AbortController();let timedOut=false,unlockTimer:ReturnType<typeof setTimeout>|undefined;
    const deadline=setTimeout(()=>{timedOut=true;controller.abort();},45000);
    try {
      let audioAvailable = true;
      try {await Promise.race([player.unlock(),new Promise<never>((_,reject)=>{unlockTimer=setTimeout(()=>reject(new Error('Preview audio did not become ready.')),5000);})]);}catch{audioAvailable=false;}finally{if(unlockTimer)clearTimeout(unlockTimer);}
      const receipt=await api<Donation&{review_reason?:string}>('/api/donations', { method: 'POST',signal:controller.signal, body: JSON.stringify({ user: testUser.trim(), amount: Number(testAmount), currency: testCurrency, text: submittedText, profile_id: testVoice || null, tier: testTier.trim() || null, is_test: true }) });
      const status=receipt.status==='held'?'Your test is waiting for approval. Open the review queue to let it play.':receipt.status==='reviewing'?'Mymio is checking your test message. You can follow it in the review queue.':receipt.status==='queued'?'Your test is queued for delivery.':receipt.status==='rejected'?receipt.review_reason||'Your saved review rules rejected this test. Edit the message and try again.':'Test submitted. You can follow its progress in the review queue.';
      setTestFeedback({kind:receipt.status==='rejected'?'rejected':'sent',submittedText,configuration:submittedConfiguration,message:audioAvailable?status:`${status} Preview audio is unavailable in this browser.`});
      void Promise.allSettled([refreshHistory(), refresh()]);
    } catch (reason) {
      const status=reason instanceof Error&&'status' in reason?reason.status:null;
      if(status===400||status===422){
        setTestFeedback({kind:'rejected',submittedText,message:`${message(reason)} Edit this test and send it again.`});
      }else{
        const problem=timedOut?'Mymio did not confirm the test within 45 seconds. It may still arrive.':message(reason);
        setTestFeedback({kind:'unconfirmed',submittedText,message:`Test submission was not confirmed. ${problem} Your draft is kept. Check the review queue before retrying to avoid sending the same test twice.`});
      }
    }
    finally {clearTimeout(deadline);if(unlockTimer)clearTimeout(unlockTimer);setSendingTest(false);}
  };

  const activeGuide=guideDestinations.filter(target=>target==='goal'?goalFormOpen:target.isConnected&&target.open).at(-1);
  const guideChoice=typeof activeGuide==='string'?activeGuide:activeGuide?.dataset.guideDestination;
  return <div ref={dashboard} className="sd-dashboard" data-guide-navigation="streamer-dashboard" data-guide-choice={guideChoice}>
    {!online && <div className="sd-alert" role="status"><Radio size={18}/><p>Heart is offline. Start Yap! to receive live alerts.{snapshot ? ' Your last loaded snapshot is shown below.' : ''}</p></div>}
    {error && <div className="sd-alert is-error" role="alert"><ShieldCheck size={18}/><p>{error}{snapshot ? ' Showing the last loaded snapshot.' : ' Your statistics have not loaded yet.'}</p><button className="button small" disabled={!online || loading} onClick={() => void refresh()}>Retry dashboard</button></div>}
    <StreamerQueueSummary queue={queue} error={queueError} online={online} onOpen={()=>onNavigate('queue')} firstAlert={firstAlert}/>
    <div className="sd-glance">
      <div className="sd-stat-grid">
        <button type="button" className="sd-stat" onClick={()=>showSection(recentHeading.current)}>
          <span>{viewIncludesTests?'Alerts today':'Contributions today'}</span>
          <strong>{todayCount??'—'}</strong>
          <small>View activity · {snapshot?.today_timezone??'UTC'}{viewIncludesTests?' · includes tests':''}</small>
        </button>
        <button type="button" className="sd-stat" onClick={()=>showSection(goalHeading.current)}>
          <span>Active goals</span>
          <strong>{snapshot?goals.filter(goal=>goal.active).length:'—'}</strong>
          <small>{goals.length?'Manage goals':'Set a goal'}</small>
        </button>
        <button type="button" className="sd-stat" onClick={()=>onNavigate('connections')}>
          <span>Connected providers</span>
          <strong>{providerCount??'—'}</strong>
          <small>{providerError?'Check connections':recovering?'Recovering delivery':providerCount===0?'Connect an account':'View connections'}</small>
        </button>
      </div>
      <div className="sd-toolbar">
        <div className="sd-toolbar-actions">
          {!firstAlert&&<Link className="button" href="/sandbox/?tab=donation"><FlaskConical size={15}/>Private preview</Link>}
          <button type="button" className="button" onClick={openTest} aria-description="Opens a test form for your live queue and OBS."><Radio size={15}/><span>Set up test alert<span aria-hidden="true"> for OBS</span></span></button>
          <button type="button" className="button" disabled={!online||loading} onClick={()=>void refresh()}><RefreshCw size={15} className={loading?'spin':''}/>Refresh</button>
        </div>
      </div>
    </div>
    <div className="sd-layout">
      <section className="panel sd-recent"><div className="panel-header"><h2 ref={recentHeading} tabIndex={-1}><Clock3 size={17}/>Latest donations</h2><span className="sd-history-caption">{viewIncludesTests ? 'Real tips + tests' : 'Real contributions'}</span></div><div className="panel-content">
        {recent.length ? <><ul className="sd-recent-list">{recent.slice(0, expandedHistory ? 50 : 5).map(donation => <li key={donation.id}><span className="sd-supporter-avatar">{donation.user.slice(0, 1).toUpperCase()}</span><div className="sd-supporter"><div><strong>{donation.user}</strong>{donation.is_test && <span className="sd-test-label">TEST</span>}</div><p>{donation.text}</p><time dateTime={donation.created_at}>{when(donation.created_at)}</time></div><div className="sd-support-amount"><strong>{money(donation.amount, donation.currency ?? 'USD')}</strong><span>{donation.currency ?? 'USD'}</span></div></li>)}</ul>{recent.length > 5 && <button className="text-button sd-history-more" onClick={() => setExpandedHistory(value => !value)}>{expandedHistory ? 'Show fewer' : `Show all ${recent.length} recent alerts`}</button>}</> : <p className="sd-quiet-state">{snapshot ? 'No donations yet. Your next contribution will appear here.' : 'Waiting to load your recent activity.'}</p>}
      </div></section>

      <details className="sd-setup-shortcuts" open={providerCount === 0 || Boolean(voiceReadiness && ((!speaking && !setup.visualOnly) || voiceReadiness.issues.length))}><summary>Stream setup shortcuts <span>Choose a voice, check your alert in OBS, then connect real donations</span></summary>
    <nav className="sd-setup-path" aria-label="Stream setup shortcuts">
      <button type="button" onClick={()=>onNavigate('voices')}><Mic2 size={18}/><span><strong>Choose a voice</strong><small>{speaking||!voiceReadiness?voiceLabel:'Optional for visual alerts'}</small></span><ArrowRight size={15}/></button>
      <button type="button" onClick={()=>onNavigate('moderation')}><ShieldCheck size={18}/><span><strong>Check allowed words</strong><small>Set your word and character filters</small></span><ArrowRight size={15}/></button>
      <button type="button" onClick={()=>onNavigate('overlay')}><PanelsTopLeft size={18}/><span><strong>Set up OBS overlay</strong><small>Design and copy your Browser Source</small></span><ArrowRight size={15}/></button>
      <button type="button" onClick={()=>onNavigate('connections')}><Link2 size={18}/><span><strong>Connect donations</strong><small>{!online?'Heart is offline':providerError?'Connection status unavailable':providerCount===null?'Checking providers…':providerCount?`${providerCount} ${providerCount===1?'provider connected':'providers connected'}`:'No donation provider connected'}</small></span><ArrowRight size={15}/></button>
    </nav>
      </details>
      <section className="panel sd-goals"><div className="panel-header"><h2 ref={goalHeading} tabIndex={-1}><Target size={17}/>Donation goals</h2><button className="button small" disabled={!online || !snapshot || Boolean(goalBusy)} onClick={() => beginGoal()}><Plus size={14}/>New goal</button></div><div className="panel-content">
        {goalFormOpen && <form className="sd-goal-form" aria-label={editingGoal ? 'Edit streaming goal' : 'Create streaming goal'} onSubmit={event => void saveGoal(event)}><div className="sd-form-heading"><h3>{editingGoal ? 'Edit your goal' : 'What are you working toward?'}</h3><button type="button" className="icon-button" aria-label="Close goal editor" disabled={Boolean(goalBusy)} onClick={() => setGoalFormOpen(false)}><X size={16}/></button></div><fieldset className="form-grid" aria-label="Goal details" disabled={goalBusy === 'save'}><label>Goal name<input ref={goalNameInput} required maxLength={80} value={draft.name} onChange={event => setDraft(current => ({ ...current, name: event.target.value }))} placeholder="e.g. A new microphone"/></label><label>Goal currency<select aria-label="Goal currency" value={draft.currency} disabled={Boolean(editingGoal?.current_amount)} onChange={event => setDraft(current => ({ ...current, currency: event.target.value }))}>{!currencies.includes(draft.currency as typeof currencies[number]) && <option value={draft.currency}>{draft.currency}</option>}{currencies.map(currency => <option key={currency}>{currency}</option>)}</select></label><label>Target amount<input required type="number" min="0.01" max="1000000000" step="0.01" value={draft.target_amount} onChange={event => setDraft(current => ({ ...current, target_amount: event.target.value }))}/></label><div className="sd-goal-switches"><label><input type="checkbox" checked={draft.active} onChange={event => setDraft(current => ({ ...current, active: event.target.checked }))}/>Goal is active</label><label><input type="checkbox" checked={draft.include_test} onChange={event => setDraft(current => ({ ...current, include_test: event.target.checked }))}/>Count test alerts toward this goal</label></div></fieldset><p className="sd-data-note">Goals count future contributions in their chosen currency.{editingGoal?.current_amount ? ' A goal with contributions keeps its original currency.' : ''} Test alerts are excluded unless you choose to count them.</p><div className="sd-form-actions"><button type="button" className="button" disabled={Boolean(goalBusy)} onClick={() => setGoalFormOpen(false)}>Cancel</button><button className="button primary" disabled={Boolean(goalBusy) || !draft.name.trim() || !Number.isFinite(Number(draft.target_amount)) || Number(draft.target_amount) <= 0}>{goalBusy === 'save' ? <LoaderCircle className="spin" size={14}/> : <Check size={14}/>} {editingGoal ? 'Save goal' : 'Create goal'}</button></div></form>}
        {goals.length ? <div className="sd-goal-list">{goals.map(goal => {
          const percent = Math.min(100, Math.max(0, goal.current_amount / goal.target_amount * 100));
          const reached = goal.current_amount >= goal.target_amount;
          return <article className={`sd-goal ${goal.active ? '' : 'is-paused'}`} key={goal.id} aria-label={`Goal ${goal.name}`}><div className="sd-goal-top"><span className={`sd-goal-status ${reached ? 'is-reached' : ''}`}>{reached ? <CircleCheck size={13}/> : <Target size={13}/>} {reached ? 'Goal reached' : goal.active ? 'In progress' : 'Paused'}</span><div><button className="icon-button" aria-label={`Edit ${goal.name}`} disabled={Boolean(goalBusy)} onClick={() => beginGoal(goal)}><Edit3 size={14}/></button><button className="icon-button" aria-label={`${goal.active ? 'Pause' : 'Resume'} ${goal.name}`} disabled={Boolean(goalBusy)} onClick={() => void toggleGoal(goal)}>{goalBusy === goal.id ? <LoaderCircle className="spin" size={14}/> : goal.active ? <Pause size={14}/> : <Play size={14}/>}</button><button className="icon-button" aria-label={`Delete ${goal.name}`} disabled={Boolean(goalBusy)} onClick={() => setDeleteGoalId(goal.id)}><Trash2 size={14}/></button></div></div><h3>{goal.name}</h3><div className="sd-goal-amount"><strong>{money(goal.current_amount, goal.currency)}</strong><span>of {money(goal.target_amount, goal.currency)}</span></div><progress max={goal.target_amount} value={Math.min(goal.target_amount, goal.current_amount)} aria-label={`${goal.name} progress`}/><div className="sd-goal-bottom"><span>{Math.round(percent)}% there</span><span>{goal.include_test ? 'Includes test alerts' : 'Real contributions only'}</span></div><GoalSource goal={goal}/>{deleteGoalId === goal.id && <div className="sd-delete-confirm"><p>Remove this goal? Your recorded contributions will stay in history.</p><button className="button small" disabled={Boolean(goalBusy)} onClick={() => setDeleteGoalId('')}>Keep goal</button><button className="button small" disabled={Boolean(goalBusy)} onClick={() => void removeGoal(goal)}>Delete goal</button></div>}</article>;
        })}</div> : snapshot && !goalFormOpen ? <div className="sd-empty sd-empty-goals"><Target size={28}/><h3>Set a donation goal</h3><p>Create a goal for your next upgrade, project, or reason to celebrate. Progress starts with your next matching contribution.</p><button className="button" disabled={!online} onClick={() => beginGoal()}><Plus size={14}/>Create your first goal</button></div> : !snapshot && <p className="sd-loading">Your goals will load when Heart connects.</p>}
      </div></section>

      <StreamSources snapshot={snapshot}/>
      <section data-advanced className="panel sd-contributions"><div className="panel-header"><h2><Coins size={17}/>Recent contributions</h2><label data-advanced className="sd-test-toggle" title="Include test alerts and older sandbox entries"><input type="checkbox" checked={includeTests} onChange={event => setIncludeTests(event.target.checked)}/>Show test alerts</label></div><div className="panel-content">
        {snapshot ? snapshot.totals.length ? <div className="sd-currency-grid">{snapshot.totals.map(total => {
          const today = snapshot.today_totals.find(item => item.currency === total.currency);
          const latest = recent.find(item => (item.currency ?? 'USD') === total.currency);
          return <article className="sd-currency" key={total.currency}><div><span>{total.currency}</span><ArrowUpRight size={15}/></div><strong>{money(total.amount, total.currency)}</strong><p>{total.count} recorded {total.count === 1 ? 'contribution' : 'contributions'}</p><small>Today {money(today?.amount ?? 0, total.currency)}</small>{latest && <div className="sd-latest-tip"><span>Latest: {latest.user}</span><b>{money(latest.amount, total.currency)}</b></div>}</article>;
        })}</div> : <div className="sd-empty"><Coins size={28}/><h3>No contributions yet</h3><p>{viewIncludesTests ? 'No contributions or test alerts have been recorded yet.' : 'Real contributions will appear here when your community sends a tip. Test alerts stay separate.'}</p><button className="button" onClick={() => onNavigate('connections')}>Connect a provider <ArrowRight size={14}/></button></div> : <div className="sd-loading" role="status">{online && loading ? <><LoaderCircle className="spin" size={18}/>Loading your contributions…</> : 'Connect Heart to load your contributions.'}</div>}
        {snapshot && <p className="sd-data-note">Recent history retained by Mymio. Each currency is counted separately.{viewIncludesTests ? ' Test alerts and older sandbox entries are included.' : ' Test alerts and older sandbox entries are hidden.'}</p>}
      </div></section>


      <section className="panel sd-readiness"><div className="panel-header"><h2><Radio size={17}/>Connection and voice status</h2><span className={`sd-connection-badge ${online && connected ? 'is-online' : ''}`}><span className={`status-dot ${online && connected ? 'online' : ''}`}/>{online && connected ? 'Feed connected' : 'Feed offline'}</span></div><div className="panel-content"><div className="sd-readiness-row"><span className="sd-readiness-icon"><Radio size={16}/></span><div><strong>Live alert feed</strong><small>{online ? connected ? 'Receiving events from Heart' : 'Waiting for the alert connection' : 'Start Mymio Heart to connect'}</small></div></div><div className="sd-readiness-row"><span className="sd-readiness-icon"><Mic2 size={16}/></span><div><strong>{voiceLabel}</strong><small>{voiceHelp}</small>{recheckVoiceMemory&&<button type="button" className="text-button" onClick={refreshVoiceReadiness}>Check memory again</button>}</div><button className="icon-button" aria-label="Choose Streamer voice rules" onClick={() => onNavigate('voices')}><ArrowRight size={15}/></button></div><div className="sd-readiness-row"><span className="sd-readiness-icon"><Link2 size={16}/></span><div><strong>{providerError ? 'Provider status unavailable' : providerCount ? `${providerCount} provider${providerCount === 1 ? '' : 's'} connected` : 'Connect your community'}</strong><small>{recovering ? 'Alert delivery needs attention' : 'Donation connections'}</small></div><button className="icon-button" aria-label="Open provider connections" onClick={() => onNavigate('connections')}><ArrowRight size={15}/></button></div><div className="sd-quick-actions"><button onClick={() => onNavigate('overlay')}><PanelsTopLeft size={15}/><span>Design your overlay</span><ArrowUpRight size={14}/></button><button onClick={() => onNavigate('moderation')}><ShieldCheck size={15}/><span>Review moderation</span><ArrowUpRight size={14}/></button></div></div></section>
      <div className="sd-alert-monitor"><OverlayPreview/></div>
      <details ref={sandbox} open={testDraft.open} onToggle={event=>setTestOpen(event.currentTarget.open)} className="panel sd-sandbox" data-guide-destination="obs-test"><summary><span className="sd-sandbox-icon"><Radio size={19}/></span><span><strong>Send a test alert</strong><small>Runs through your live queue and OBS</small></span><Plus size={16}/></summary><form className="panel-content" onSubmit={event => void sendTest(event)}>
        <p className="sd-data-note">These tests enter your live queue and can appear in OBS. For a private donation test, use the <Link href="/sandbox/?tab=donation">Speech sandbox</Link>.</p>
        <div className="form-grid">
          <label>From<input ref={testSender} required maxLength={80} value={testUser} onChange={event => setTestUser(event.target.value)}/></label>
          <label>Amount<input aria-label="Test donation amount" required type="number" min="0" max="1000000" step="0.01" value={testAmount} onChange={event => setTestAmount(event.target.value)}/></label>
          <label>Currency<select aria-label="Test donation currency" value={testCurrency} onChange={event => setTestCurrency(event.target.value)}>{currencies.map(currency => <option key={currency}>{currency}</option>)}</select></label>
        </div>
        <label className="spaced">Message<textarea aria-label="Donation message" required maxLength={1000} rows={3} value={testText} onChange={event => setTestText(event.target.value)}/></label>
        <details className="sd-test-options" open={Boolean(testVoice||testTier)||undefined}><summary>Voice and viewer tier</summary><div className="form-grid">
          <label>Voice profile<select aria-label="Test voice profile" value={testVoice} onChange={event => setTestVoice(event.target.value)}><option value="">Use saved voice rules</option>{profiles.map(profile => <option key={profile.id} value={profile.id}>{profile.name}</option>)}</select></label>
          <label>User tier<input maxLength={50} value={testTier} placeholder="Optional" onChange={event => setTestTier(event.target.value)}/></label>
        </div></details>
        <button className="button primary full spaced" disabled={!online || sendingTest || !testUser.trim() || !testText.trim()}>{sendingTest ? <LoaderCircle className="spin" size={15}/> : <Send size={15}/>}Trigger test alert</button>{!online && <p className="sd-data-note">Start Heart to send your test.</p>}
        {testFeedback&&<div id="streamer-test-feedback" className="notice sd-test-feedback" role={testFeedback.kind==='sent'?'status':'alert'}>
          <strong>{testFeedback.kind==='sent'?'Last test submitted':testFeedback.kind==='rejected'?'Test could not play':'Last test needs checking'}</strong>
          <p>{testFeedback.message}</p><p>Message: {testFeedback.submittedText.length>160?`${testFeedback.submittedText.slice(0,160)}…`:testFeedback.submittedText}</p>
          {testFeedback.kind!=='rejected'&&<>
            <details className="sd-test-options"><summary>Test missing from OBS?</summary><p>Check for a held message, paused delivery or speech preparation in the review queue. Then check that the browser source is visible in OBS.</p></details>
            <div className="sd-test-feedback-actions"><button type="button" className="button" onClick={()=>onNavigate('queue')}>Open review queue <ArrowRight size={14}/></button><Link className="button" href="/sandbox/?tab=donation">Open private donation test</Link></div>
          </>}
          {testFeedback.kind==='sent'&&<label className="source-setup-confirmation"><input type="checkbox" aria-label="I checked this test alert in OBS" checked={setup.testChecked} disabled={!setup.ready||!setup.obsAdded||!setup.testForCurrentSettings||dirty} onChange={event=>acknowledgeSetup('test',event.target.checked)}/><span>I checked this test alert in OBS.<small>{!setup.obsAdded?'First confirm that you added the saved source in Overlay & OBS.':!setup.testForCurrentSettings?'Saved settings changed after this test. Send another test before confirming.':'Confirm after the test appears and any expected audio plays.'}</small></span></label>}
          {testFeedback.kind==='sent'&&setup.testChecked&&providerCount===0&&<button type="button" className="button" onClick={()=>onNavigate('connections')}>Connect real donations<ArrowRight size={14}/></button>}
        </div>}
      </form></details>
    </div>
    <LiveCaptionsPanel/>
    <ActivityWidgetTools/>
  </div>;
}
