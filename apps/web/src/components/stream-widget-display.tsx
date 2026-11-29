'use client';

import {useEffect,useState} from 'react';
import {useStreamWidget,type ActivityWidgetRow,type StreamCountdown} from '@/lib/stream-widget';
import './stream-widget-display.css';

export const widgetThemes=['midnight','ember','clear'] as const;
export type WidgetTheme=typeof widgetThemes[number];
const activityNames:Record<string,string>={tip:'Tip',follow:'Follow',subscription:'Subscription',subscription_gift:'Gift subscription',membership:'Membership',raid:'Raid',cheer:'Bits',superchat:'Super Chat',redemption:'Reward'};
const sampleActivity:ActivityWidgetRow[]=[
  {id:'1',user:'Nova',kind:'tip',platform:'local',amount:15,currency:'GBP',created_at:''},
  {id:'2',user:'BlueJay',kind:'membership',platform:'youtube',created_at:''},
  {id:'3',user:'Finch',kind:'follow',platform:'kick',created_at:''},
];

function remaining(timer:StreamCountdown,now:number){
  return timer.ends_at_ms!==null?Math.max(0,timer.ends_at_ms-now):timer.paused_ms??timer.duration_seconds*1000;
}

export function useCountdownRemaining(timer:StreamCountdown|null){
  const [now,setNow]=useState(Date.now);
  useEffect(()=>{
    if(!timer?.ends_at_ms)return;
    const deadline=timer.ends_at_ms;
    let tick:ReturnType<typeof setTimeout>;
    function update(){
      const current=Date.now();setNow(current);
      const left=deadline-current;
      if(left>0)tick=setTimeout(update,Math.max(20,left%1000||1000));
    }
    update();
    return()=>clearTimeout(tick);
  },[timer?.ends_at_ms]);
  return timer?remaining(timer,now):0;
}

export function formatWidgetClock(ms:number){
  const seconds=Math.ceil(ms/1000);
  const hours=Math.floor(seconds/3600);
  const digits=(value:number)=>String(value).padStart(2,'0');
  return (hours?digits(hours)+':':'')+digits(Math.floor(seconds/60)%60)+':'+digits(seconds%60);
}

export function CountdownGraphic({timer,theme}:{timer:StreamCountdown;theme:WidgetTheme}){
  const left=useCountdownRemaining(timer);
  const finished=timer.ends_at_ms!==null&&left===0;
  const progress=Math.max(0,Math.min(1,left/(timer.duration_seconds*1000)));
  return <section className="live-widget-graphic live-widget-countdown" data-theme={theme} aria-label="Countdown preview">
    <h2>{timer.title}</h2>
    {finished?<strong>{timer.finish_text}</strong>:<strong role="timer">{formatWidgetClock(left)}</strong>}
    <div className="live-widget-progress" aria-hidden="true"><span style={{transform:`scaleX(${progress})`}}/></div>
  </section>;
}

function eventLabel(row:ActivityWidgetRow){
  const kind=activityNames[row.kind]??row.kind.replace(/_/g,' ');
  if(row.amount==null||!row.currency)return kind;
  try{return kind+' · '+new Intl.NumberFormat(undefined,{style:'currency',currency:row.currency}).format(row.amount);}
  catch{return kind;}
}

export function ActivityGraphic({items,theme}:{items:ActivityWidgetRow[];theme:WidgetTheme}){
  return <section className="live-widget-graphic live-widget-activity" data-theme={theme} aria-label="Recent stream events">
    <h2>Recent activity</h2>
    <ol>{items.map(row=><li key={row.id} data-platform={row.platform}><strong>{row.user}</strong><span>{eventLabel(row)}</span></li>)}</ol>
  </section>;
}

export function StreamWidgetDisplay(){
  const [options,setOptions]=useState<{kind:'countdown'|'activity';theme:WidgetTheme;limit:string;sample:boolean}|null>(null);
  useEffect(()=>{
    const query=new URLSearchParams(location.search);
    const theme=widgetThemes.find(value=>value===query.get('theme'))??'midnight';
    const limit=['3','5','8'].find(value=>value===query.get('limit'))??'5';
    setOptions({kind:query.get('kind')==='activity'?'activity':'countdown',theme,limit,sample:query.get('preview')==='1'});
  },[]);
  const choice=options?.kind==='activity'?{kind:'activity' as const,id:options.limit}:{kind:'countdown' as const};
  const live=useStreamWidget(choice,Boolean(options&&!options.sample));
  const timer=live&&'countdown' in live?live.countdown:null;
  const rows=live&&'activity' in live?live.activity:[];
  const preview:StreamCountdown={title:'Starting soon',finish_text:'We’re live!',duration_seconds:300,ends_at_ms:null,paused_ms:86000,revision:0};
  return <main className="live-widget-source">
    {options&&(options.kind==='activity'?(options.sample||rows.length>0)&&<ActivityGraphic items={options.sample?sampleActivity:rows} theme={options.theme}/>
      :(options.sample||timer)&&<CountdownGraphic timer={options.sample?preview:timer!} theme={options.theme}/>)}
  </main>;
}
