'use client';

import {useEffect, useState} from 'react';
import Link from './app-link';

const destinations = {
  'launchpad':['Launchpad', 'launchpad'],
  'cue-cards':['Cue Cards', 'cues'],
  'chat-lens':['Live desk', 'livedesk'],
} as const;

export function ProductionToolHandoff({tool='launchpad'}:{tool?:keyof typeof destinations}){
  const [mode, setMode] = useState('live');
  const [name, section] = destinations[tool];
  useEffect(()=>{
    if(new URLSearchParams(location.search).get('mode')==='rehearsal')setMode('rehearsal');
  },[]);
  return <main className="tool-page-heading">
    <h1>{name} is in Lyv!</h1>
    <p>Start Lyv! on this computer, then open your workspace.</p>
    <p><a className="button" href={`http://mymio.localhost:8780/?mode=${mode}#${section}`}>Open {name} in Lyv!</a> <Link href="/voices/">Back to Yap!</Link></p>
  </main>;
}
