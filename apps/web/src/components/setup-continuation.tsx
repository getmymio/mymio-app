'use client';

import {Suspense,useEffect,useState} from 'react';
import {usePathname,useSearchParams} from 'next/navigation';
import {ArrowRight} from 'lucide-react';
import Link from './app-link';
import {useHeart} from './heart-context';
import {application} from '@/lib/application';
import {nextVoiceStep} from '@/lib/setup-next-step';
import {runnableVoiceCheckpoints,speechRuntimeAvailable} from '@/lib/voice-checkpoint';
import './setup-continuation.css';

export function validSetupReturn(value:string|null):string|null{
  if(!value||value.length>1000||!/^\/(voices(?:\/import)?|sandbox|studio|streamer|launchpad\/board|models|fine-tuning|observability)\/(?:[?#]|$)/.test(value)||/[\\\u0000-\u001f]/.test(value))return null;
  return value;
}

export function SetupContinuation({onContinue,compact=false,returnOnly=false}:{onContinue?:()=>void;compact?:boolean;returnOnly?:boolean}){
  return <Suspense fallback={null}><SetupContinuationContent onContinue={onContinue} compact={compact} returnOnly={returnOnly}/></Suspense>;
}

function SetupContinuationContent({onContinue,compact,returnOnly}:{onContinue?:()=>void;compact:boolean;returnOnly:boolean}){
  const {health,checkpoints,profiles,references,refreshing,resourceError}=useHeart();
  const query=useSearchParams(),returnTo=validSetupReturn(query.get('returnTo'));
  if(refreshing&&(!health||!profiles.length&&!references.length&&!returnTo))return null;
  const runtime=speechRuntimeAvailable(health,checkpoints);
  const readyModels=runnableVoiceCheckpoints(health,checkpoints);
  const model=readyModels.length>0;
  if(!runtime||returnOnly&&(!returnTo||!model))return null;
  const destination=!model?{href:`/models/${returnTo?`?returnTo=${encodeURIComponent(returnTo)}`:''}`,label:'Choose a speech model',message:'The speech runtime is ready. Add a compatible model to generate speech.'}:returnTo?{href:returnTo,label:'Return to your task',message:'Speech setup is ready. Continue where you left off.'}:nextVoiceStep(profiles,references,checkpoints,resourceError,readyModels);
  return <aside className={`setup-continuation${compact?' is-compact':''}`} aria-label="Your next step"><p>{destination.message}</p><Link className="button primary" href={destination.href} onClick={onContinue}>{destination.label}<ArrowRight size={15}/></Link></aside>;
}

function currentTaskPath(pathname:string,query:string,fragment:string,fallback:string){
  let target=pathname;
  if(application!=='workspace'&&target.startsWith(`/${application}/`))target=target.slice(application.length+1);
  if(application==='studio')target=target.replace(/^\/editor\//,'/studio/');
  if(target==='/live/'||target==='/connections/')target='/streamer/';
  return validSetupReturn(`${target}${query?`?${query}`:''}${fragment}`)??fallback;
}

type RepairLinkProps={fallback:string; label?:string; focusHelp?:boolean; onContinue?:()=>void; className?:string};
function SetupRepairTarget({fallback,label,focusHelp,onContinue,className}:RepairLinkProps){
  const pathname=usePathname(),query=useSearchParams();
  const [fragment,setFragment]=useState('');
  useEffect(()=>{const sync=()=>setFragment(window.location.hash);sync();window.addEventListener('hashchange',sync);return()=>window.removeEventListener('hashchange',sync);},[pathname,query]);
  const target=validSetupReturn(query.get('returnTo'))??currentTaskPath(pathname,query.toString(),fragment,fallback);
  return <Link className={className??'button small'} href={`/settings/?returnTo=${encodeURIComponent(target)}#${focusHelp?'setup-help':'workspace-status'}`} onClick={onContinue}>{label??'Review setup'}</Link>;
}

export function SetupRepairLink(props:RepairLinkProps){
  return <Suspense fallback={<Link className={props.className??'button small'} href={`/settings/?returnTo=${encodeURIComponent(props.fallback)}#${props.focusHelp?'setup-help':'workspace-status'}`} onClick={props.onContinue}>{props.label??'Review setup'}</Link>}><SetupRepairTarget {...props}/></Suspense>;
}
