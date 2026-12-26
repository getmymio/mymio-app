'use client';
import {useEffect,useMemo,useRef,useState,type FormEvent} from 'react';
import {Activity,ArrowUp,Copy,Download,Pause,Play,RefreshCw} from 'lucide-react';
import Link from './app-link';
import {api,saveFile} from '@/lib/api';
import {HISTORY_LOG_LIMIT,aiTimingSummary,formatLog,historyQuery,logPage,matchesLog,mergeLogs,operationActive,type LogEvent,type LogFilters} from '@/lib/observability';
import {useInterfaceMode} from './interface-mode';
import {useLogStream,useObservability} from './observability-provider';
import {LogRows,OperationCards} from './observability-ui';
import './observability.css';

const emptyFilters:LogFilters={search:'',level:'',category:''};
export function ObservabilityPage(){
  const {events,operations,connection,online,gap,clearGap,reconnect,settings}=useObservability();
  const {advanced}=useInterfaceMode();
  const [paused,setPaused]=useState(false),[draftFilters,setDraftFilters]=useState<LogFilters>(emptyFilters),[filters,setFilters]=useState<LogFilters>(emptyFilters);
  const [history,setHistory]=useState<LogEvent[]>([]),[tail,setTail]=useState<LogEvent[]>([]),[cursor,setCursor]=useState<number|null>(null),[hasMore,setHasMore]=useState(false);
  const [loading,setLoading]=useState(false),[error,setError]=useState(''),[notice,setNotice]=useState('');
  const [retryOlder,setRetryOlder]=useState(false),[copyError,setCopyError]=useState('');
  const request=useRef<AbortController|null>(null),revision=useRef(0),mounted=useRef(true);
  const historyWindow=useRef<HTMLDivElement>(null);
  const [awayFromLatest,setAwayFromLatest]=useState(false);
  useEffect(()=>{
    if(historyWindow.current) historyWindow.current.scrollTop=0;
    setAwayFromLatest(false);
  },[filters]);
  useLogStream(!paused);
  useEffect(()=>{mounted.current=true;return()=>{mounted.current=false;revision.current++;request.current?.abort();};},[]);
  useEffect(()=>{if(!paused)setTail(events.filter(row=>matchesLog(row,filters)));},[events,filters,paused]);
  async function load(older=false){
    if(!online)return;request.current?.abort();const controller=new AbortController();request.current=controller;const version=++revision.current;
    setLoading(true);setError('');let expired=false;const timeout=setTimeout(()=>{expired=true;controller.abort();},10000);
    if(older){setPaused(true);setNotice('Live history is paused while viewing older entries. Resume live to follow recent activity.');}
    try{const result=logPage(await api<unknown>(`/api/observability/events?${historyQuery(filters,older?cursor:undefined)}`,{signal:controller.signal}));
      if(!mounted.current||controller.signal.aborted||version!==revision.current)return;
      setHistory(rows=>older?mergeLogs(mergeLogs(rows,tail,HISTORY_LOG_LIMIT),result.events,HISTORY_LOG_LIMIT,'oldest'):result.events);
      if(older)setTail([]);
      setCursor(result.events[0]?.id??null);setHasMore(result.has_more);
      clearGap();
    }catch(failure){if(mounted.current&&version===revision.current&&(!controller.signal.aborted||expired)){
      setRetryOlder(older);
      setError(expired?'Log history timed out. Last loaded entries are kept.':failure instanceof Error?failure.message:'History could not load. Your filters are kept.');
    }}
    finally{clearTimeout(timeout);if(mounted.current&&version===revision.current)setLoading(false);}
  }
  useEffect(()=>{void load();return()=>{revision.current++;request.current?.abort();};},[online,filters]); // eslint-disable-line react-hooks/exhaustive-deps
  const rows=useMemo(()=>mergeLogs(history,tail,HISTORY_LOG_LIMIT).filter(row=>matchesLog(row,filters)).reverse(),[history,tail,filters]);
  const aiTimings=useMemo(()=>advanced?aiTimingSummary(rows):null,[advanced,rows]);
  const categories=useMemo(()=>[...new Set([...events,...history].map(row=>row.category))].sort(),[events,history]);
  function search(event:FormEvent){event.preventDefault();setTail([]);setNotice('');setFilters({...draftFilters,search:draftFilters.search.trim(),category:draftFilters.category.trim()});}
  function clearFilters(){setDraftFilters(emptyFilters);setFilters({...emptyFilters});setTail([]);setNotice('All log filters cleared.');}
  function resume(){setPaused(false);setNotice('Live history resumed.');void load();reconnect();}
  async function copy(){
    setCopyError('');setNotice('');
    try{await navigator.clipboard.writeText(rows.map(formatLog).join('\n'));setNotice('Displayed log entries copied.');}
    catch{setCopyError('Copy is unavailable in this browser. Download the displayed entries instead.');}
  }
  return <div className="observability-page"><div className="tool-page-heading"><div><span className="eyebrow">LOCAL ACTIVITY</span><h1>Observability</h1><p>Follow each stage as it runs and open finished operations to see their history.</p></div><span className="tool-heading-icon"><Activity size={30}/></span></div>
    <section className="panel observability-operation-panel"><div className="panel-header"><h2>Operations and progress</h2><span className="tag subtle">{connection==='idle'&&paused?'PAUSED':connection.toUpperCase()}</span></div><div className="panel-content"><OperationCards operations={operations}/>{operations.some(operationActive)&&<p className="observability-help">Percentages and estimates appear as measurements become available.</p>}</div></section>
    <section className="panel observability-history" aria-label="Log history"><div className="panel-header"><h2>Log history</h2><Link className="text-button" href="/settings/#observability-settings">Logging preferences</Link></div><div className="panel-content">
      <form className="observability-filters" onSubmit={search}><label>Search logs<input aria-label="Search logs" maxLength={120} placeholder="Message, event or operation…" value={draftFilters.search} onChange={event=>setDraftFilters(value=>({...value,search:event.target.value}))}/></label><label>Level<select aria-label="Log level" value={draftFilters.level} onChange={event=>setDraftFilters(value=>({...value,level:event.target.value}))}><option value="">All levels</option><option value="debug">Debug</option><option value="info">Information</option><option value="warning">Warnings</option><option value="error">Errors</option></select></label><label>Category<input aria-label="Log category" list="observability-categories" maxLength={64} placeholder="All categories" value={draftFilters.category} onChange={event=>setDraftFilters(value=>({...value,category:event.target.value}))}/><datalist id="observability-categories">{categories.map(value=><option value={value} key={value}/>)}</datalist></label><button type="submit" className="button" disabled={!online||loading}>Apply filters</button></form>
      <div className="observability-actions">
        <div className="observability-action-group" role="group" aria-label="Log updates"><button type="button" className="button small" onClick={()=>paused?resume():setPaused(true)}>{paused?<Play size={14}/>:<Pause size={14}/>} {paused?'Resume live':'Pause live'}</button><button type="button" className="text-button" disabled={!online||paused} onClick={reconnect}><RefreshCw size={14}/>Reconnect live</button><button type="button" className="text-button" disabled={!online||loading} onClick={()=>void load()}><RefreshCw size={14}/>Refresh history</button></div>
        <div className="observability-action-group" role="group" aria-label="Export displayed logs"><button className="text-button" disabled={!rows.length} onClick={()=>void copy()}><Copy size={14}/>Copy displayed logs</button><button className="text-button" disabled={!rows.length} onClick={()=>saveFile('mymio-logs.json',JSON.stringify({filters,events:rows},null,2),'application/json')}><Download size={14}/>Download displayed logs</button></div>
      </div>
      <p className="observability-help" role="status">{!online?'Yap! is offline. Your loaded entries are kept.':paused?connection==='live'?'Log history is paused. Operations are still updating.':'Log history is paused. You can still search saved entries.':connection==='live'?'Live updates connected.':connection==='reconnecting'?'Reconnecting to live updates. Loaded history is kept.':connection==='stopped'?'Live connection stopped. Choose Reconnect live.':'Connecting to live updates…'} {rows.length} {rows.length===1?'entry':'entries'} displayed · up to {HISTORY_LOG_LIMIT} entries on this page.</p>
      {settings?.record_history===false&&<p className="notice">Saving new history is off. Existing history is retained; session activity can still appear live.</p>}
      {gap&&<p className="notice" role="status">{gap}</p>}{notice&&<p className="notice" role="status">{notice}</p>}{copyError&&<p className="notice error-text" role="alert">{copyError}</p>}{error&&<p className="notice error-text" role="alert">{error}</p>}
      {loading&&<p role="status">Loading log history…</p>}
      {(draftFilters.search||draftFilters.level||draftFilters.category||filters.search||filters.level||filters.category)&&<button type="button" className="text-button" onClick={clearFilters}>Clear log filters</button>}
      {aiTimings&&<details className="observability-ai-timings"><summary>Local AI timings</summary>
        <p className="observability-help">From the displayed log entries. {aiTimings.completed} completed calls with measured queue time.</p>
        <ul>
          {aiTimings.queueWaitP95!==null&&<li>95th-percentile queue wait · {aiTimings.queueWaitP95.toFixed(2)} s</li>}
          <li>Model switches · {aiTimings.modelSwitches}</li>
          <li>Warm model reuses · {aiTimings.warmReuses}</li>
          <li>Calls declined at admission · {aiTimings.refused}</li>
        </ul>
      </details>}
      {rows.length>0&&<div className="history-scroll-area">
        {awayFromLatest&&<button type="button" className="button small return-to-latest" onClick={()=>{
          const list=historyWindow.current;
          if(list){list.scrollTop=0;list.focus({preventScroll:true});}
        }}><ArrowUp size={14}/>Latest entries</button>}
        <div ref={historyWindow} tabIndex={0} role="region" aria-label="Browse log entries" className="history-window"
          onScroll={e=>setAwayFromLatest(e.currentTarget.scrollTop>e.currentTarget.clientHeight/2)}>
          <LogRows events={rows} operations={operations}/>
        </div>
      </div>}{!rows.length&&!loading&&!error&&<p className="observability-empty">No matching log entries. Change the filters or start an operation.</p>}
      {error&&<button type="button" className="button spaced" disabled={!online||loading} onClick={()=>void load(retryOlder)}>{retryOlder?'Retry loading older entries':'Retry loading history'}</button>}
      {!error&&rows.length>0&&<button className="button spaced" disabled={!online||loading||!hasMore||cursor===null} onClick={()=>void load(true)}>{loading?'Loading…':hasMore?'Load older entries':'All retained matching entries loaded'}</button>}
    </div></section>
  </div>;
}
