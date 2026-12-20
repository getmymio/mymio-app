'use client';
import {useStreamWidget,type WidgetGoal} from '@/lib/stream-widget';
import type {CSSProperties} from 'react';
import type {GoalDesign} from '@/lib/overlay-description';
import './goal-overlay.css';

function amount(value:number,currency:string){try{return new Intl.NumberFormat('en-GB',{style:'currency',currency}).format(value);}catch{return `${value.toFixed(2)} ${currency}`;}}

export function GoalGraphic({goal,design}:{goal:WidgetGoal;design?:GoalDesign}){
  const percent=Math.max(0,Math.min(100,goal.current_amount/goal.target_amount*100));
  return <div className="goal-overlay-card" data-goal-theme={design?.theme} data-goal-format={design?.width}
    style={design?{'--goal-accent':design.accent} as CSSProperties:undefined}><div className="goal-overlay-heading"><strong>{goal.name}</strong><span>{Math.round(percent)}%</span></div><div className="goal-overlay-track" role="progressbar" aria-label={`${goal.name} progress`} aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.round(percent)}><span style={{width:`${percent}%`}}/></div><div className="goal-overlay-values"><span>{amount(goal.current_amount,goal.currency)}</span><span>{amount(goal.target_amount,goal.currency)}</span></div></div>;
}

/** Read-only source: the saved goal appears on a transparent OBS canvas. */
export function GoalOverlay({goalId,design}:{goalId:string;design?:GoalDesign}){
  const snapshot=useStreamWidget({kind:'goal',id:goalId},/^[a-zA-Z0-9_-]{1,80}$/.test(goalId));
  const goal=snapshot&&'goal' in snapshot?snapshot.goal:null;
  return <div className="goal-overlay-canvas" data-goal-position={design?.position} data-goal-align={design?.align}>{goal&&<GoalGraphic goal={goal} design={design}/>}</div>;
}
