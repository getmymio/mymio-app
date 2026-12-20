'use client';

import {useCallback,useEffect,useRef,useState,type CSSProperties} from 'react';
import {Activity,ArrowDown,ArrowUp,BookOpen,Check,ChevronDown,ChevronRight,CircleAlert,Clapperboard,Ellipsis,ExternalLink,LayoutGrid,ListOrdered,LoaderCircle,Lock,LockOpen,Maximize2,MessageCircle,Minimize2,MonitorSmartphone,Pause,Pencil,Play,Plus,Radio,Settings2,ShieldCheck,SkipForward,Smartphone,Volume2,VolumeX,Wifi,WifiOff,X} from 'lucide-react';
import {appUrl} from '@/lib/application';
import {useLaunchpadConnection} from './launchpad-connection';
import {LaunchpadDialog,LaunchpadDisplayOptions,useLaunchpadDisplay} from './launchpad-device';
import {LaunchpadSetup} from './launchpad-setup';
import {LaunchpadEditor} from './launchpad-editor';
import {LaunchpadPresetPicker} from './launchpad-preset-picker';
import type {PadPresetStarter} from './launchpad-presets';
import {LaunchpadButton} from './launchpad-button';
import {LaunchpadNetwork,LaunchpadPair} from './launchpad-network';
import {LaunchpadSections,type LaunchpadSectionId} from './launchpad-pages';
import {GroundDashboard,MultiChat} from './launchpad-ground';
import {LaunchpadQuickControls} from './launchpad-quick-controls';
import {ObsProductionPanel} from './obs-production';
import {MeldControls} from './production-meld-controls';
import {LaunchpadPollPrompt} from './launchpad-poll-prompt';
import {getBoards,LaunchpadBoardManager} from './launchpad-boards';
import {tileColor} from './launchpad-tiles';
import {launchpadTileState} from './launchpad-tile-state';
import {boardButtonLimit,phoneButtonLimit,padError,type PadAlert,type PadBoard,type PadButtonGesture,type PadCommand,type PadState,type PadTile,type PollPromptAnswers,type QuickPollDefaults} from './launchpad-types';
import './launchpad.css';

const destinations=[['board','Board',LayoutGrid],['queue','Queue',ListOrdered],['dashboard','Dashboard',Activity],['controls','Quick Controls',Settings2]] as const;
const popupDestinations=[...destinations,['chat','Multi-chat',MessageCircle]] as const;
type Destination=LaunchpadSectionId;
const compactTitles:Record<Destination,string>={board:'Launchpad',queue:'Queue',dashboard:'Dashboard',controls:'Quick Controls',chat:'Multi-chat'};
const moderatorButton=(tile:PadTile)=>tile.steps.length===1&&(tile.behavior==='prompt'?tile.steps[0].action==='chatbot_poll_prompt':
  (tile.behavior??'press')==='press'&&['twitch_create_prediction','chatbot_poll_start'].includes(tile.steps[0].action));
const lockPreference='mymio:launchpad:locked:v1';
const boardPreference='mymio:launchpad:board:v1';
let launchpadPopup:Window|null=null;
const money=(value:number,currency:string)=>{try{return new Intl.NumberFormat(undefined,{style:'currency',currency,maximumFractionDigits:2}).format(value);}catch{return String(value)+' '+currency;}};
const prettyStatus:Record<string,string>={held:'Needs review',reviewing:'Checking',queued:'Queued',delivering:'In delivery',delivered:'Delivered',rejected:'Rejected',failed:'Failed',skipped:'Skipped'};
type Run=(key:string,op:string,data:Record<string,unknown>,message:string)=>Promise<boolean>;
type QueueFilter='waiting'|'review'|'history';

function AlertSummary({alert}:{alert:PadAlert}){
  const received=alert.original_text??alert.text,spoken=alert.spoken_text??alert.text;
  const changed=alert.status==='held'&&received!==spoken;
  return <div className="lp-alert-copy"><div><strong>{alert.user||'Viewer'}</strong><span>{money(alert.amount,alert.currency)}</span>{alert.is_test&&<small>Manual / test</small>}</div>{changed?<dl className="lp-wording"><div><dt>Received</dt><dd>{received||'Empty'}</dd></div><div><dt>Ready for speech</dt><dd>{spoken||'No spoken words'}</dd></div></dl>:<p>{alert.text||'No message'}</p>}</div>;
}
function PadOverview({state}:{state:PadState}){
  const {dashboard,queue,obs}=state;
  return <div className="lp-ground-overview">
    <div className="lp-metrics"><article><span><Radio size={17}/> Delivery</span><strong>{queue.paused?'Paused':queue.scene_paused?'Paused by scene':'Running'}</strong></article><article><span><ShieldCheck size={17}/> Needs review</span><strong>{queue.counts.held??0}</strong></article><article><span><Clapperboard size={17}/> OBS</span><strong>{obs.scene||obs.status||'Disconnected'}</strong></article></div>
    <div className="lp-dashboard-grid"><div className="lp-panel"><h3>Donations</h3>{dashboard.totals.length?dashboard.totals.map(row=><div key={row.currency} className="lp-data-row"><strong>{money(row.amount,row.currency)}</strong><span>{row.count} {row.count===1?'donation':'donations'}</span></div>):<p>No donations recorded yet.</p>}</div>
      <div className="lp-panel"><h3>Goals</h3>{dashboard.goals.filter(g=>g.active).length?dashboard.goals.filter(g=>g.active).map((g,i)=><div key={i} className="lp-goal"><div><strong>{g.name}</strong><span>{money(g.current_amount,g.currency)} / {money(g.target_amount,g.currency)}</span></div><progress value={Math.max(0,g.current_amount)} max={Math.max(g.target_amount,.01)} aria-label={g.name}/></div>):<p>No active donation goals.</p>}</div></div>
    <div className="lp-panel"><h3>Recent donations</h3>{dashboard.recent.length?dashboard.recent.map(a=><div className="lp-queue-row" key={a.id}><AlertSummary alert={a}/></div>):<p>Recent donations will appear here.</p>}</div>
  </div>;
}
function PadQueue({state,ready,run,busy,filter,setFilter,compact=false}:{state:PadState;ready:boolean;run:Run;busy:Set<string>;filter:QueueFilter;setFilter:(filter:QueueFilter)=>void;compact?:boolean}){
  const {queue}=state;
  const items=queue.items.filter(a=>filter==='review'?a.status==='held':filter==='waiting'?['queued','held','reviewing','delivering'].includes(a.status):true);
  return <section aria-label="Donation queue" data-launchpad-queue-view={filter}><div className="lp-section-title">{!compact&&<h2>Donation queue</h2>}<div className="lp-actions">
    <button type="button" className="lp-button" disabled={!ready||busy.has('queue')} onClick={()=>void run('queue','queue_pause',{value:!queue.paused},queue.paused?'Delivery resumed.':'Delivery paused.')}>{queue.paused?<Play size={16}/>:<Pause size={16}/>} {queue.paused?'Resume delivery':'Pause delivery'}</button>
    {queue.muted!==undefined&&<button type="button" className="lp-button" disabled={!ready||busy.has('mute')} aria-pressed={queue.muted}
      onClick={()=>void run('mute','queue_mute',{value:!queue.muted},queue.muted?'Alert sound on.':'Alert sound muted.')}>{queue.muted?<VolumeX size={16}/>:<Volume2 size={16}/>} {queue.muted?'Unmute alerts':'Mute alerts'}</button>}
    {queue.active?.delivery_phase==='displaying'&&<button type="button" className="lp-button" disabled={!ready||busy.has('skip')}
      onClick={()=>void run('skip','queue_skip',{alert_id:queue.active?.id},'Alert skipped.')}><SkipForward size={16}/>Skip alert</button>}
  </div></div>
    {queue.scene_paused&&<p className="lp-notice">{compact?'Paused by OBS.':'Delivery is paused by the current OBS scene.'}</p>}
    {queue.active&&<div className="lp-now-playing"><Radio size={19}/><div><small>In delivery</small><AlertSummary alert={queue.active}/></div></div>}
    <div className="lp-segments" aria-label="Queue view">{([['waiting','Pending'],['review',compact?'Review':'Needs review'],['history',compact?'History':'Recent history']] as const).map(([k,l])=><button type="button" key={k} aria-pressed={k===filter} onClick={()=>setFilter(k)}>{l}{k==='review'&&queue.counts.held>0?' · '+queue.counts.held:''}</button>)}</div>
    <div className="lp-panel">{items.length?items.map(a=>{
      const status=a.delivery_phase==='skipped'?'skipped':a.status;
      return <div className="lp-queue-row" key={a.id}><div className="lp-queue-text"><span className={'lp-status lp-'+status}>{prettyStatus[status]??status}</span>
        <AlertSummary alert={a}/>{a.review_reason&&status==='held'&&<p className="lp-warning">{a.review_reason}</p>}</div>
        {status==='held'&&<div className="lp-actions"><button className="lp-button" type="button" disabled={!ready||busy.has(a.id)}
          onClick={()=>void run(a.id,'review_alert',{alert_id:a.id,decision:'approve'},'Alert approved.')}><Check size={16}/> Approve</button>
          <button className="lp-button lp-danger" type="button" disabled={!ready||busy.has(a.id)}
            onClick={()=>void run(a.id,'review_alert',{alert_id:a.id,decision:'reject'},'Alert rejected.')}><X size={16}/> Reject</button></div>}
        {queue.muted!==undefined&&(status==='delivered'||status==='skipped')&&<button className="lp-button" type="button" disabled={!ready||busy.has(a.id)}
          onClick={()=>void run(a.id,'queue_replay',{alert_id:a.id},'Replay sent to the queue.')}><Play size={16}/>Replay</button>}
      </div>;
    }):<div className="lp-empty"><ListOrdered size={30}/><strong>{filter==='review'?'Nothing needs review':filter==='waiting'?'The queue is clear':'No recent queue activity'}</strong></div>}</div></section>;
}
function BoardMonitor({state,ready,onQueue}:{state:PadState;ready:boolean;onQueue:(review:boolean)=>void}){
  const {queue,obs}=state;
  const held=queue.counts.held??0;
  const waiting=(queue.counts.queued??0)+(queue.counts.reviewing??0);
  const paused=queue.paused||queue.scene_paused;
  const delivery=!ready?'Connection lost':queue.paused?'Paused':queue.scene_paused?'Paused by OBS':'Ready';
  const obsStatus=obs.status==='connected'?obs.scene||'Connected':obs.status==='connecting'?'Connecting':'Disconnected';
  return <aside className="lp-deck-monitor" aria-labelledby="lp-monitor-heading">
    <h2 id="lp-monitor-heading">Live status</h2>
    <div className="lp-monitor-state" data-tone={!ready?'muted':paused?'paused':'running'}>
      <Radio size={19}/><div><span>Alert delivery</span><strong>{delivery}</strong></div>
    </div>
    <div className="lp-monitor-state" data-tone={held?'waiting':'muted'}>
      <ListOrdered size={19}/><div><span>Donation queue</span><strong>{held} to review · {waiting} waiting</strong></div>
    </div>
    <div className="lp-monitor-state" data-tone={obs.status==='connected'?'running':'muted'}>
      <Clapperboard size={19}/><div><span>OBS program scene</span><strong>{obsStatus}</strong></div>
    </div>
    {ready&&queue.active&&<p className="lp-monitor-note">In delivery <strong>{queue.active.user||'Viewer'}</strong></p>}
    {ready&&queue.message&&<p className="lp-monitor-note">{queue.message}</p>}
    <div className="lp-monitor-actions">
      <button type="button" className="lp-button" onClick={()=>onQueue(held>0)}>{held>0?'Review alerts':'Open queue'} <ChevronRight size={15}/></button>
      {obs.status==='disconnected'&&<a className="lp-link" href={appUrl('live','/streamer/?tab=connections')}>Connect OBS</a>}
    </div>
  </aside>;
}

export function Launchpad({embedded=false}:{embedded?:boolean}={}){
  const {state,remote,role,connection,command,reconnect}=useLaunchpadConnection();
  const deck=useRef<HTMLElement>(null);
  const compactHeading=useRef<HTMLHeadingElement>(null);
  const focusHeading=useRef(false);
  const display=useLaunchpadDisplay(embedded?deck:undefined);
  const [active,setActive]=useState<Destination>('board'),[edit,setEdit]=useState(false);
  const [panel,setPanel]=useState<'options'|'devices'|'boards'|null>(null);
  const [showSetup,setShowSetup]=useState(false);
  const [popup,setPopup]=useState(false),[queueFilter,setQueueFilter]=useState<QueueFilter>('waiting');
  const [boardId,setBoardId]=useState('');
  useEffect(()=>{setPopup(new URL(location.href).searchParams.get('window')==='1');},[]);
  const [editor,setEditor]=useState<{board:PadBoard;tile:PadTile|null;starter?:PadPresetStarter}|null>(null);
  const [presetBoardId,setPresetBoardId]=useState<string|null>(null);
  const [pollPrompt,setPollPrompt]=useState<{tileId:string;settings:QuickPollDefaults}|null>(null);
  const [feedback,setFeedback]=useState<{message:string;error?:boolean}|null>(null);
  const busyRef=useRef(new Set<string>()),[busy,setBusy]=useState(new Set<string>()),[last,setLast]=useState('');
  const compact=!embedded;
  const popupChat=compact&&popup;
  const [locked,setLocked]=useState(false),[lockLoaded,setLockLoaded]=useState(false);
  const [compactCapacity,setCompactCapacity]=useState(phoneButtonLimit);
  const capacity=compact?compactCapacity:boardButtonLimit;
  const ready=connection==='ready';
  const canOperate=ready&&(embedded||lockLoaded&&!locked);
  const moderator=role==='moderator';
  const canRunPad=canOperate&&!moderator;
  const boards=state?getBoards(state):[];
  const currentPromptTile=pollPrompt?boards.find(board=>board.tiles.some(tile=>tile.id===pollPrompt.tileId))?.tiles.find(tile=>tile.id===pollPrompt.tileId):undefined;
  const currentPromptStep=currentPromptTile?.steps[0];
  const promptOutdated=Boolean(pollPrompt&&(currentPromptTile?.behavior!=='prompt'||currentPromptStep?.action!=='chatbot_poll_prompt'||
    currentPromptStep.settings.target!==pollPrompt.settings.target||currentPromptStep.settings.platform!==pollPrompt.settings.platform||
    currentPromptStep.settings.duration!==pollPrompt.settings.duration));
  const selectedBoard=boards.find(board=>board.id===boardId)??boards[0];
  const permitted=(tile:PadTile)=>!moderator||moderatorButton(tile);
  const sharedButtons=boards.flatMap(board=>board.tiles.filter(tile=>tile.sticky&&permitted(tile)).map(tile=>({tile,board})));
  const localButtons=selectedBoard?.tiles.filter(tile=>!tile.sticky&&permitted(tile)).map(tile=>({tile,board:selectedBoard}))??[];
  const buttonCount=sharedButtons.length+localButtons.length;
  const visibleButtons=[...sharedButtons,...localButtons].slice(0,capacity);
  const hiddenButtonCount=Math.max(0,buttonCount-capacity);
  const canEditBoard=canRunPad&&!!state&&(!!state.boards||state.board.tiles.length<=phoneButtonLimit);
  const presetBoard=boards.find(board=>board.id===presetBoardId);
  const presetSlots=presetBoard?Math.max(0,Math.min(boardButtonLimit-presetBoard.tiles.length,
    capacity-sharedButtons.length-presetBoard.tiles.filter(tile=>!tile.sticky).length)):0;
  const presetUnavailable=!presetBoard?'This board was removed. Choose another board.':!canEditBoard?'Reconnect Launchpad to add a button.':
    presetSlots===0?'This board is full. Choose another board to add a button.':undefined;
  const Surface=embedded?'section':'main';
  const held=state?.queue.counts.held??0;
  const paused=Boolean(state&&(state.queue.paused||state.queue.scene_paused));
  const queueLabel=['Donation queue',held>0?`${held} to review`:'',paused?'delivery paused':'',ready?'':'offline'].filter(Boolean).join(', ');
  useEffect(()=>{
    try{
      const requested=new URLSearchParams(window.location.search).get('board');
      setBoardId(requested??localStorage.getItem(boardPreference)??'');
      if(compact)setLocked(localStorage.getItem(lockPreference)==='on');
    }catch{}
    if(compact)setLockLoaded(true);
  },[compact]);
  useEffect(()=>{
    if (new URLSearchParams(window.location.search).has('board')) return;
    const board=state?.show_board_id;
    if (board === undefined) return;
    try {setBoardId(board ?? localStorage.getItem(boardPreference) ?? '');}
    catch {setBoardId(board ?? '');}
  },[state?.show_board_id]);
  useEffect(()=>{
    if(!compact)return;
    const larger=window.matchMedia('(min-width: 700px) and (min-height: 540px), (min-width: 760px) and (pointer: fine)');
    const update=()=>setCompactCapacity(larger.matches?boardButtonLimit:phoneButtonLimit);
    update();
    larger.addEventListener('change',update);
    return ()=>larger.removeEventListener('change',update);
  },[compact]);
  useEffect(()=>{
    if(!focusHeading.current)return;
    focusHeading.current=false;
    compactHeading.current?.focus({preventScroll:true});
  },[active,edit]);
  useEffect(()=>{
    if(!compact||connection!=='pair')return;
    setActive('board');setEdit(false);setPanel(null);setEditor(null);setPresetBoardId(null);setPollPrompt(null);setFeedback(null);setQueueFilter('waiting');
  },[compact,connection]);
  useEffect(()=>{
    if(!compact||!feedback||feedback.error)return;
    const timer=setTimeout(()=>setFeedback(null),2400);
    return ()=>clearTimeout(timer);
  },[compact,feedback]);
  function selectBoard(id:string){
    setBoardId(id);
    try{localStorage.setItem(boardPreference,id);}catch{}
  }
  function navigate(destination:Destination,focus=true){
    if(compact&&destination!==active){
      focusHeading.current=focus;
      setEdit(false);
    }
    setPanel(null);
    setActive(destination);
  }
  function openQueue(review=false){
    setQueueFilter(review?'review':'waiting');
    navigate('queue');
  }
  function setEditing(value:boolean){
    if(value&&!canEditBoard)return;
    if(compact&&(value!==edit||active!=='board'))focusHeading.current=true;
    setPanel(null);
    setActive('board');
    setEdit(value);
  }
  function openButton(tile:PadTile,board=selectedBoard){
    if(canEditBoard&&board)setEditor({board,tile});
  }
  function openPresetLibrary(){
    if(canEditBoard&&selectedBoard&&buttonCount<capacity)setPresetBoardId(selectedBoard.id);
  }
  async function addPresets(tiles:PadTile[]){
    if(presetUnavailable||!presetBoard)throw new Error(presetUnavailable??'Choose a board to add a button.');
    if(!tiles.length||tiles.length>presetSlots)throw new Error(`Choose up to ${presetSlots} buttons for this board.`);
    await command('save_board',{...(state?.boards?{board_id:presetBoard.id}:{}),revision:presetBoard.revision,tiles:[...presetBoard.tiles,...tiles]});
    setPresetBoardId(null);
    setFeedback({message:`${tiles.length===1?tiles[0].label:tiles.length+' buttons'} added to ${presetBoard.name}.`});
  }
  function customizePreset(starter?:PadPresetStarter){
    if(presetUnavailable||!presetBoard)return;
    setEditor({board:presetBoard,tile:null,starter});
    setPresetBoardId(null);
  }
  function toggleLock(){
    const enabled=!locked;
    setLocked(enabled);
    if(enabled)setEdit(false);
    try{localStorage.setItem(lockPreference,enabled?'on':'off');}catch{}
  }
  function popOut(){
    const url=new URL(appUrl('live','/launchpad/'),location.origin);
    url.searchParams.set('window','1');
    if(launchpadPopup&&!launchpadPopup.closed){
      try{if(launchpadPopup.location.href===url.href){launchpadPopup.focus();return;}}catch{/* The popup was navigated away. */}
    }
    const child=window.open(url.href,'mymio-live-launchpad','popup=yes,width=860,height=690,resizable=yes,scrollbars=yes');
    if(child){launchpadPopup=child;child.focus();}else setFeedback({error:true,message:'The browser blocked the Launchpad window. Allow pop-ups for Mymio and try again.'});
  }
  const run=useCallback<Run>(async(key,op,data,message)=>{
    if(!canOperate||busyRef.current.has(key))return false;
    busyRef.current.add(key);setBusy(new Set(busyRef.current));setFeedback(null);
    try{const reply=await command(op,data);setFeedback({message:reply.message||message});return true;}
    catch(e){setFeedback({message:padError(e),error:true});return false;}
    finally{busyRef.current.delete(key);setBusy(new Set(busyRef.current));}
  },[canOperate,command]);
  const launch=useCallback(async(tile:PadTile,gesture:PadButtonGesture,activation?:string)=>{
    const data={tile_id:tile.id,...(gesture!=='press'||activation?{gesture}:{}),...(activation?{activation_id:activation}:{})};
    if(gesture==='release'){
      // A button may still need to release after the board is locked or closed.
      if(ready&&activation)try{await command('run_tile',data);}
      catch(reason){setFeedback({message:padError(reason),error:true});}
      return;
    }
    if(!canOperate||edit||pollPrompt||moderator&&!moderatorButton(tile))return;
    if(tile.behavior==='prompt'){
      const step=tile.steps[0];
      if(step?.action==='chatbot_poll_prompt'){
        setFeedback(null);
        setPollPrompt({tileId:tile.id,settings:step.settings});
      }
      return;
    }
    if(await run(tile.id,'run_tile',data,tile.label+' triggered.'))setLast(tile.id);
  },[ready,canOperate,moderator,edit,pollPrompt,run,command]);
  async function submitPollPrompt(answers:PollPromptAnswers){
    if(!pollPrompt||promptOutdated||!canOperate)throw new Error('Reopen this button before creating a poll.');
    const result=await command('run_tile',{tile_id:pollPrompt.tileId,prompt:answers});
    setLast(pollPrompt.tileId);
    setPollPrompt(null);
    setFeedback({message:result.message||'Poll created.'});
  }
  async function reorder(tile:PadTile,step:number){
    if(!selectedBoard||!canEditBoard)return;
    const index=visibleButtons.findIndex(button=>button.tile.id===tile.id);
    const neighbour=visibleButtons[index+step];
    if(!neighbour||neighbour.board.id!==selectedBoard.id||neighbour.tile.sticky)return;
    const tiles=selectedBoard.tiles.slice();
    const src=tiles.findIndex(item=>item.id===tile.id),dest=tiles.findIndex(item=>item.id===neighbour.tile.id);
    if(src<0||dest<0)return;
    [tiles[src],tiles[dest]]=[tiles[dest],tiles[src]];
    await run('order','save_board',{...(state?.boards?{board_id:selectedBoard.id}:{}),revision:selectedBoard.revision,tiles},'Button moved.');
  }
  const pads=selectedBoard?visibleButtons.map(({tile,board},i)=>{
    return <div key={tile.id} className="lp-tile-wrap" style={{'--tile-ink':tileColor(tile.color)} as CSSProperties}>
      <LaunchpadButton tile={tile} nextIndex={state?.toggle_positions?.[tile.id]??0} active={canOperate&&active==='board'&&!panel&&!editor&&!presetBoardId}
        edit={edit} running={busy.has(tile.id)} last={last===tile.id} compact={compact} showShortcut={embedded||popup}
        shortcutEnabled={canRunPad} shortcutScope={embedded?deck:undefined} live={state?launchpadTileState(tile,state):undefined}
        onEdit={()=>openButton(tile,board)} onTrigger={launch}/>
      {edit&&!tile.sticky&&<div className="lp-order">
        <button type="button" disabled={!canEditBoard||i===sharedButtons.length||busy.has('order')} aria-label={'Move '+tile.label+' earlier'} onClick={()=>void reorder(tile,-1)}><ArrowUp size={16}/></button>
        <button type="button" disabled={!canEditBoard||i===visibleButtons.length-1||busy.has('order')} aria-label={'Move '+tile.label+' later'} onClick={()=>void reorder(tile,1)}><ArrowDown size={16}/></button>
      </div>}
    </div>;
  }):[];
  if(selectedBoard&&!locked&&!moderator&&(embedded&&edit||!pads.length)&&buttonCount<capacity){
    pads.push(<button key="add" type="button" className="lp-new-tile" disabled={!canEditBoard} onClick={openPresetLibrary}><Plus size={28}/>Add button</button>);
  }
  const sections=state&&selectedBoard?{
    board:<div className={embedded?'lp-deck-layout':undefined}>
      <section className={embedded?'lp-deck-main':undefined} aria-label="Action board">
        <div className="lp-board-toolbar">
          {embedded&&<h2>Action board</h2>}
          <div className="lp-board-tools">
            <label className="lp-board-select"><LayoutGrid size={17} aria-hidden="true"/><select aria-label="Active board" value={selectedBoard.id} onChange={event=>selectBoard(event.target.value)}>
              {boards.map(board=><option value={board.id} key={board.id}>{board.name}</option>)}
            </select><ChevronDown className="lp-board-chevron" size={15} aria-hidden="true"/></label>
            {!moderator&&<button type="button" className="lp-icon lp-board-manage" aria-label="Manage boards" title="Manage boards" disabled={locked} onClick={()=>setPanel('boards')}><Settings2 size={18}/></button>}
            {embedded&&<button type="button" className="lp-button" disabled={!canEditBoard} onClick={()=>setEditing(!edit)}>{edit?<Check size={17}/>:<Pencil size={16}/>} {edit?'Done editing':'Edit board'}</button>}
          </div>
          {hiddenButtonCount>0?<span className="lp-board-extra">{hiddenButtonCount} more on tablet</span>
            :edit&&buttonCount>=capacity&&<span className="lp-board-limit">Board full · {capacity} buttons</span>}
        </div>
        {embedded&&edit&&<p className="lp-board-edit-tip">Select a button to change its actions.</p>}
        {moderator&&<p className="lp-notice">Moderator access. Open Quick Controls for alerts, polls and predictions.</p>}
        {pads.length?<div className="lp-tiles">{pads}</div>:!moderator&&<p className="lp-empty">Unlock to add a button.</p>}
      </section>
      {embedded&&<BoardMonitor state={state} ready={ready} onQueue={openQueue}/>}
    </div>,
    queue:<PadQueue state={state} ready={canOperate} busy={busy} run={run} filter={queueFilter} setFilter={setQueueFilter} compact={compact}/>,
    dashboard:<GroundDashboard state={state} compact={compact} active={active==='dashboard'} operate={canOperate} moderator={moderator} command={command} separateChat={popupChat}
      privateInbox={!moderator&&remote===false&&!locked}
      replay={id=>void run(id,'queue_replay',{alert_id:id},'Replay sent to the queue.')} overview={<PadOverview state={state}/>}/>,
    chat:<section className="lp-ground lp-popup-chat" aria-label="Live chat feed">
      <MultiChat state={state} composer={moderator?undefined:{operate:canOperate,command,collapsed:true}} privateInbox={!moderator&&remote===false&&!locked}
        feature={state.featured_question&&(!moderator||state.featured_question.paired_moderators)?{operate:canOperate,command,compact}:undefined}/>
    </section>,
    controls:<><LaunchpadQuickControls state={state} ready={canOperate} busy={busy} run={run} command={command} moderator={moderator}
      compact={compact} active={active==='controls'} local={remote===false} locked={locked} onQueue={openQueue} onSaved={message=>setFeedback({message})}/>
      {remote===false&&active==='controls'&&<><ObsProductionPanel locked={locked||!canOperate}/>
        <MeldControls locked={locked||!canOperate}/></>}</>,
  }:null;
  return <Surface ref={deck} className={'launchpad-shell'+(embedded?' lp-embedded':' lp-compact')} aria-labelledby="lp-heading" data-popup={popupChat||undefined} data-connected={ready?'true':'false'} data-launchpad-section={active} data-controls-locked={locked||undefined} data-board-capacity={capacity}>
    {embedded?<header className="lp-top">
      <h1 id="lp-heading">Launchpad</h1>
      <div className="lp-top-tools lp-deck-tools">
        <span className={'lp-connection lp-'+connection}>{ready?<Wifi size={15}/>:connection==='offline'?<WifiOff size={15}/>:<Radio size={15}/>}<span>{ready?'Connected':connection==='offline'?'Disconnected':connection==='pair'?'Pair device':'Connecting'}</span></span>
        {remote!==true&&<button type="button" className="lp-button" onClick={()=>setShowSetup(true)}><BookOpen size={17}/>Setup &amp; guide</button>}
        {remote===false&&!popup&&<button type="button" className="lp-button lp-popout" onClick={popOut} aria-label="Pop out Launchpad" title="Pop out Launchpad"><ExternalLink size={16}/><span>Pop out</span></button>}
        {display.canFull&&<button type="button" className="lp-icon" aria-label={display.full?'Exit full screen':'Enter full screen'} title={display.full?'Exit full screen':'Enter full screen'} onClick={()=>void display.toggleFullscreen()}><Maximize2 size={18}/></button>}
        <button type="button" className="lp-button" onClick={()=>setPanel('devices')}><MonitorSmartphone size={18}/>Devices</button>
      </div>
    </header>:<header className="lp-compact-header">
      <h1 id="lp-heading" className="lp-compact-name" ref={compactHeading} tabIndex={-1}>{edit?'Edit board':compactTitles[active]}</h1>
      {state&&connection!=='pair'&&<>
        {edit&&buttonCount>0&&buttonCount<capacity&&<button type="button" className="lp-icon" disabled={!canEditBoard} aria-label="Add button" title="Add button" onClick={openPresetLibrary}><Plus size={22}/></button>}
        {edit&&<button type="button" className="lp-button" aria-label="Done editing" onClick={()=>setEditing(false)}><Check size={17}/>Done</button>}
        {popupChat&&active!=='chat'&&!edit&&<button type="button" className="lp-button lp-chat-shortcut" aria-label="Open Multi-chat" title="Open Multi-chat"
          onClick={()=>navigate('chat')}><MessageCircle size={18}/><span>Chat</span></button>}
        {active!=='queue'&&!edit&&<button type="button" className="lp-compact-queue" data-tone={!ready?'offline':held?'waiting':paused?'paused':'running'} aria-label={queueLabel}
          onClick={()=>openQueue(held>0)}>{!ready?<WifiOff size={18}/>:paused?<Pause size={18}/>:<ListOrdered size={18}/>}<span>{!ready?'Offline':held?`${held} to review`:paused?'Paused':'Queue'}</span></button>}
      </>}
      {lockLoaded&&connection!=='pair'&&(state||connection==='offline'&&locked)&&<>
        <button type="button" className="lp-icon lp-lock-button" aria-label="Lock controls" aria-pressed={locked} title={locked?'Unlock controls':'Lock controls'} onClick={toggleLock}>
          {locked?<Lock size={19}/>:<LockOpen size={19}/>}
        </button>
        <span className="lp-lock-note" role="status">{locked?'Controls locked.':''}</span>
      </>}
      {state&&connection!=='pair'&&<>
        {!edit&&<button type="button" className="lp-icon lp-menu-trigger" aria-label="More options" title="More options" aria-haspopup="dialog" aria-expanded={panel!==null}
          onClick={()=>setPanel('options')}><Ellipsis size={23}/></button>}
      </>}
    </header>}
    {embedded&&state&&connection!=='pair'&&<nav className="lp-nav" aria-label="Launchpad sections">{destinations.map(([id,title,Icon])=><button type="button" key={id} aria-current={active===id?'page':undefined} onClick={()=>id==='queue'?openQueue():navigate(id)}><Icon size={18}/><span>{title}</span>{id==='queue'&&held>0&&<b>{held}</b>}</button>)}</nav>}
    <div className="lp-work">
      {connection==='pair'?<LaunchpadPair onPaired={reconnect}/>:<>
        {connection==='offline'&&<div role="status" className="lp-offline"><WifiOff size={20}/><span>{compact?'Reconnecting…':'Connection lost. Reconnecting to Mymio Live…'}</span><button className="lp-button" onClick={reconnect} type="button">Retry now</button></div>}
        {!state&&connection!=='offline'&&<div className="lp-empty" role="status"><LoaderCircle className="lp-spin" size={24}/><strong>{compact?'Connecting…':'Connecting to your board…'}</strong></div>}
        {sections&&(embedded?sections[active]:<LaunchpadSections active={active} onChange={destination=>navigate(destination,false)}
          sections={(popupChat?popupDestinations:destinations).map(([id,label])=>({id,label,content:sections[id]}))}/>)}
      </>}
      {display.notice&&panel!=='devices'&&<p role="status" className="lp-notice">{display.notice}</p>}
    </div>
    {feedback&&<div className={'lp-feedback'+(feedback.error?' lp-error':'')} role={feedback.error?'alert':'status'}>{feedback.error?<CircleAlert size={18}/>:<Check size={18}/>}<span>{feedback.message}</span><button type="button" className="lp-icon" aria-label="Dismiss feedback" onClick={()=>setFeedback(null)}><X size={15}/></button></div>}
    {embedded&&showSetup&&remote!==true&&<LaunchpadSetup ready={ready} obsConnected={state?.obs.status==='connected'} canEditBoard={canEditBoard}
      onClose={()=>setShowSetup(false)}
      onBoard={()=>{setShowSetup(false);if(canEditBoard)setEditing(true);else navigate('board');}}
      onDevices={()=>{setShowSetup(false);setPanel('devices');}}
      onQueue={()=>{setShowSetup(false);openQueue(held>0);}}/>}
    {panel==='boards'&&selectedBoard&&<LaunchpadBoardManager compact={compact} available={Boolean(state?.boards)} online={canOperate}
      board={selectedBoard} count={boards.length} command={command} onClose={()=>setPanel(null)} onSaved={(board,message)=>{
        selectBoard(board.id);setPanel(null);setFeedback({message});
      }}/>}
    {panel&&panel!=='boards'&&<LaunchpadDialog compact={compact} title={panel==='options'?'More options':embedded?'Devices':'Display & devices'} onClose={()=>setPanel(null)}>
      {panel==='options'?<div className="lp-compact-actions">
        <button type="button" className="lp-button" disabled={!canEditBoard} onClick={()=>setEditing(true)}><Pencil size={19}/>Edit board</button>
        <button type="button" className="lp-button" onClick={()=>setPanel('devices')}><MonitorSmartphone size={19}/>Display &amp; devices</button>
        {display.canFull&&<button type="button" className="lp-button" onClick={()=>{setPanel(null);void display.toggleFullscreen();}}>
          {display.full?<Minimize2 size={19}/>:<Maximize2 size={19}/>} {display.full?'Exit full screen':'Enter full screen'}
        </button>}
        {remote===false&&!popup&&<>
          <a className="lp-button" href={appUrl('live','/launchpad/board/')}><LayoutGrid size={19}/>Open in Live</a>
          <button type="button" className="lp-button" onClick={()=>{setPanel(null);popOut();}}><ExternalLink size={19}/>Pop out</button>
        </>}
      </div>:<>
        <LaunchpadDisplayOptions display={display} compact={compact}/>
        {remote===false&&<LaunchpadNetwork/>}
        {embedded&&remote===true&&<p className="lp-device-origin"><Smartphone size={16}/> Paired devices share the streaming computer’s board.</p>}
      </>}
    </LaunchpadDialog>}
    {presetBoardId&&state&&!locked&&connection!=='pair'&&<LaunchpadPresetPicker state={state} compact={compact} boardName={presetBoard?.name??'your board'}
      availableSlots={presetSlots} command={command} unavailable={presetUnavailable} onClose={()=>setPresetBoardId(null)}
      onAdd={tile=>addPresets([tile])} onAddMany={addPresets} onCustomize={customizePreset}/>}
    {pollPrompt&&state&&connection!=='pair'&&<LaunchpadPollPrompt compact={compact} settings={pollPrompt.settings} state={state}
      ready={canOperate} outdated={promptOutdated} onClose={()=>setPollPrompt(null)} onSubmit={submitPollPrompt}/>}
    {editor&&state&&!locked&&connection!=='pair'&&<LaunchpadEditor compact={compact} item={editor.tile} state={state} starter={editor.starter}
      board={boards.find(board=>board.id===editor.board.id)??null} initialBoard={editor.board} canAdd={buttonCount<capacity} command={command} remote={remote!==false}
      onSaved={message=>setFeedback({message})} onClose={()=>setEditor(null)}/>}
  </Surface>;
}
