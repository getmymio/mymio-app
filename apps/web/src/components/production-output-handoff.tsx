'use client';

import {useEffect, useState} from 'react';
import {StreamWidgetDisplay} from './stream-widget-display';

// Fallback for the standalone Next exports. Heart redirects the same OBS routes before static serving.
export function ProductionOutputHandoff({widget}:{widget:'chat-feed'|'counter'|'countdown'}){
  const [activity,setActivity]=useState(false);
  useEffect(()=>{
    const options=new URLSearchParams(location.search);
    if(widget==='countdown'&&options.get('kind')==='activity'){
      setActivity(true);
      return;
    }
    const target=new URL('http://mymio.localhost:8780/display');
    if(options.get('mode')!=='rehearsal')target.searchParams.set('source','live');
    target.searchParams.set('widget',widget);
    const counter=options.get('id');
    if(widget==='counter'&&counter&&/^[a-zA-Z0-9_-]{1,80}$/.test(counter))target.searchParams.set('counter',counter);
    location.replace(target.href);
  },[widget]);
  return activity?<StreamWidgetDisplay/>:null;
}
