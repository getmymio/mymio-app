'use client';
import {useRef,useState} from 'react';
import {Copy,ExternalLink} from 'lucide-react';
import type {StreamGoal} from '@/lib/api';
import {appUrl} from '@/lib/application';
import {useHeartOrigin} from '@/lib/use-heart-origin';
import {GoalGraphic} from './goal-overlay';

export function GoalSource({goal}:{goal:StreamGoal}){
  const [message,setMessage]=useState(''),input=useRef<HTMLInputElement>(null);
  const origin=useHeartOrigin();
  const source=`${origin.replace(/\/$/,'')}${appUrl('live','/overlay/')}?widget=goal&id=${encodeURIComponent(goal.id)}`;
  async function copy(){try{await navigator.clipboard.writeText(source);setMessage('Goal URL copied.');}catch{input.current?.focus();input.current?.select();setMessage('Copy the selected URL manually.');}}
  return <details className="goal-source" data-guide-destination="goal"><summary>OBS goal overlay</summary><p>Displays this saved goal and updates automatically when contributions arrive. Add a Browser Source in OBS; try 700 × 160 px.</p><div className="goal-source-preview" aria-label={`Preview of ${goal.name} overlay`}><GoalGraphic goal={goal}/></div><label>Browser source URL<input ref={input} aria-label={`Browser source for ${goal.name}`} value={source} readOnly onFocus={event=>event.target.select()}/></label><div><button type="button" className="button small" onClick={()=>void copy()}><Copy size={14}/>Copy goal URL</button><a className="button small" href={source} target="_blank" rel="noreferrer"><ExternalLink size={14}/>Open preview</a></div>{message&&<p role="status">{message}</p>}</details>;
}
