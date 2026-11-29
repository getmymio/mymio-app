'use client';

import {ArrowRight} from 'lucide-react';
import Link from '@/components/app-link';
import './workflow-next-steps.css';

type Destination={href:string;label:string;advanced?:boolean};

export function WorkflowNextSteps({title,description,destinations}:{title:string;description:string;destinations:Destination[]}){
  return <details className="workflow-next-steps">
    <summary>{title}</summary>
    <p>{description}</p>
    <nav aria-label={title}>{destinations.map(destination=><Link key={destination.href} href={destination.href} data-advanced={destination.advanced||undefined}>{destination.label}<ArrowRight size={13}/></Link>)}</nav>
  </details>;
}

export function ModelVoiceHandoff({name,selected,available,disabled,onChoose}:{name:string;selected:boolean;available:boolean;disabled:boolean;onChoose:()=>void}){
  return <aside className="model-voice-handoff" aria-label="Chosen speech model">
    <div><strong>{available?`Create your voice with ${name}`:'Your chosen speech model is unavailable'}</strong><p>{available?(selected?'This model is selected for the profile below. Add a recording and save your voice.':'Use this model for the profile below. Your voice name, recordings and other draft choices are kept.'):'Choose an installed speech model before saving your voice profile.'}</p></div>
    {available?<button className="button small" type="button" disabled={disabled||selected} onClick={onChoose}>{selected?'Model selected':'Use this model'}<ArrowRight size={13}/></button>:<Link className="button small" href="/models/">Open Speech models<ArrowRight size={13}/></Link>}
  </aside>;
}
