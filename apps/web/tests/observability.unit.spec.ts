import {test,expect} from '@playwright/test';
import {HISTORY_LOG_LIMIT,LIVE_LOG_LIMIT,aiTimingSummary,browserErrorReport,groupedLogEntries,historyQuery,logEntryText,logEvent,logPage,logSettings,logSocketUrl,logSocketRetry,matchesLog,mergeLogs,operation,operationPercent,takeBrowserErrorBudget,type LogEvent,type Operation} from '../src/lib/observability';

const event=(id:number):LogEvent=>({id,timestamp:'2026-11-11T12:00:00Z',level:id%2?'info':'error',category:'speech',event:'render.stage',message:`Stage ${id}`});
test('AI timing summaries use measured events and tolerate older log history',()=>{
  const old:LogEvent={...event(1),category:'model',event:'llm_completed',details:{elapsed_seconds:4}};
  expect(aiTimingSummary([old])).toBeNull();
  const timing=(id:number,wait:number,transition:string):LogEvent=>({...old,id,details:{queue_wait_seconds:wait,
    worker_transition:transition,reused_model:transition==='reused_worker'}});
  const failed:LogEvent={...old,id:4,event:'llm_failed',details:{reason_code:'queue_deadline'}};
  expect(aiTimingSummary([old,timing(2,.75,'reused_worker'),timing(3,2.3,'model_switch'),failed,
    {...failed,id:5,details:{reason_code:'worker_timeout'}}])).toEqual({
      completed:2,queueWaitP95:2.3,modelSwitches:1,warmReuses:1,refused:1,
  });
});
test('WebSocket URL preserves endpoint origin and replay cursor, with bounded transient retries only',()=>{
  expect(logSocketUrl('http://127.0.0.1:8765',90)).toBe('ws://127.0.0.1:8765/api/observability/ws?after_id=90');
  expect(logSocketUrl('http://127.0.0.1:8765',90,'operations')).toBe('ws://127.0.0.1:8765/api/observability/ws?mode=operations');
  expect(logSocketUrl('https://example.test/')).toBe('wss://example.test/api/observability/ws');
  expect(logSocketRetry(1008,0)).toBeNull();expect(logSocketRetry(1000,0)).toBeNull();
  expect(logSocketRetry(1001,0)).toBe(1000);expect(logSocketRetry(1013,2)).toBe(4000);expect(logSocketRetry(1006,100)).toBe(15000);
});
test('log settings require two explicit booleans and never interpret strings as enabled',()=>{
  expect(logSettings({show_live_logs:false,record_history:true})).toEqual({show_live_logs:false,record_history:true});
  expect(logSettings({show_live_logs:'false',record_history:true})).toBeNull();
  expect(logSettings({show_live_logs:true})).toBeNull();
});
test('live log merge stays bounded, chronological and idempotent across replay',()=>{
  const rows=Array.from({length:1000},(_,index)=>event(index+1));
  const kept=mergeLogs([],rows);expect(kept).toHaveLength(LIVE_LOG_LIMIT);expect(kept[0].id).toBe(751);
  expect(mergeLogs(kept,rows.slice(-30))).toEqual(kept);
  const changed={...event(1000),message:'Updated'};
  expect(mergeLogs(kept,[changed]).at(-1)?.message).toBe('Updated');
});
test('older history advances a bounded window rather than discarding the newly loaded older rows',()=>{
  const rows=Array.from({length:700},(_,index)=>event(index+1));
  const window=mergeLogs(rows.slice(200),rows.slice(100,200),HISTORY_LOG_LIMIT,'oldest');
  expect(window).toHaveLength(HISTORY_LOG_LIMIT);expect(window[0].id).toBe(101);expect(window.at(-1)?.id).toBe(600);
});
test('history queries preserve independent filters and an exclusive older cursor',()=>{
  const query=new URLSearchParams(historyQuery({search:'Polskie słowa',level:'warning',category:'speech'},100));
  expect(Object.fromEntries(query)).toEqual({limit:'100',search:'Polskie słowa',level:'warning',category:'speech',before_id:'100'});
  expect(matchesLog(event(1),{search:'stage',level:'info',category:'speech'})).toBe(true);
  expect(matchesLog(event(2),{search:'stage',level:'info',category:'speech'})).toBe(false);
  const bounded=new URLSearchParams(historyQuery({search:'x'.repeat(200),level:'',category:'c'.repeat(100)}));
  expect(bounded.get('search')).toHaveLength(120);expect(bounded.get('category')).toHaveLength(64);
  const details={...event(1),details:{error_type:'TypeError',model_id:'my-local-model'}};
  expect(matchesLog(details,{search:'typeerror',level:'info',category:'speech'})).toBe(true);
  expect(matchesLog(details,{search:'my-local-model',level:'',category:''})).toBe(true);
  expect(matchesLog(details,{search:'2026-11-11',level:'',category:''})).toBe(true);
});
test('malformed events are ignored while the backend history envelope is validated',()=>{
  expect(logEvent({...event(1),id:1.2})).toBeNull();expect(logEvent({...event(1),message:{}})).toBeNull();
  expect(logEvent({...event(1),level:'warn'})?.level).toBe('warning');
  expect(logPage({events:[event(3),{bad:true}],oldest_id:3,latest_id:3,has_more:true})).toEqual({events:[{...event(3),operation_id:null,details:null}],oldest_id:3,latest_id:3,has_more:true});
  expect(()=>logPage({})).toThrow('incomplete');
});
test('operation progress requires measurable counters and retains stage scope and honest unknown ETA',()=>{
  const raw={id:'operation',kind:'speech',label:'Generate speech',status:'running',stage:'Diffusion pass 1',progress:25,remaining_percent:75,elapsed_seconds:2,eta_seconds:null,progress_basis:'diffusion_steps',details:{scope:'stage',completed_steps:4,total_steps:16}};
  const value=operation(raw)!;expect(value.progress_basis).toBe('steps');expect(value.details?.scope).toBe('stage');
  expect(operationPercent(value)).toBe(25);expect(value.eta_seconds).toBeNull();
  expect(operationPercent({...value,progress_basis:'unknown',progress:40})).toBeNull();
  expect(operationPercent({...value,status:'complete',progress_basis:'unknown'})).toBe(100);
  expect(operation({...raw,progress:NaN,eta_seconds:-1})?.progress).toBeNull();
});
test('browser error reports contain only a validated type, never raw messages or rejected data',()=>{
  expect(browserErrorReport('browser_error',new TypeError('private prompt text'))).toEqual({event:'browser_error',error_type:'TypeError'});
  expect(browserErrorReport('unhandled_rejection','private rejected message')).toEqual({event:'unhandled_rejection'});
  expect(browserErrorReport('browser_error',{name:'Error with private data',message:'secret'})).toEqual({event:'browser_error'});
  expect(browserErrorReport('browser_error',Object.defineProperty({},'name',{get(){throw new Error('getter');}}))).toEqual({event:'browser_error'});
});
test('browser error reporter admits at most five events per rolling minute',()=>{
  const timestamps:number[]=[];
  for(let index=0;index<5;index++)expect(takeBrowserErrorBudget(timestamps,index*100)).toBe(true);
  expect(takeBrowserErrorBudget(timestamps,1000)).toBe(false);expect(takeBrowserErrorBudget(timestamps,59999)).toBe(false);
  expect(takeBrowserErrorBudget(timestamps,60000)).toBe(true);expect(timestamps).toHaveLength(5);
});

test('history folds interleaved operations without inventing a status for partial history',()=>{
  const started:LogEvent={...event(1),operation_id:'preview',event:'operation_started',message:'Speech preview'};
  const stage:LogEvent={...event(2),operation_id:'preview',event:'stage_changed',message:'Generating two passages'};
  const standalone=event(3);
  const active:LogEvent={...event(4),operation_id:'download',event:'operation_started',message:'Model download'};
  const partial:LogEvent={...event(5),operation_id:'import',event:'stage_changed',message:'Extracting speech',details:{elapsed_seconds:15}};
  const terminal:LogEvent={...event(6),operation_id:'preview',event:'operation_failed',message:'Audio could not be generated.',details:{elapsed_seconds:92}};
  const operations:Operation[]=[
    {id:'preview',kind:'speech',label:'Speech preview',status:'running',stage:'Generating speech',progress_basis:'unknown',elapsed_seconds:91},
    {id:'download',kind:'model',label:'Download OmniVoice',status:'running',stage:'Saving model weights',progress_basis:'bytes',elapsed_seconds:8},
  ];
  expect(groupedLogEntries([started,stage,standalone,active,partial,terminal],operations)).toEqual([
    expect.objectContaining({kind:'operation',id:'preview',label:'Speech preview',status:'failed',outcome:terminal.message,elapsed:92,events:[started,stage,terminal]}),
    expect.objectContaining({kind:'operation',id:'import',label:'Speech activity',status:'partial',elapsed:null,events:[partial]}),
    expect.objectContaining({kind:'operation',id:'download',label:'Download OmniVoice',status:'running',elapsed:8,stage:'Saving model weights',events:[active]}),
    {kind:'event',event:standalone},
  ]);
});

test('stage and completion metadata keep newer history readable after a connection is lost',()=>{
  const stage:LogEvent={...event(1),operation_id:'preview',event:'stage_changed',message:'Generating two passages',details:{stage:'Generating speech',operation_label:'Speech preview'}};
  const terminal:LogEvent={...event(2),operation_id:'preview',event:'operation_complete',message:'Audio is ready for playback.',details:{operation_label:'Speech preview',elapsed_seconds:8}};
  expect(groupedLogEntries([terminal,stage])).toEqual([expect.objectContaining({label:'Speech preview',status:'complete',elapsed:8,outcome:terminal.message,events:[stage,terminal]})]);
  const filtered:LogEvent={...event(3),operation_id:'preview',event:'render.ready',details:{operation_label:'Speech preview',status:'complete',elapsed_seconds:3}};
  expect(groupedLogEntries([filtered])).toEqual([expect.objectContaining({label:'Speech preview',status:'partial',elapsed:null})]);
  expect(logEntryText(stage)).toEqual({title:'Generating speech',note:'Generating two passages'});
  expect(logEntryText(terminal,'Speech preview')).toEqual({title:'Completed',note:'Audio is ready for playback.'});
});
