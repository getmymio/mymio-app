import {card, colors, crateArt, cube, label, panel, prop, safeColor, screenArt, spinningCoin, wheel} from './interaction-graphics.js';

const endpoint='/api/production/interactions';
const preview=/\/preview\/?$/.test(location.pathname);
const query=new URLSearchParams(location.search);
const canvas=document.getElementById('stage');
const status=document.getElementById('status');
const ctx=canvas.getContext('2d',{alpha:true});
const motion=matchMedia('(prefers-reduced-motion: reduce)');
const previewParents=new Set([location.origin,'http://127.0.0.1:3000','http://127.0.0.1:3001','http://127.0.0.1:3002',
  'http://localhost:3000','http://localhost:3001','http://localhost:3002']);
const pictureHosts=new Set(['yt3.ggpht.com','yt3.googleusercontent.com']);
const pictures=new Map();
const textures=new Map();
const screen=document.createElement('canvas');screen.width=256;screen.height=176;
const tracking=new Map();
const animations=new Map();
const previewVisibility=new Map();
const pending=new Map();
const seen=new Map();
const isGuide=preview&&query.get('guides')!=='0';
const effectLimit=96;
const requestHeaders={'Content-Type':'application/json','X-Mymio-Interactions':'1'};
const token=query.get('token');
const targetKinds=new Set(['zone']);
const colorFor={snowball:'#c4edff',tomato:'#ef5d50',egg:'#f9dca0',coin:'#ffd078',star:'#ffd078',heart:'#ef87a5',balloon:'#ef8ba3'};

let portrait=query.get('format')==='portrait'||query.get('portrait')==='1';
let world={w:1600,h:900};
let layout={scale:1,x:0,y:0};
let state={layers:[],paused:false,generation:0,counters:{},scoreboard:[]};
let objects=[], games=[], messages=[];
let raf=0, poll=0, timer=0, pendingWake=0, last=0, lastTime=0, lastFetch=0, draft, selectedTime, lastGeneration, alive=true;
let pollController, cameraVideo, videoLink;
if(preview)document.body.dataset.preview='true';

const clamp=(x,low,high)=>Math.max(low,Math.min(high,x));
const numeric=(value,fallback)=>typeof value==='number'&&Number.isFinite(value)?value:fallback;
const actorName=actor=>typeof actor==='string'?actor:String(actor?.name??actor?.user??actor?.display_name??'Viewer');
const hasCamera=()=>visibleLayers().some(layer=>layer.kind==='camera');

function resize(){
  world=portrait?{w:900,h:1600}:{w:1600,h:900};
  const w=Math.max(1,canvas.clientWidth),h=Math.max(1,canvas.clientHeight);
  const dpr=Math.min(devicePixelRatio||1,1.5,1920/Math.max(w,h));
  canvas.width=Math.round(w*dpr);canvas.height=Math.round(h*dpr);
  const scale=Math.min(canvas.width/world.w,canvas.height/world.h);
  layout={scale,x:(canvas.width-world.w*scale)*.5,y:(canvas.height-world.h*scale)*.5};
  invalidate();
}

function visibleLayers(){
  return (draft??state.layers??[]).filter(layer=>(previewVisibility.get(layer.id)??layer.visible)!==false&&layer.enabled!==false).slice(0,40);
}

function approvedPicture(src){
  if(typeof src!=='string'||src.length>2048)return null;
  try{
    const url=new URL(src);
    return url.protocol==='https:'&&!url.username&&!url.password&&!url.port&&pictureHosts.has(url.hostname)?url.href:null;
  }catch{return null;}
}

function picture(src, viewer=false) {
  const local=typeof src==='string'&&src.startsWith(endpoint+'/media/');
  if(viewer)src=approvedPicture(src);
  if(viewer ? !src : !local)return null;
  if(!pictures.has(src)){
    const img=new Image();img.decoding='async';img.referrerPolicy='no-referrer';if(viewer)img.crossOrigin='anonymous';
    img.onload=invalidate;img.src=src;
    if(pictures.size>=48)pictures.delete(pictures.keys().next().value);
    pictures.set(src,img);
  }
  const img=pictures.get(src);
  return img.complete&&img.naturalWidth?img:null;
}

function texture(src,color){
  if(typeof src==='string'&&src.startsWith(endpoint+'/media/'))return picture(src);
  const name=(src||'star').replace(/^builtin:/,'');
  const key=name+color;
  if(!textures.has(key)){
    const art=document.createElement('canvas');art.width=128;art.height=128;
    const draw=art.getContext('2d');
    if(name==='crate')crateArt(draw,color);
    else if(name==='card'){
      card(draw,{x:64,y:64,w:125,h:106},{title:'Viewer',subtitle:'LIVE',color});
    }else{
      draw.fillStyle='#273143';draw.fillRect(0,0,128,128);
      panel(draw,6,6,116,116,6,'#273143',color);
      prop(draw,name,64,64,44,0,color);
    }
    if(textures.size>=24)textures.delete(textures.keys().next().value);
    textures.set(key,art);
  }
  return textures.get(key);
}

async function useCamera(needed){
  if(!needed){videoLink?.close();videoLink=null;cameraVideo=null;return;}
  if(videoLink||cameraVideo)return;
  const video=document.createElement('video');video.muted=true;video.playsInline=true;
  cameraVideo=video;
  try{
    const {cameraLink}=await import('/api/production/camera/assets/camera-link.js');
    if(cameraVideo!==video||!alive||!hasCamera())return;
    videoLink=cameraLink('view',{onStream(stream){
      video.srcObject=stream;
      if(stream){
        void video.play().catch(()=>{});
        if(video.requestVideoFrameCallback){
          const nextFrame=()=>{
            if(cameraVideo!==video||video.srcObject!==stream)return;
            invalidate();video.requestVideoFrameCallback(nextFrame);
          };
          video.requestVideoFrameCallback(nextFrame);
        }
      }
      invalidate();
    }});
  }catch{if(cameraVideo===video)cameraVideo=null;}
}

function updateTracking(layers){
  const wanted=new Set(layers.filter(layer=>layer.follow).map(layer=>layer.tracking==='v1'?'v1':'v2'));
  for(const [version,entry] of tracking){
    if(!wanted.has(version)||state.paused){entry.socket.close();tracking.delete(version);}
  }
  if(preview||state.paused)return;
  for(const version of wanted){
    const entry=tracking.get(version);
    if(entry&&(entry.socket.readyState<WebSocket.CLOSING||performance.now()-entry.checked<2000))continue;
    const url=new URL(version==='v1'?'/ws/facecast/tracking':'/ws/facecast/v2/tracking',location.origin);
    url.protocol=location.protocol==='https:'?'wss:':'ws:';
    url.searchParams.set('role','output');
    const socket=new WebSocket(url),data={socket,pose:null,observed:0,checked:performance.now()};
    tracking.set(version,data);
    socket.onmessage=message=>{
      try{
        const frame=JSON.parse(message.data);
        if(frame.type==='pose'){data.pose=frame.pose;data.observed=performance.now();}
        else if(frame.type==='tracking_status'&&!frame.active){data.pose=null;}
        invalidate();
      }catch{}
    };
  }
}

function trackedOffset(layer,now){
  if(!layer.follow)return [0,0];
  if(preview)return [0,0];
  const entry=tracking.get(layer.tracking==='v1'?'v1':'v2');
  if(!entry?.pose||now-entry.observed>600)return null;
  const pose=entry.pose;
  if(layer.follow==='head')return pose.face?[clamp((pose.gazeX??pose.turn)*world.w*.13,-world.w*.24,world.w*.24),clamp((pose.gazeY??pose.nod)*world.h*.12,-world.h*.25,world.h*.25)]:null;
  const side=layer.follow==='left_hand'?'left':'right';
  const hand=pose.hands?.find(item=>item.side===side&&item.tracked&&item.opacity>.3);
  if(!hand)return null;
  return [clamp(hand.x*world.w*.19,-world.w*.45,world.w*.45),clamp(hand.y*world.h*.27,-world.h*.48,world.h*.48)];
}

function animated(layer, now) {
  const anim=animations.get(layer.id);
  const geometry=portrait&&layer.portrait?layer.portrait:layer;
  const base={x:numeric(geometry.x,.5),y:numeric(geometry.y,.5),scale:1,opacity:1,rotation:0};
  if(!anim)return base;
  const elapsed=selectedTime!=null&&preview?selectedTime/1000:(now-anim.start)/1000;
  const value=keyframeValue(anim.frames,base,elapsed);
  if(motion.matches)value.rotation=0;
  return value;
}

function keyframeValue(frames, base, elapsed){
  const previous={at:0,...base};
  for(const next of frames){
    if(elapsed<next.at){
      const position=clamp((elapsed-previous.at)/(next.at-previous.at),0,1);
      const weight=position*position*(3-2*position);
      return Object.fromEntries(['x','y','scale','opacity','rotation'].map(key=>[key,previous[key]+(numeric(next[key],previous[key])-previous[key])*weight]));
    }
    for(const key of ['at','x','y','scale','opacity','rotation'])previous[key]=numeric(next[key],previous[key]);
  }
  return previous;
}

function bounds(layer, now) {
  const draw=animated(layer,now);
  const dimensions=portrait&&layer.portrait?layer.portrait:layer;
  const w=clamp(numeric(dimensions.width,.2)*world.w*draw.scale,4,world.w*2);
  const h=clamp(numeric(dimensions.height,.14)*world.h*draw.scale,4,world.h*2);
  const offset=trackedOffset(layer,now);
  return {x:draw.x*world.w+(offset?.[0]??0),y:draw.y*world.h+(offset?.[1]??0),w,h,
    alive:offset!==null,opacity:clamp(draw.opacity,0,1),rotation:draw.rotation*Math.PI/180};
}

function drawTrack(layer, rect, color){
  const {x,y,w,h}=rect;
  ctx.setLineDash([6,7]);panel(ctx,x-w*.5,y-h*.5,w,h,13,'rgba(133,218,184,.10)',color);ctx.setLineDash([]);
  label(ctx,layer.label||'Catch zone',x-w*.44,y-h*.48,w*.88,27,{color,size:16});
}

function drawTextLayer(layer, rect, value, color){
  const {x,y,w,h}=rect;
  card(ctx,{x,y,w,h},{title:value,subtitle:layer.text||layer.label,color,icon:layer.kind==='timer'?'⏱':'+'});
}

function drawJar(layer,rect,value,color){
  const {x,y,w,h}=rect,l=x-w*.29,r=x+w*.29,t=y-h*.38,b=y+h*.42;
  const glass=ctx.createLinearGradient(l,t,r,b);
  glass.addColorStop(0,'rgba(146,218,223,.17)');glass.addColorStop(1,'rgba(8,34,48,.88)');
  ctx.beginPath();ctx.moveTo(l,t);ctx.quadraticCurveTo(x-w*.37,t+h*.23,l+h*.025,b-h*.13);
  ctx.quadraticCurveTo(x,b+h*.15,r-h*.025,b-h*.13);ctx.quadraticCurveTo(x+w*.37,t+h*.23,r,t);ctx.closePath();
  ctx.fillStyle=glass;ctx.fill();ctx.strokeStyle='rgba(192,235,241,.8)';ctx.lineWidth=2.5;ctx.stroke();
  ctx.beginPath();ctx.ellipse(x,t,w*.29,h*.11,0,0,Math.PI*2);ctx.fillStyle='#2d5769';ctx.fill();ctx.stroke();
  label(ctx,value,x,y-h*.185,w*.39,h*.34,{color,size:Math.min(w*.23,h*.31),align:'center',weight:800});
  label(ctx,layer.label,x,y+h*.17,w*.43,h*.15,{color:'#d8e7f1',size:Math.min(w*.11,h*.127),align:'center'});
}

function leaderboard(layer, rect, color){
  const {x,y,w,h}=rect,l=x-w*.5,t=y-h*.5;
  const scores=Array.isArray(state.scoreboard)?state.scoreboard.slice(0,5):Object.entries(state.scoreboard??{}).slice(0,5).map(([user,score])=>({user,score}));
  panel(ctx,l,t,w,h);
  const row=Math.min(43,h/(Math.max(scores.length,1)+1.7)),pad=Math.min(22,w*.07);
  label(ctx,layer.label||'Leaderboard',l+pad,t+10,w-pad*2,row,{color,size:row*.65,weight:800});
  if(!scores.length)label(ctx,'Waiting for the first hit',l+pad,t+row+10,w-pad*2,row,{color:'#bbc9d5',size:row*.51});
  for(const [index,entry] of scores.entries()){
    const name=entry.user??entry.actor??entry.name??entry[0];
    const score=entry.score??entry.hits??entry.value??entry[1]??0;
    const y=t+(index+1)*row+13;
    label(ctx,`${index+1}   ${actorName(name)}`,l+pad,y,w-pad*3,row,{size:row*.54});
    label(ctx,score,l+w-pad,y,w*.25,row,{size:row*.57,align:'right'});
  }
}

function layerImage(layer, rect){
  const image=picture(layer.src);
  if(!image)return;
  const {x,y,w,h}=rect,aspect=Math.min(w/image.naturalWidth,h/image.naturalHeight);
  ctx.drawImage(image,x-image.naturalWidth*aspect*.5,y-image.naturalHeight*aspect*.5,image.naturalWidth*aspect,image.naturalHeight*aspect);
}

function layerShape(layer, rect, color){
  const {x,y,w,h}=rect;
  panel(ctx,x-w*.5,y-h*.5,w,h,Math.min(w,h)*.18,color,'rgba(255,255,255,.55)');
  if(layer.text)label(ctx,layer.text,x,y-h*.5,w*.85,h,{color:'#101723',size:Math.min(52,h*.4),align:'center',weight:800});
}

function drawLayer(layer,now){
  const rect=bounds(layer,now),{x,y,w,h}=rect;
  if(!rect.alive&&!isGuide)return;
  if(layer.kind==='zone'){if(isGuide)drawTrack(layer,rect,rect.alive?'#85dab8':'#f5b277');return;}
  const color=safeColor(layer.color);
  ctx.save();ctx.globalAlpha=rect.opacity;
  ctx.translate(x,y);ctx.rotate(rect.rotation);ctx.translate(-x,-y);
  switch(layer.kind){
    case 'text': label(ctx,layer.text||layer.label,x,y-h*.5,w,h,{color,size:Math.min(67,h*.66),align:'center',weight:760});break;
    case 'image': layerImage(layer,rect);break;
    case 'card':{
      const personalized=layer.text?.includes('{actor}');
      if(personalized&&(!preview||messages.some(message=>message.target===layer.id)))break;
      const title=personalized?layer.text.replaceAll('{actor}',actorName(state.sample?.actor??'Preview viewer')):layer.text||layer.label;
      card(ctx,rect,{title,subtitle:layer.text?layer.label:'',color,image:picture(layer.src)});break;
    }
    case 'counter':{
      const value=state.counters?.[layer.id]??0;
      if(layer.src==='builtin:jar')drawJar(layer,rect,value,color);
      else drawTextLayer(layer,rect,value,color);
      break;
    }
    case 'timer': {
      const end=state.timer_end_ms;
      const seconds=Math.max(0,Math.ceil(((typeof end==='number'?end:0)-Date.now())/1000));
      const pieces=[Math.floor(seconds/60).toString().padStart(2,'0'),(seconds%60).toString().padStart(2,'0')];
      drawTextLayer(layer,rect,pieces.join(':'),color);break;
    }
    case 'camera':
    case 'model':{
      const camera=layer.kind==='camera',style=layer.src?.replace(/^builtin:/,'');
      const radius=Math.min(w,h)*.7;
      const angle=camera ? Math.sin(now*.00048)*.54 : motion.matches ? .5 : now*.00065+1.1;
      if(style==='coin'&&!camera)spinningCoin(ctx,x,y,radius*.75,angle,safeColor(layer.color,'#ffd078'));
      else {
        const artwork=camera?screenArt(screen,cameraVideo?.readyState>=2?cameraVideo:null):texture(layer.src,color);
        const shape=camera?'screen':style==='card'?'card':style==='crate'?'crate':'cube';
        cube(ctx,x,y,radius,motion.matches&&camera ? .2 : angle,color,artwork,shape);
      }
      if(isGuide||layer.text)label(ctx,layer.text??layer.label,x,y+h*.38,w,h*.18,{size:Math.min(26,h*.15),align:'center'});
      break;
    }
    case 'leaderboard': leaderboard(layer,rect,color);break;
    case 'shape': layerShape(layer,rect,color);break;
  }
  ctx.restore();
}

function repeatable(id){
  let seed=2166136261;
  for(const character of id)seed=Math.imul(seed^character.charCodeAt(0),16777619);
  return ()=>{seed=(Math.imul(seed,1664525)+1013904223)>>>0;return seed/4294967296;};
}

function addObjects(effect,now) {
  const random=repeatable(String(effect.id));
  const target=visibleLayers().find(layer=>layer.id===effect.target);
  const region=target?bounds(target,now):null;
  const count=clamp(Math.trunc(numeric(effect.count,1)),1,effectLimit-objects.length);
  const power=clamp(numeric(effect.power,1),.1,2), bounce=clamp(numeric(effect.bounce,.52),0,.94);
  const gravity=clamp(numeric(effect.gravity,.9),0,3);
  const ttl=clamp(numeric(effect.ttl,4),1,30)*1000;
  const name=effect.prop??'snowball';
  const interactive=effect.interactive===true;
  const jar=name==='coin'&&target?.kind==='counter'&&target.src==='builtin:jar';
  for(let index=0;index<count&&objects.length<effectLimit;index++){
    const radius=world.w*(.011+random()*.014);
    const y=interactive?-radius*1.1:jar?region.y-region.h*.7-random()*60:world.h*(.23+random()*.12);
    const x=region?region.x+(random()-.5)*Math.max(region.w*(jar?.31:.72),45):world.w*(interactive?.24+random()*.52:.38+random()*.24);
    const vx=(random()-.5)*world.w*(interactive?.09:jar?.025:.33)*power;
    const vy=world.h*(interactive?.12+random()*.18:jar?.10:-.16-random()*.32)*power;
    objects.push({id:effect.id,index,x,y,vx,vy,radius,rotation:random()*6.3,spin:(random()-.5)*6.8,ttl,start:now,expire:now+ttl,
      ground:jar?clamp(region.y+region.h*.34,radius,world.h):world.h,
      target:effect.target,interactive,name,bounce,gravity,color:name==='crate'?'#c49163':colorFor[name]??colors[index%colors.length]});
  }
}

function addGame(effect,now){
  const duration=clamp(numeric(effect.seconds,3),1,20)*1000;
  const choices=(Array.isArray(effect.choices)?effect.choices:['Yes','No']).slice(0,12).map(value=>String(value).slice(0,35));
  if(choices.length<2)choices.push(...['Yes','No'].slice(choices.length));
  games=games.slice(-2);
  games.push({target:effect.target,kind:effect.game??'coin',start:now,duration,expire:now+duration+1300,
    result:effect.result,choices,actor:actorName(effect.actor)});
  if(effect.game==='catch')addObjects({...effect,prop:effect.prop??'egg',count:effect.count??6,interactive:true,ttl:duration/1000},now);
}

function run(effect,now) {
  if(!effect||typeof effect!=='object'||!effect.id||seen.has(effect.id)||pending.has(effect.id))return;
  const wall=Date.now(),starts=numeric(effect.starts_at,wall),expires=numeric(effect.expires_at,wall+8000);
  if(starts>wall+4){pending.set(effect.id,effect);wakePending();return;}
  seen.set(effect.id,expires+60000);
  if(expires<wall)return;
  const start=now-Math.max(0,wall-starts);
  switch(effect.type){
    case 'spawn': addObjects(effect,start);break;
    case 'animate':{
      const frames=effect.keyframes?.slice(0,32).sort((a,b)=>a.at-b.at)??[];
      if(!frames.length||!effect.target)break;
      animations.set(effect.target,{id:effect.id,start,frames,duration:frames.at(-1).at*1000,finished:false});break;
    }
    case 'message':
      messages=messages.slice(-3);
      messages.push({actor:actorName(effect.actor),title:effect.text??actorName(effect.actor),start,
        expire:start+clamp(numeric(effect.seconds,3),.3,25)*1000,target:effect.target,color:safeColor(effect.color),src:effect.src,picture:effect.picture});break;
    case 'game': addGame(effect,start);break;
    case 'visibility':
      if(preview&&effect.target)previewVisibility.set(effect.target,effect.visible!==false);
      invalidate();break;
  }
}

function wakePending(){
  clearTimeout(pendingWake);pendingWake=0;
  if(!pending.size)return;
  const earliest=Math.min(...[...pending.values()].map(row=>row.starts_at));
  pendingWake=setTimeout(()=>{
    if(!alive)return;
    const now=performance.now(),wall=Date.now();
    for(const [id,effect] of pending){
      if(effect.starts_at>wall+4)continue;
      pending.delete(id);run(effect,now);
    }
    wakePending();invalidate();
  },Math.max(0,earliest-Date.now()));
}

function report(eventPath,payload){
  if(preview||!alive||state.paused||!state.feedback_token)return;
  const headers={...requestHeaders,'X-Mymio-Interaction-Token':state.feedback_token};
  void fetch(endpoint+'/output/'+eventPath,{method:'POST',headers,body:JSON.stringify(payload),
    keepalive:true,signal:AbortSignal.timeout?.(1800)}).catch(()=>{});
}

function physics(delta,now,layers){
  const zones=layers.filter(layer=>targetKinds.has(layer.kind)).map(layer=>({layer,rect:bounds(layer,now)})).filter(({rect})=>rect.alive&&rect.opacity>0);
  objects=objects.filter(item=>now<item.expire);
  const fragments=[];
  for(const item of objects){
    if(delta>0){
      item.vy+=world.h*item.gravity*delta;item.x+=item.vx*delta;item.y+=item.vy*delta;item.rotation+=item.spin*delta;
      if(item.x<item.radius||item.x>world.w-item.radius){item.x=clamp(item.x,item.radius,world.w-item.radius);item.vx*=-item.bounce;}
      const ground=(item.ground??world.h)-item.radius;
      if(item.y>ground){item.y=ground;item.vy*=-item.bounce;item.vx*=.92;}
    }
    if(!item.impact&&item.interactive){
      const collision=zones.find(({layer,rect})=>{
        if(item.target&&item.target!==layer.id)return false;
        const x=clamp(item.x,rect.x-rect.w*.5,rect.x+rect.w*.5),y=clamp(item.y,rect.y-rect.h*.5,rect.y+rect.h*.5);
        return (x-item.x)**2+(y-item.y)**2<=item.radius**2;
      });
      if(collision){
        if(item.name==='crate'&&objects.length+fragments.length<effectLimit-8){
          const random=repeatable(item.id+item.index+'crate');
          for(let piece=0;piece<8;piece++)fragments.push({id:item.id,x:item.x,y:item.y,vx:(random()-.5)*world.w*.42,
            vy:-world.h*(.07+random()*.24),radius:item.radius*(.25+random()*.16),rotation:piece,spin:piece*.7,expire:now+600+random()*350,
            name:'confetti',interactive:false,gravity:1.1,bounce:.3,color:piece%2?'#e2a671':'#9d694d'});
        }
        item.impact=true;item.expire=Math.min(item.expire,now+400);item.vy=-world.h*.29;item.name='spark';
        report('impact',{effect_id:item.id,target_id:collision.layer.id,object_id:item.index});
      }
    }
    ctx.save();ctx.globalAlpha=clamp((item.expire-now)/400,0,1);
    if(item.name==='crate')cube(ctx,item.x,item.y,item.radius*1.35,motion.matches ? .6 : item.rotation,item.color,texture('crate',item.color),'crate');
    else prop(ctx,item.name,item.x,item.y,item.radius,motion.matches?0:item.rotation,item.color);
    ctx.restore();
  }
  objects.push(...fragments);
}

function showGames(now,layers){
  games=games.filter(game=>now<game.expire);
  for(const game of games){
    const destination=layers.find(layer=>layer.id===game.target);
    const box=destination?bounds(destination,now):{x:world.w*.5,y:world.h*.45,w:world.w*.45,h:world.h*.66};
    const t=clamp((now-game.start)/game.duration,0,1),ease=1-(1-t)**3;
    const radius=Math.min(box.w,box.h)*.37;
    const result=typeof game.result==='number'?game.choices[game.result]:String(game.result??'');
    if(game.kind==='wheel'){
      const index=Math.max(0,game.choices.indexOf(result));
      const settle=-Math.PI*2*(index+.5)/game.choices.length;
      wheel(ctx,box.x,box.y,radius,game.choices,motion.matches?settle:(Math.PI*12+settle)*ease);
    }else if(game.kind==='dice'){
      const roll=t>=1?Number(result.match(/\b[1-6]\b/)?.[0]??'1'):1+Math.floor(t*39)%6;
      ctx.save();ctx.translate(box.x,box.y-(motion.matches?0:Math.sin(Math.PI*t)*radius*.55));
      ctx.rotate(motion.matches?0:Math.sin(t*Math.PI*8)*.36*(1-t));
      const dice=radius*1.15;
      panel(ctx,-dice/2,-dice/2,dice,dice,dice*.22,'#f9edce','#cfac6a');
      const p=dice*.27,pips=[];
      if([1,3,5].includes(roll))pips.push([0,0]);
      if(roll>=2)pips.push([-p,-p],[p,p]);
      if(roll>=4)pips.push([p,-p],[-p,p]);
      if(roll===6)pips.push([-p,0],[p,0]);
      for(const [x,y] of pips){ctx.beginPath();ctx.arc(x,y,dice*.067,0,Math.PI*2);ctx.fillStyle='#36332c';ctx.fill();}
      ctx.restore();
    }else if(game.kind!=='catch'){
      ctx.save();ctx.translate(box.x,box.y-(motion.matches?0:Math.sin(Math.PI*t)*radius*.55));
      ctx.scale(Math.max(.1,Math.abs(Math.cos(t*Math.PI*14))),1);
      prop(ctx,'coin',0,0,radius*.69,0,'#ffd078',t>.96?result.slice(0,1).toUpperCase():undefined);ctx.restore();
    }
    const title=t>=1?(result||'Round complete'):{catch:'Catch the falling props',wheel:'Spinning…',dice:'Rolling…',coin:'Flipping…'}[game.kind]??'Playing…';
    card(ctx,{x:box.x,y:box.y+box.h*.48,w:Math.min(world.w*.55,box.w),h:Math.min(76,world.h*.10)},
      {title,subtitle:game.actor,color:'#f8d77c',icon:game.kind==='catch'?'+':'◆'});
  }
}

function showMessages(now,layers){
  messages=messages.filter(message=>now<message.expire);
  for(const [index,message] of messages.entries()){
    const layer=layers.find(item=>item.id===message.target);
    const box=layer?bounds(layer,now):{x:world.w*.5,y:world.h*.81-index*Math.min(85,world.h*.09),w:world.w*.52,h:Math.min(78,world.h*.082)};
    const fading=clamp(Math.min((now-message.start)/140,(message.expire-now)/250),0,1);
    ctx.save();ctx.globalAlpha=fading;
    if(!motion.matches)ctx.translate(0,(1-fading)*12);
    card(ctx,box,{title:message.title,subtitle:message.title===message.actor?'':message.actor,
      color:safeColor(layer?.color,message.color),image:(layer?.kind==='card'?picture(message.picture,true):null)??picture(message.src??layer?.src)});
    ctx.restore();
  }
}

function render(now){
  raf=0;if(!alive)return;
  if(now-lastTime<28){invalidate();return;}
  const delta=last?Math.min(.033,(now-last)/1000):0;
  last=now;lastTime=now;
  ctx.setTransform(1,0,0,1,0,0);ctx.clearRect(0,0,canvas.width,canvas.height);
  ctx.setTransform(layout.scale,0,0,layout.scale,layout.x,layout.y);
  ctx.save();ctx.beginPath();ctx.rect(0,0,world.w,world.h);ctx.clip();
  const layers=visibleLayers();
  for(const layer of layers)drawLayer(layer,now);
  if(!state.paused||preview){physics(delta,now,layers);showMessages(now,layers);showGames(now,layers);}
  for(const [target,animation] of animations){
    if(!animation.finished&&now-animation.start>=animation.duration){animation.finished=true;report('complete',{effect_id:animation.id,target_id:target});}
  }
  ctx.restore();
  const animationRunning=[...animations.values()].some(row=>!row.finished);
  const rotation=layers.some(layer=>layer.kind==='camera'||layer.kind==='model')&&!motion.matches;
  const legacyVideo=cameraVideo?.readyState>=2&&!cameraVideo.requestVideoFrameCallback;
  if(objects.length||games.length||messages.length||animationRunning||rotation||legacyVideo)invalidate();
  else if(layers.some(layer=>layer.kind==='timer')&&state.timer_end_ms>Date.now())scheduleClock();
  else last=0;
}

function scheduleClock(){
  if(timer)return;
  timer=setTimeout(()=>{timer=0;invalidate();},1000-Date.now()%1000);
}

function invalidate(){
  if(!raf&&alive)raf=requestAnimationFrame(render);
}

function setStatus(message) {
  if(!preview)return;
  status.hidden=!message;
  if(message)status.textContent=message;
}

function clearEffects(){
  objects=[];messages=[];games=[];animations.clear();pending.clear();previewVisibility.clear();
  clearTimeout(pendingWake);pendingWake=0;
}

function update(next){
  const now=performance.now();
  lastFetch=now;
  if(lastGeneration!==undefined&&lastGeneration!==next.generation){clearEffects();seen.clear();}
  lastGeneration=next.generation;
  state=next;
  if(state.paused&&!preview)clearEffects();
  else if(!preview||token)for(const action of state.actions??[])run(action,now);
  if(seen.size>200)for(const [id,expires] of seen)if(expires<Date.now())seen.delete(id);
  const layers=visibleLayers();
  updateTracking(layers);void useCamera(layers.some(layer=>layer.kind==='camera'));
  setStatus(preview?(state.paused?'Live effects are paused':'Private preview'):'');
  invalidate();
}

async function pollState(){
  if(!alive)return;
  if(document.hidden&&!preview){poll=setTimeout(pollState,1100);return;}
  try{
    pollController=new AbortController();
    // Use a short timeout even in OBS builds with older Chromium.
    const timeout=setTimeout(()=>pollController.abort(),1600);
    const uri=new URL(endpoint+(preview?'/preview/state':'/output/state'),location.origin);
    if(portrait)uri.searchParams.set('format','portrait');
    if(preview&&token)uri.searchParams.set('token',token);
    let result;
    try{result=await fetch(uri,{cache:'no-store',signal:pollController.signal});}
    finally{clearTimeout(timeout);}
    if(!result.ok)throw new Error('Overlay state unavailable');
    const next=await result.json();
    if(alive)update(next);
  }catch{
    if(performance.now()-lastFetch>2300){state={layers:[],paused:false,generation:0,counters:{},scoreboard:[]};clearEffects();invalidate();}
    if(alive)setStatus('Waiting for Mymio Live');
  }
  if(alive)poll=setTimeout(pollState,objects.length||games.length||animations.size||messages.length?260:540);
}

if(preview)window.addEventListener('message',event=>{
  if(event.source!==window.parent||!previewParents.has(event.origin))return;
  const payload=event.data;
  if(!payload||payload.type!=='mymio-interaction-preview')return;
  if(Array.isArray(payload.layers))draft=payload.layers.slice(0,40);
  if(typeof payload.portrait==='boolean'&&payload.portrait!==portrait){portrait=payload.portrait;resize();}
  if(payload.clear===true)clearEffects();
  if(payload.at_ms===null||typeof payload.at_ms==='number')selectedTime=payload.at_ms;
  if(Object.hasOwn(payload,'animation')){
    animations.clear();
    if(payload.animation&&typeof payload.animation.target==='string'&&Array.isArray(payload.animation.keyframes)){
      const {target,keyframes}=payload.animation;
      animations.set(target,{id:'preview-scrub',start:performance.now(),frames:keyframes.slice(0,32).sort((a,b)=>a.at-b.at),duration:0,finished:true});
    }
  }
  if(Array.isArray(payload.actions))for(const action of payload.actions.slice(0,40))run(action,lastTime||performance.now());
  void useCamera(hasCamera());
  invalidate();
});

window.addEventListener('pagehide',()=>{
  alive=false;pollController?.abort();clearTimeout(poll);clearTimeout(timer);clearTimeout(pendingWake);cancelAnimationFrame(raf);
  videoLink?.close();
  for(const entry of tracking.values())entry.socket.close();
});
new ResizeObserver(resize).observe(canvas);
motion.addEventListener('change',invalidate);
resize();void pollState();
