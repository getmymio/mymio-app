import type {Page,WebSocketRoute} from '@playwright/test';
import type {LogEvent,LogSettings,Operation} from '../src/lib/observability';
import {HEART,mockHeart} from './heart-fixture';

type MockLogSource={url:string;closed:boolean;opened:boolean};
const sockets=new WeakMap<Page,{socket:WebSocketRoute;closed:boolean}[]>();
export async function mockObservability(page:Page,settings:LogSettings={show_live_logs:false,record_history:true}){
  const heart=await mockHeart(page);
  const control={settings:{...settings},reads:[] as string[],writes:[] as LogSettings[],clientReports:[] as Record<string,unknown>[],gate:null as Promise<void>|null};
  const events:LogEvent[]=Array.from({length:6},(_,index)=>({id:index+1,timestamp:`2026-11-11T12:00:0${index}Z`,level:index===4?'error':'info',category:index===4?'speech':'system',event:'fixture.event',message:index===4?'Speech generation failed safely.':`Session event ${index+1}`}));
  await page.addInitScript(()=>{
    const state=window as typeof window&{__mymioLogSources:MockLogSource[]};state.__mymioLogSources=[];
    const Native=window.WebSocket;
    class Socket extends Native{
      tracked:MockLogSource|null=null;
      constructor(url:string|URL,protocols?:string|string[]){super(url,protocols);if(String(url).includes('/api/observability/ws')){const source={url:String(url),closed:false,opened:false};this.tracked=source;state.__mymioLogSources.push(source);this.addEventListener('open',()=>{source.opened=true;});this.addEventListener('close',()=>{source.closed=true;});}}
      close(code?:number,reason?:string){if(this.tracked)this.tracked.closed=true;super.close(code,reason);}
    }
    Object.defineProperty(window,'WebSocket',{value:Socket,writable:true,configurable:true});
    Object.defineProperty(window,'EventSource',{value:class{constructor(){throw new Error('Observability must use WebSocket.');}},writable:true,configurable:true});
  });
  const active:{socket:WebSocketRoute;closed:boolean}[]=[];sockets.set(page,active);
  await page.routeWebSocket('ws://127.0.0.1:8765/api/observability/ws**',socket=>{
    const source={socket,closed:false};active.push(source);socket.onClose(()=>{source.closed=true;});
    socket.send(JSON.stringify({type:'operations',data:{operations:[]}}));
  });
  await page.route(`${HEART}/api/observability/**`,async route=>{
    const request=route.request(),url=new URL(request.url()),headers={'Access-Control-Allow-Origin':'*','Access-Control-Allow-Headers':'Content-Type','Access-Control-Allow-Methods':'GET,PUT,OPTIONS'};
    if(request.method()==='OPTIONS'){await route.fulfill({status:204,headers});return;}
    if(request.method()==='GET')control.reads.push(url.pathname+url.search);
    if(url.pathname.endsWith('/client')){control.clientReports.push(request.postDataJSON() as Record<string,unknown>);await route.fulfill({status:202,headers,json:{accepted:true}});return;}
    if(url.pathname.endsWith('/settings')){
      if(request.method()==='PUT'){const value=request.postDataJSON() as LogSettings;control.writes.push(value);if(control.gate)await control.gate;control.settings={...value};}
      await route.fulfill({headers,json:control.settings});return;
    }
    if(url.pathname.endsWith('/events')){
      let rows=events.filter(row=>(!url.searchParams.get('level')||row.level===url.searchParams.get('level'))&&(!url.searchParams.get('category')||row.category===url.searchParams.get('category'))&&(!url.searchParams.get('search')||JSON.stringify(row).toLowerCase().includes(url.searchParams.get('search')!.toLowerCase())));
      const before=Number(url.searchParams.get('before_id'));if(before)rows=rows.filter(row=>row.id<before);
      const has_more=rows.length>2;rows=rows.slice(-2);
      await route.fulfill({headers,json:{events:rows,oldest_id:events[0]?.id??null,latest_id:events.at(-1)?.id??null,has_more}});return;
    }
    await route.fulfill({headers,json:{operations:[]}});
  });
  return {...heart,control,events};
}
export async function sourceState(page:Page){return page.evaluate(()=>{const values=(window as typeof window&{__mymioLogSources:MockLogSource[]}).__mymioLogSources;return values.map(value=>({...value}));});}
export async function emitLog(page:Page,value:LogEvent){sockets.get(page)?.findLast(row=>!row.closed)?.socket.send(JSON.stringify({type:'log',data:value}));}
export async function emitOperation(page:Page,value:Operation){sockets.get(page)?.findLast(row=>!row.closed)?.socket.send(JSON.stringify({type:'operation',data:value}));}
export async function emitGap(page:Page,value:{reason:string;latest_id:number}){sockets.get(page)?.findLast(row=>!row.closed)?.socket.send(JSON.stringify({type:'gap',data:value}));}
export async function closeLogSocket(page:Page,code=1008){const source=sockets.get(page)?.findLast(row=>!row.closed);if(source){source.closed=true;await source.socket.close({code,reason:'Test server closure'});}}
