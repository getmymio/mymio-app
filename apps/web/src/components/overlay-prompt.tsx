'use client';

import {useEffect,useState,type ReactNode} from 'react';
import {Wand2} from 'lucide-react';
import {api,type Appearance,type StreamerDashboard} from '@/lib/api';
import {appUrl} from '@/lib/application';
import {describeOverlay} from '@/lib/overlay-description';
import {useHeartOrigin} from '@/lib/use-heart-origin';
import Link from './app-link';
import {ChatDialog} from './chat-dialog';
import {GoalGraphic} from './goal-overlay';
import './producer-tools.css';

const examples=['Readable glacier-blue donation alert at the bottom in portrait, no animation',
  'Minimal teal persona reply, typewriter text, lower third',
  'Gold donation goal top left in portrait on a dark background'];

export function OverlayPrompt({current,preview,onDraft}:{current:Appearance;
  preview:(design:Appearance,persona:boolean)=>ReactNode;onDraft:(design:Appearance)=>void}){
  const [open,setOpen]=useState(false),[brief,setBrief]=useState('');
  const [design,putDesign]=useState<ReturnType<typeof describeOverlay>|null>(null);
  const [goals,setGoals]=useState<StreamerDashboard['goals']>([]),[goalId,selectGoal]=useState('');
  const [notice,setNotice]=useState('');
  const origin=useHeartOrigin();
  useEffect(()=>{
    if(!open||!design?.goal)return;
    const controller=new AbortController();
    void api<StreamerDashboard>('/api/streamer/dashboard?view=summary',{signal:controller.signal})
      .then(value=>{const active=value.goals.filter(goal=>goal.active);setGoals(active);selectGoal(id=>active.some(goal=>goal.id===id)?id:active[0]?.id??'');})
      .catch(()=>{if(!controller.signal.aborted)setNotice('Mymio could not load your saved goals.');});
    return()=>controller.abort();
  },[open,design?.goal]);
  const goal=goals.find(row=>row.id===goalId);
  const params=design?.goal&&goal?new URLSearchParams({widget:'goal',id:goal.id,accent:design.goalDesign.accent,
    position:design.goalDesign.position,align:design.goalDesign.align,theme:design.goalDesign.theme,format:design.goalDesign.width}):null;
  const url=params?origin.replace(/\/$/,'')+appUrl('live','/overlay/')+'?'+params.toString():'';
  return <><button type="button" className="button" onClick={()=>setOpen(true)}><Wand2 size={16}/>Describe an overlay</button>
    {open&&<ChatDialog id="describe-overlay" title="Describe an overlay" closeLabel="Close overlay designer" onClose={()=>setOpen(false)}>
      <div className="producer-tool-content">
        <form className="producer-tool-content" onSubmit={event=>{event.preventDefault();setNotice('');putDesign(describeOverlay(brief,current));}}>
          <label>What should it look like?<textarea rows={3} maxLength={400} value={brief} onChange={event=>setBrief(event.target.value)}
            placeholder="Describe the color, placement, format, and motion. Put custom headings in quotation marks."/></label>
          <div className="producer-controls"><button className="button primary" disabled={!brief.trim()}>Preview design</button>
            {examples.map((example,index)=><button type="button" className="button small" key={example}
              onClick={()=>{setBrief(example);setNotice('');putDesign(describeOverlay(example,current));}}>{['Portrait alert','Persona reply','Donation goal'][index]}</button>)}</div>
        </form>
        {notice&&<p role="status">{notice}</p>}
        {design&&<section className="producer-subsection" aria-label="Private design preview">
          <p>Private preview · {design.summary.join(' · ')}</p>
          {design.goal?<>
            <div className="goal-source-preview"><GoalGraphic goal={goal??{id:'sample',name:'Support the stream',currency:'GBP',current_amount:62,target_amount:100}} design={design.goalDesign}/></div>
            {goals.length>0?<label>Live goal<select value={goalId} onChange={event=>selectGoal(event.target.value)}>
              {goals.map(row=><option key={row.id} value={row.id}>{row.name}</option>)}</select></label>:<Link href="/streamer/?tab=dashboard">Manage donation goals</Link>}
            {url&&<div className="producer-tool-content"><label>OBS browser source URL<input readOnly value={url} onFocus={event=>event.currentTarget.select()}/></label>
              <button type="button" className="button" onClick={()=>void navigator.clipboard.writeText(url).then(()=>setNotice('Goal source copied.')).catch(()=>setNotice('Select and copy the source URL.'))}>Copy goal source</button></div>}
          </>:<>{preview(design.design,design.persona)}<button type="button" className="button primary" onClick={()=>{
            onDraft(design.design);setOpen(false);
          }}>Use in my draft</button></>}
        </section>}
      </div>
    </ChatDialog>}
  </>;
}
