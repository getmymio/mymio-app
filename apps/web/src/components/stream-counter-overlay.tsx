'use client';

import {useEffect,useState} from 'react';
import {useStreamWidget} from '@/lib/stream-widget';
import './stream-counter.css';

const numbers=new Intl.NumberFormat('en-GB');
export type CounterValue={name:string;value:number};

export function CounterGraphic({counter}:{counter:CounterValue}){
  return <div className="stream-counter-graphic">
    <span className="stream-counter-graphic-name">{counter.name}</span>
    <strong aria-label={`Count ${counter.value}`}>{numbers.format(counter.value)}</strong>
  </div>;
}

export function StreamCounterOverlay(){
  const [identifier,setIdentifier]=useState('');
  useEffect(()=>{
    const id=new URLSearchParams(window.location.search).get('id')??'';
    if(/^[a-zA-Z0-9_-]{1,80}$/.test(id))setIdentifier(id);
  },[]);
  const value=useStreamWidget({kind:'counter',id:identifier},Boolean(identifier));
  const counter=value&&'counter' in value?value.counter:null;
  return <main className="stream-counter-overlay" aria-label="Stream counter overlay">
    {counter&&<CounterGraphic counter={counter}/>}
  </main>;
}
