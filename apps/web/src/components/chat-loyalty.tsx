'use client';

import {useCallback,useEffect,useRef,useState,type FormEvent} from 'react';
import {ChevronDown,Coins,RefreshCw} from 'lucide-react';
import {pollWhileVisible} from '../lib/visible-polling';
import {chatBotRequest} from './live-chatbot';

const endpoint='/api/chatbot/loyalty';
const platformNames={twitch:'Twitch',kick:'Kick',youtube:'YouTube'};
type Platform=keyof typeof platformNames;
type Reward={code:string;name:string;cost:number;enabled:boolean};
type Settings={revision:number;enabled:boolean;points_name:string;command:string;points_per_award:number;interval_seconds:number;rewards:Reward[]};
type Redemption={id:string;name:string;platform:Platform;reward:string;cost:number;status:'pending'|'fulfilled'|'refunded';created:string;resolved:string|null};
type Snapshot={settings:Settings;leaderboard:Partial<Record<Platform,{name:string;balance:number}[]>>;redemptions:Redemption[]};

const field=(data:FormData,name:string)=>String(data.get(name)??'').trim();

export function ChatLoyalty({toolsEnabled}:{toolsEnabled:boolean}){
  const [open,setOpen]=useState(false);
  return <details className="chatbot-panel" name="mymio-chatbot-tools" onToggle={event=>setOpen(event.currentTarget.open)}>
    <summary><Coins size={17} aria-hidden="true"/><span>Loyalty points</span><ChevronDown size={15} aria-hidden="true"/></summary>
    {open&&<LoyaltyContent toolsEnabled={toolsEnabled}/>}
  </details>;
}

function RewardFields({value}:{value?:Reward}){
  return <>
    <div className="chatbot-fields">
      <label>Chat code<input name="code" required pattern="[a-z0-9_\-]+" maxLength={24} defaultValue={value?.code} placeholder="next-game"/></label>
      <label>Point cost<input name="cost" type="number" min={1} max={100000} required defaultValue={value?.cost??10}/></label>
    </div>
    <label>Reward name<input name="name" required maxLength={60} defaultValue={value?.name} placeholder="Choose the next game"/></label>
    <label className="chatbot-check"><input name="enabled" type="checkbox" defaultChecked={value?.enabled??true}/> <span>Available to viewers</span></label>
  </>;
}

function LoyaltyContent({toolsEnabled}:{toolsEnabled:boolean}){
  const [data,setData]=useState<Snapshot|null>(null);
  const [notice,setNotice]=useState<{message:string;error:boolean}|null>(null);
  const [busy,setBusy]=useState(false);
  const working=useRef(false);
  const generation=useRef(0);

  const refresh=useCallback(async(signal?:AbortSignal,quiet=false)=>{
    if(working.current)return;
    const version=generation.current;
    if(!quiet){working.current=true;setBusy(true);setNotice(null);}
    try{
      const result=await chatBotRequest<Snapshot>(endpoint,'GET',undefined,signal);
      if(!signal?.aborted&&version===generation.current)setData(result);
    }catch(error){
      if(!quiet&&!signal?.aborted)setNotice({message:error instanceof Error?error.message:'Could not load loyalty settings.',error:true});
    }finally{if(!quiet&&!signal?.aborted){working.current=false;setBusy(false);}}
  },[]);

  useEffect(()=>{
    const controller=new AbortController();
    void refresh(controller.signal);
    return()=>{working.current=false;controller.abort();};
  },[refresh]);

  const active=!!data?.settings.enabled&&toolsEnabled;
  useEffect(()=>{
    if(!active)return;
    const controller=new AbortController();
    const stop=pollWhileVisible(()=>void refresh(controller.signal,true),6000,{immediate:false});
    return()=>{controller.abort();stop();};
  },[active,refresh]);

  async function update(path:string,method:'PUT'|'POST',payload:object,message:string){
    if(working.current)return false;
    working.current=true;
    generation.current+=1;
    setBusy(true);setNotice(null);
    try{
      setData(await chatBotRequest<Snapshot>(endpoint+path,method,payload));
      setNotice({message,error:false});
      return true;
    }catch(error){
      setNotice({message:error instanceof Error?error.message:'Could not update the loyalty tool.',error:true});
      return false;
    }finally{working.current=false;setBusy(false);}
  }

  const refreshButton=<button type="button" className="button" onClick={()=>void refresh()} disabled={busy}><RefreshCw size={15}/> Refresh balances</button>;
  const result=notice&&<p className={notice.error?'error-text':'success-text'} role={notice.error?'alert':'status'}>{notice.message}</p>;
  if(!data)return <div className="chatbot-panel-body">{result??<p role="status">Loading loyalty points…</p>}{notice&&refreshButton}</div>;

  const {settings,redemptions,leaderboard}=data;
  const pending=redemptions.filter(item=>item.status==='pending');
  const history=redemptions.filter(item=>item.status!=='pending');
  const save=(patch:Partial<Settings>,message:string)=>update('','PUT',{...settings,...patch},message);
  const command='!'+settings.command;

  function saveReward(event:FormEvent<HTMLFormElement>,original?:string){
    event.preventDefault();
    const form=event.currentTarget;
    const fields=new FormData(form);
    const reward={code:field(fields,'code'),name:field(fields,'name'),cost:Number(fields.get('cost')),enabled:fields.has('enabled')};
    const rewards=original?settings.rewards.map(item=>item.code===original?reward:item):[...settings.rewards,reward];
    void save({rewards},'Loyalty reward saved.').then(success=>{if(success&&!original)form.reset();});
  }

  return <div className="chatbot-panel-body">
    <div className="chatbot-inline">
      <p>Give viewers local points for chatting. Each channel keeps its own balances.</p>
      <button type="button" className={'button'+(settings.enabled?'':' primary')} role="switch" aria-label="Loyalty points" aria-checked={settings.enabled}
        disabled={busy} onClick={()=>void save({enabled:!settings.enabled},settings.enabled?'Loyalty points turned off.':'Loyalty points turned on.')}>{settings.enabled?'Turn off points':'Turn on points'}</button>
    </div>
    {!toolsEnabled&&<p className="chatbot-help">Turn on Chat tools and connect the chat bot to start earning points.</p>}
    {result}
    <p><code>{command}</code> shows your balance, <code>{command} top</code> shows leaders, and <code>{command} rewards</code> lists reward codes and costs.</p>
    {pending.length>0&&<div className="chatbot-result">
      <h4>Reward requests ({pending.length})</h4>
      <ul className="chatbot-list" aria-label="Pending loyalty requests">{pending.map(item=><li key={item.id} className="chatbot-inline">
        <div><strong>{item.reward}</strong><p>{item.name} · {platformNames[item.platform]} · {item.cost} {settings.points_name}</p></div>
        <div className="chatbot-actions">
          <button type="button" className="button primary" disabled={busy} onClick={()=>void update('/redemptions/'+item.id,'POST',{decision:'fulfilled'},'Reward marked delivered.')}>Mark delivered</button>
          <button type="button" className="button" disabled={busy} onClick={()=>void update('/redemptions/'+item.id,'POST',{decision:'refunded'},'Points refunded.')}>Refund points</button>
        </div>
      </li>)}</ul>
    </div>}
    {settings.rewards.length>0&&pending.length===0&&<p className="chatbot-help">Viewer reward requests will appear here.</p>}
    <details className="chatbot-record">
      <summary>Earning settings</summary>
      <form className="chatbot-form" key={settings.revision} onSubmit={event=>{
        event.preventDefault();
        const fields=new FormData(event.currentTarget);
        void save({points_name:field(fields,'points_name'),command:field(fields,'command').toLowerCase().replace(/^!/,'')||'loyalty',
          points_per_award:Number(fields.get('amount')),interval_seconds:Number(fields.get('interval'))},'Earning settings saved.');
      }}><fieldset disabled={busy}>
        <div className="chatbot-fields">
          <label>Points name<input name="points_name" required maxLength={24} defaultValue={settings.points_name}/></label>
          <label>Chat command<input name="command" required pattern="!?[a-zA-Z0-9_\-]+" maxLength={25} defaultValue={command}/></label>
        </div>
        <div className="chatbot-fields">
          <label>Points per award<input name="amount" type="number" min={1} max={1000} required defaultValue={settings.points_per_award}/></label>
          <label>Seconds between awards<input name="interval" type="number" min={30} max={3600} required defaultValue={settings.interval_seconds}/></label>
        </div>
        <button type="submit" className="button primary">Save earning settings</button>
      </fieldset></form>
    </details>
    <div className="chatbot-mini-stack">
      {settings.rewards.map(reward=><details key={reward.code} className="chatbot-record">
        <summary>{reward.name}<small>{reward.cost} {settings.points_name}{reward.enabled?'':' · Off'}</small></summary>
        <form key={settings.revision} className="chatbot-form" onSubmit={event=>saveReward(event,reward.code)}><fieldset disabled={busy}>
          <RewardFields value={reward}/>
          <div className="chatbot-actions"><button type="submit" className="button primary">Save reward</button>
            <button type="button" className="button" onClick={()=>void save({rewards:settings.rewards.filter(item=>item.code!==reward.code)},'Reward removed from the store.')}>Remove reward</button></div>
        </fieldset></form>
      </details>)}
      {settings.rewards.length<20&&<details className="chatbot-record"><summary>Add a loyalty reward</summary>
        <p className="chatbot-help">Viewers request it with <code>{command} redeem &lt;code&gt;</code>. Deliver the reward yourself, then mark it delivered or refund the points.</p>
        <form className="chatbot-form" onSubmit={event=>saveReward(event)}><fieldset disabled={busy}>
          <RewardFields/><button type="submit" className="button primary">Add reward</button>
        </fieldset></form>
      </details>}
    </div>
    <details className="chatbot-record">
      <summary>Leaderboard and reward history</summary>
      {Object.entries(leaderboard).filter(([,ranks])=>ranks.length>0).map(([platform,ranks])=><div className="chatbot-result" key={platform}>
        <h4>{platformNames[platform as Platform]} leaderboard</h4><ol className="chatbot-list">{ranks.map((rank,index)=><li className="chatbot-inline" key={index}><span>{index+1}. {rank.name}</span><strong>{rank.balance} {settings.points_name}</strong></li>)}</ol>
      </div>)}
      {!Object.values(leaderboard).some(ranks=>ranks.length>0)&&<p className="chatbot-help">Balances will appear once viewers earn points in connected channels.</p>}
      {history.length>0&&<ul aria-label="Recent loyalty rewards" className="chatbot-list">{history.map(item=><li className="chatbot-inline" key={item.id}><span>{item.name} · {item.reward}</span><small>{item.status==='fulfilled'?'Delivered':'Refunded'}</small></li>)}</ul>}
    </details>
    <div className="chatbot-actions">{refreshButton}</div>
  </div>;
}
