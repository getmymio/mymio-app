'use client';
import {useStreamWidget,type WidgetSnapshot} from '@/lib/stream-widget';
import './goal-overlay.css';

export type StreamStat='recent'|'total';
function money(value:number,currency:string){
  try{return new Intl.NumberFormat('en-GB',{style:'currency',currency}).format(value);}
  catch{return `${value.toFixed(2)} ${currency}`;}
}
export function StreamStatGraphic({kind,currency,value}:{kind:StreamStat;currency:string;value:WidgetSnapshot|null}){
  if(!value)return null;
  const latest='recent' in value?value.recent:null;
  const label=kind==='recent'?'Latest supporter':`Contributions · ${currency}`;
  const amount='amount' in value?money(value.amount,value.currency):'';
  const text=kind==='recent'?(latest?`${latest.user} · ${money(latest.amount,latest.currency)}`:'No contributions on air yet'):amount;
  return <div className="goal-overlay-card"><div className="goal-overlay-heading"><strong>{label}</strong></div><div className="stream-stat-value">{text}</div>{kind==='total'&&<div className="goal-overlay-values">Retained contribution history</div>}</div>;
}
export function StreamStatOverlay({kind,currency}:{kind:StreamStat;currency:string}){
  const value=useStreamWidget(kind==='total'?{kind,currency}:{kind});
  return <div className="goal-overlay-canvas"><StreamStatGraphic kind={kind} currency={currency} value={value}/></div>;
}
