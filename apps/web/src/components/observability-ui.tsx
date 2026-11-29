'use client';
import {useMemo} from 'react';
import {ChevronRight} from 'lucide-react';
import {useInterfaceMode} from './interface-mode';
import {durationLabel,groupedLogEntries,logEntryText,logLabel,operationActive,operationPercent,operationStatusLabel,speechWorkPosition,type LogEvent,type Operation,type OperationLogGroup} from '@/lib/observability';

export function OperationCards({operations,compact=false}:{operations:Operation[];compact?:boolean}){
  const shown=operations.filter(operationActive).slice(0,compact?3:12);
  return <div className={`observability-operations ${compact?'is-compact':''}`} aria-label="Operation progress">
    {!shown.length&&<p className="observability-empty">No active operations. Start a speech test, download or training task to see its stages here.</p>}
    {shown.map(value=>{const percent=operationPercent(value),stage=value.details?.scope==='stage';
      const {passage,chunk}=speechWorkPosition(value.details);
      const remaining=value.remaining_percent??(percent===null?null:100-percent);
      const completed=value.details?.completed_steps,total=value.details?.total_steps;
      const steps=stage&&typeof completed==='number'&&typeof total==='number'&&Number.isInteger(completed)&&Number.isInteger(total)&&completed>=0&&total>0&&completed<=total;
      return <article className="observability-operation" key={value.id} aria-label={value.label}>
        <div className="observability-operation-title"><strong>{value.label}</strong><span className="tag subtle">{operationStatusLabel(value.status)}</span></div>
        <p>{value.stage||logLabel(value.kind)}</p>
        {(passage||chunk)&&<small>{[passage,chunk].filter(Boolean).join(' · ')}</small>}
        <progress max={100} value={percent??undefined} aria-label={`${value.label}: ${stage?'current stage':'reported'} progress`}/>
        <div className="observability-progress-description"><span>{percent===null?'Waiting for measured progress':`${chunk?'Current chunk: ':stage?'Current stage: ':''}${Math.round(percent)}% complete${remaining!==null?` · ${Math.round(remaining)}% remaining${chunk?' in this chunk':stage?' in this stage':''}`:''}`}</span><span>{durationLabel(value.elapsed_seconds)} elapsed</span></div>
        {steps&&<small>{completed} of {total} steps in this {chunk?'chunk':'pass'}</small>}
        <small>{value.eta_seconds!==null&&value.eta_seconds!==undefined?`Estimated ${chunk?'chunk ':stage?'stage ':''}time remaining: ${durationLabel(value.eta_seconds)}`:'Time remaining is not available yet.'}</small>
      </article>;
    })}
  </div>;
}

function LogTime({timestamp,compact}:{timestamp:string;compact:boolean}){
  const date=new Date(timestamp);
  return <time dateTime={timestamp}>{Number.isFinite(date.getTime())?compact?date.toLocaleTimeString():date.toLocaleString():timestamp}</time>;
}

function LogEntry({row,compact,advanced,operationLabel}:{row:LogEvent;compact:boolean;advanced:boolean;operationLabel?:string}){
  const {title,note}=logEntryText(row,operationLabel);
  return <li data-log-id={row.id} className={`log-level-${row.level}`}>
    <div className="observability-log-meta"><LogTime timestamp={row.timestamp} compact={compact}/><span>{logLabel(row.level)}</span>{!operationLabel&&<span>{logLabel(row.category)}</span>}</div>
    <p>{title}</p>{note&&<p className="observability-entry-note">{note}</p>}
    {advanced&&<details><summary>Technical details</summary><pre>{JSON.stringify({id:row.id,timestamp:row.timestamp,event:row.event,message:row.message,operation_id:row.operation_id,details:row.details},null,2).slice(0,12000)}</pre></details>}
  </li>;
}

function LogOperation({group,compact,advanced}:{group:OperationLogGroup;compact:boolean;advanced:boolean}){
  const active=group.status==='running'||group.status==='queued';
  return <li className="observability-log-operation" data-operation-id={group.id} data-outcome={group.status}>
    <details className="observability-operation-group" open={active}>
      <summary>
        <ChevronRight size={16} aria-hidden="true"/>
        <span className="observability-group-copy">
          <span className="observability-group-heading"><strong>{group.label}</strong><span className="observability-group-outcome">{operationStatusLabel(group.status)}</span></span>
          {active&&group.stage&&<span className="observability-group-note">{group.stage}</span>}
          {group.outcome&&<span className="observability-group-note">{group.outcome}</span>}
        </span>
        <span className="observability-group-meta"><LogTime timestamp={group.latest.timestamp} compact={compact}/><span>{group.events.length} {group.events.length===1?'entry':'entries'}{group.elapsed!==null&&` · ${durationLabel(group.elapsed)}`}</span></span>
      </summary>
      <ol className="observability-stage-list" aria-label={`${group.label} recorded stages`}>
        {group.events.map(row=><LogEntry key={row.id} row={row} compact={compact} advanced={advanced} operationLabel={group.label}/>)}
      </ol>
    </details>
  </li>;
}

const noOperations:Operation[]=[];
export function LogRows({events,operations=noOperations,compact=false}:{events:LogEvent[];operations?:Operation[];compact?:boolean}){
  const {advanced}=useInterfaceMode();
  const groups=useMemo(()=>groupedLogEntries(events,operations),[events,operations]);
  return <ol className={`observability-log-rows ${compact?'is-compact':''}`} aria-label={compact?'Recent live log entries':'Log entries'}>
    {groups.map(item=>item.kind==='operation'?<LogOperation key={`operation:${item.id}`} group={item} compact={compact} advanced={advanced}/>
      :<LogEntry key={item.event.id} row={item.event} compact={compact} advanced={advanced}/>)}
  </ol>;
}
