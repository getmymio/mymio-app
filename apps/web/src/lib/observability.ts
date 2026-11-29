export type LogLevel='debug'|'info'|'warning'|'error';
export type LogEvent={id:number;timestamp:string;level:LogLevel;category:string;event:string;message:string;operation_id?:string|null;details?:Record<string,unknown>|null};
export type LogSettings={show_live_logs:boolean;record_history:boolean};
export type Operation={id:string;kind:string;label:string;status:string;stage:string;progress?:number|null;remaining_percent?:number|null;eta_seconds?:number|null;elapsed_seconds:number;progress_basis:'steps'|'items'|'bytes'|'unknown';details?:Record<string,unknown>|null};
export type LogPage={events:LogEvent[];oldest_id:number|null;latest_id:number|null;has_more:boolean};
export type LogFilters={search:string;level:string;category:string};
export const LIVE_LOG_LIMIT=250,HISTORY_LOG_LIMIT=500;
export function logSocketUrl(api:string,cursor=0,mode:'logs'|'operations'='logs'):string{
  const url=new URL(`${api.replace(/\/$/,'')}/api/observability/ws`);
  url.protocol=url.protocol==='https:'?'wss:':'ws:';
  if(mode==='operations')url.searchParams.set('mode','operations');
  else if(Number.isSafeInteger(cursor)&&cursor>0)url.searchParams.set('after_id',String(cursor));
  return url.toString();
}
export function logSocketRetry(code:number,attempt:number):number|null{
  // A policy rejection needs an explicit retry; transient shutdowns may recover.
  return code===1000||code===1008?null:Math.min(15000,1000*2**Math.min(Math.max(0,attempt),4));
}
const record=(value:unknown):value is Record<string,unknown>=>Boolean(value)&&typeof value==='object'&&!Array.isArray(value);
const finite=(value:unknown):value is number=>typeof value==='number'&&Number.isFinite(value);
export function logSettings(value:unknown):LogSettings|null{
  return record(value)&&typeof value.show_live_logs==='boolean'&&typeof value.record_history==='boolean'?{show_live_logs:value.show_live_logs,record_history:value.record_history}:null;
}
export function logEvent(value:unknown):LogEvent|null{
  if(!record(value)||!Number.isSafeInteger(value.id)||Number(value.id)<0||typeof value.timestamp!=='string'||typeof value.category!=='string'||typeof value.event!=='string'||typeof value.message!=='string')return null;
  const level=value.level==='warn'?'warning':value.level;
  if(!['debug','info','warning','error'].includes(String(level)))return null;
  return {id:Number(value.id),timestamp:value.timestamp.slice(0,80),level:level as LogLevel,category:value.category.slice(0,100),event:value.event.slice(0,120),message:value.message.slice(0,5000),
    operation_id:typeof value.operation_id==='string'?value.operation_id.slice(0,160):null,details:record(value.details)?value.details:null};
}
export function operation(value:unknown):Operation|null{
  if(!record(value)||typeof value.id!=='string'||typeof value.kind!=='string'||typeof value.label!=='string'||typeof value.status!=='string'||typeof value.stage!=='string')return null;
  const basis=value.progress_basis==='diffusion_steps'?'steps':value.progress_basis;
  return {id:value.id.slice(0,160),kind:value.kind.slice(0,100),label:value.label.slice(0,200),status:value.status.slice(0,40),stage:value.stage.slice(0,200),
    progress:finite(value.progress)&&value.progress>=0&&value.progress<=100?value.progress:null,
    remaining_percent:finite(value.remaining_percent)&&value.remaining_percent>=0&&value.remaining_percent<=100?value.remaining_percent:null,
    eta_seconds:finite(value.eta_seconds)&&value.eta_seconds>=0?value.eta_seconds:null,elapsed_seconds:finite(value.elapsed_seconds)&&value.elapsed_seconds>=0?value.elapsed_seconds:0,
    progress_basis:['steps','items','bytes'].includes(String(basis))?basis as Operation['progress_basis']:'unknown',details:record(value.details)?value.details:null};
}
export function logPage(value:unknown):LogPage{
  if(!record(value)||!Array.isArray(value.events))throw new Error('Heart returned incomplete log history. Refresh to retry.');
  const events=value.events.map(logEvent).filter((row):row is LogEvent=>row!==null);
  return {events,oldest_id:Number.isSafeInteger(value.oldest_id)?Number(value.oldest_id):events[0]?.id??null,
    latest_id:Number.isSafeInteger(value.latest_id)?Number(value.latest_id):events.at(-1)?.id??null,has_more:value.has_more===true};
}
export function mergeLogs(current:readonly LogEvent[],incoming:readonly LogEvent[],limit=LIVE_LOG_LIMIT,window:'newest'|'oldest'='newest'):LogEvent[]{
  const rows=[...new Map([...current,...incoming].map(row=>[row.id,row])).values()].sort((left,right)=>left.id-right.id);
  return window==='oldest'?rows.slice(0,limit):rows.slice(-limit);
}
export function matchesLog(row:LogEvent,filters:LogFilters):boolean{
  return (!filters.level||row.level===filters.level)&&(!filters.category||row.category===filters.category)
    &&(!filters.search||JSON.stringify(row).toLocaleLowerCase().includes(filters.search.toLocaleLowerCase()));
}
export function historyQuery(filters:LogFilters,before?:number|null):string{
  const params=new URLSearchParams({limit:'100'});
  if(filters.search.trim())params.set('search',filters.search.trim().slice(0,120));
  if(filters.level)params.set('level',filters.level);
  if(filters.category.trim())params.set('category',filters.category.trim().slice(0,64));
  if(before!==undefined&&before!==null)params.set('before_id',String(before));
  return params.toString();
}
export function operationPercent(value:Operation):number|null{
  if(['complete','completed'].includes(value.status))return 100;
  return value.progress_basis!=='unknown'&&finite(value.progress)?value.progress:null;
}
export function operationActive(value:Operation):boolean{return ['queued','running'].includes(value.status);}
export function speechWorkPosition(details?:Record<string,unknown>|null){
  const position=(label:string,index:unknown,total:unknown)=>{
    if(!finite(index)||!Number.isSafeInteger(index)||index<1)return '';
    if(!finite(total)||!Number.isSafeInteger(total)||total<index)return `${label} ${index}`;
    return total>1?`${label} ${index} of ${total}`:'';
  };
  return {passage:position('Passage',details?.passage_index,details?.passage_total),
    chunk:position('Chunk',details?.chunk_index,details?.chunk_total)};
}
type LogOperationStatus='queued'|'running'|'complete'|'failed'|'cancelled'|'partial';
export type OperationLogGroup={
  kind:'operation';id:string;label:string;status:LogOperationStatus;stage?:string;outcome?:string;
  latest:LogEvent;events:LogEvent[];elapsed:number|null;
};
type LogHistoryEntry=OperationLogGroup|{kind:'event';event:LogEvent};

function terminalOperationStatus(value:string):'complete'|'failed'|'cancelled'|undefined{
  if(value==='complete'||value==='completed')return 'complete';
  if(value==='failed')return 'failed';
  if(value==='cancelled'||value==='canceled'||value==='stopped')return 'cancelled';
}

function eventStage(row:LogEvent):string|undefined{
  if(typeof row.details?.stage==='string'&&row.details.stage.trim())return row.details.stage;
  if(row.event==='stage_changed')return row.message;
}

function groupOperationLogs(id:string,events:LogEvent[],operation?:Operation):OperationLogGroup{
  const latest=events[0];
  const terminal=events.find(row=>row.event.startsWith('operation_')&&terminalOperationStatus(row.event.slice(10)));
  const start=events.find(row=>row.event==='operation_started'||row.event==='operation_queued');
  const metadata=events.find(row=>typeof row.details?.operation_label==='string'&&row.details.operation_label.trim());
  const label=operation?.label||String(metadata?.details?.operation_label??'')||start?.message||terminal?.message||`${logLabel(latest.category)} activity`;
  const snapshotStatus=terminalOperationStatus(operation?.status??'');
  const terminalStatus=terminalOperationStatus(terminal?.event.slice(10)??'')??snapshotStatus;
  const status=terminalStatus??(operation?.status==='running'||operation?.status==='queued'?operation.status:'partial');
  const elapsed=terminal?.details?.elapsed_seconds??(!terminalStatus||snapshotStatus===terminalStatus?operation?.elapsed_seconds:null);
  const stage=operation?.stage||events.map(eventStage).find(Boolean);
  const error=terminalStatus==='failed'?events.find(row=>row.level==='error'&&row.message!==label):undefined;
  const outcome=error?.message??(terminal?.message!==label?terminal?.message:undefined);
  return {kind:'operation',id,label,status,stage,outcome,latest,events:[...events].reverse(),
    elapsed:finite(elapsed)&&elapsed>=0?elapsed:null};
}

/** Keep the existing newest-first timeline and open each operation in reading order. */
export function groupedLogEntries(events:readonly LogEvent[],operations:readonly Operation[]=[]):LogHistoryEntry[]{
  const snapshots=new Map(operations.map(value=>[value.id,value]));
  const grouped=new Map<string,LogEvent[]>();
  const rows=[...events].sort((a,b)=>b.id-a.id);
  for(const row of rows){
    if(!row.operation_id)continue;
    const group=grouped.get(row.operation_id);
    if(group)group.push(row);
    else grouped.set(row.operation_id,[row]);
  }
  return rows.flatMap<LogHistoryEntry>(row=>{
    if(!row.operation_id)return [{kind:'event',event:row}];
    const group=grouped.get(row.operation_id);
    return group?.[0]===row?[groupOperationLogs(row.operation_id,group,snapshots.get(row.operation_id))]:[];
  });
}

export function operationStatusLabel(value:string):string{
  const terminal=terminalOperationStatus(value);
  if(terminal==='complete')return 'Completed';
  if(terminal==='cancelled')return 'Cancelled';
  if(value==='partial')return 'Recorded activity';
  return logLabel(value);
}

export function logLabel(value:string):string{
  if(value==='api')return 'API';
  if(value==='info')return 'Information';
  if(value==='debug')return 'Detail';
  return value.slice(0,1).toUpperCase()+value.slice(1).replaceAll(/[_-]/g,' ');
}

export function logEntryText(row:LogEvent,operationLabel?:string):{title:string;note?:string}{
  if(row.event==='stage_changed'){
    const title=eventStage(row)||row.message;
    return {title,note:row.message!==title?row.message:undefined};
  }
  if(row.event==='operation_started'||row.event==='operation_queued'){
    const title=row.event==='operation_started'?'Started':'Queued';
    const stage=eventStage(row);
    return {title,note:stage&&stage!==title?stage:undefined};
  }
  const terminal=row.event.startsWith('operation_')?terminalOperationStatus(row.event.slice(10)):undefined;
  if(terminal)return {title:operationStatusLabel(terminal),note:row.message!==operationLabel?row.message:undefined};
  return {title:row.message};
}

export function durationLabel(seconds:number):string{
  const count=Math.max(0,Math.round(seconds));return count<60?`${count}s`:`${Math.floor(count/60)}m ${count%60}s`;
}
export function formatLog(row:LogEvent):string{return `${row.timestamp} ${row.level.toUpperCase()} [${row.category}] ${row.message}`;}
export function aiTimingSummary(rows:readonly LogEvent[]){
  const ai=rows.filter(row=>row.category==='model'&&row.details);
  const completed=ai.filter(row=>row.event==='llm_completed'&&finite(row.details?.queue_wait_seconds)&&row.details.queue_wait_seconds>=0);
  const waits=completed.map(row=>row.details!.queue_wait_seconds as number).sort((a,b)=>a-b);
  const refused=ai.filter(row=>row.event==='llm_failed'&&
    ['queue_full','queue_deadline','workspace_lock'].includes(String(row.details?.reason_code))).length;
  if(!waits.length&&!refused)return null;
  return {completed:completed.length,queueWaitP95:waits.length?waits[Math.ceil(waits.length*.95)-1]:null,
    modelSwitches:completed.filter(row=>row.details?.worker_transition==='model_switch').length,
    warmReuses:completed.filter(row=>row.details?.reused_model===true).length,refused};
}
export function browserErrorReport(event:'browser_error'|'unhandled_rejection',error:unknown):{event:'browser_error'|'unhandled_rejection';error_type?:string}{
  let name:unknown;try{if(record(error))name=error.name;}catch{}
  return typeof name==='string'&&/^[A-Za-z][A-Za-z0-9_.]{0,63}$/.test(name)?{event,error_type:name}:{event};
}
export function takeBrowserErrorBudget(timestamps:number[],now:number):boolean{
  while(timestamps.length&&now-timestamps[0]>=60000)timestamps.shift();
  if(timestamps.length>=5)return false;
  timestamps.push(now);return true;
}
