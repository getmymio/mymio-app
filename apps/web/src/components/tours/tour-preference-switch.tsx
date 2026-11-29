'use client';

import {useId,useState} from 'react';
import {setAutomaticGuidesEnabled,useAutomaticGuides,type GuidePersistence} from '@/lib/tours/preferences';
import './tour-preference-switch.css';

export function GuidePreferenceSwitch(){
  const enabled=useAutomaticGuides();
  const id=useId();
  const [persistence,setPersistence]=useState<GuidePersistence>('browser');
  return <div className="tour-preference">
    <label className="tour-preference-row" htmlFor={id}>
      <input id={id} type="checkbox" role="switch" checked={enabled} aria-describedby={id+'-help'}
        onChange={event=>setPersistence(setAutomaticGuidesEnabled(event.target.checked))}/>
      <span className="tour-preference-track" aria-hidden="true"/>
      <span>Show screen guides automatically</span>
    </label>
    <small id={id+'-help'}>On your first visit to each screen. Choose <strong>Show me how</strong> to replay a guide anytime.</small>
    {persistence!=='browser'&&<small role="status">{persistence==='tab'
      ?'Your browser can keep this choice until you close this tab.'
      :'Your browser can keep this choice until you reload this page.'}</small>}
  </div>;
}
