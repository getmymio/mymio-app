'use client';

import {useState} from 'react';
import {ArrowUpRight,PencilLine} from 'lucide-react';
import {mediaUrl} from '@/lib/api';
import {useProducerAnchor} from '@/lib/producer-anchor';
import './producer-tools.css';

export function ProducerDrawPanel(){
  useProducerAnchor('screen-draw');
  const [open,setOpen]=useState(false);
  const source=mediaUrl('/api/production/draw/host');
  return <details id="screen-draw" className="panel producer-tool" onToggle={event=>setOpen(event.currentTarget.open)}>
    <summary><PencilLine size={17}/>Screen Draw</summary>
    {open&&<div className="producer-tool-content">
      <div className="producer-controls"><a href={source} target="_blank" rel="noopener noreferrer" className="button small"><ArrowUpRight size={15}/>Open drawing controls in a new window</a></div>
      <iframe className="producer-draw-frame" title="Screen Draw controls" src={source} allow="clipboard-write"/>
    </div>}
  </details>;
}
