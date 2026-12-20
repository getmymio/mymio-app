'use strict';

const control = id => document.getElementById(id);
const endpoint = '/api/production/draw';
const mutation = {'X-Mymio-Production-Tools':'1','Content-Type':'application/json'};
let data;
let writing = false;
let revision = 0;
let roster = '';

function problem(error) {
  control('draw-problem').hidden = false;
  control('draw-problem').textContent = error.message;
}

async function read(path, method='GET', body) {
  const response=await fetch(path,{method, headers:method==='GET'?undefined:mutation,
    body:body?JSON.stringify(body):undefined, cache:'no-store',signal:AbortSignal.timeout(4500)});
  const answer=await response.json().catch(()=>null);
  if(!response.ok)throw new Error(answer?.detail || 'Screen Draw could not reach Mymio.');
  return answer;
}

const sketch = MymioDraw.surface(control('draw-canvas'),{
  pen:()=>({tool:control('draw-tool').value,color:control('draw-color').value,width:Number(control('draw-width').value)}),
  send:mark=>change('/stroke','POST',mark),
});

function render(value) {
  data=value;
  const board=value.board;
  const source=control('draw-publish');
  sketch.show(value);
  control('draw-status').textContent=value.publish?'Visible in OBS.':board.publish?'Drawing is paused by Privacy Shield.':'Private preview.';
  source.textContent=board.publish?'Hide drawing from OBS':'Show drawing on OBS';
  source.setAttribute('aria-pressed',String(board.publish));
  control('draw-ratio').disabled=board.publish;
  control('draw-ratio').value=board.ratio;
  control('draw-duration').value=String(board.lifetime_seconds);
  control('draw-output-link').value=new URL(value.output,location.origin).href;
  const key=value.guests.map(({id,name,connected,seconds,enabled})=>JSON.stringify([id,name,connected,Boolean(seconds),enabled])).join();
  if (key===roster&&control('draw-guests').firstChild) return;
  roster=key;
  const guests=control('draw-guests');
  guests.replaceChildren();
  if (!value.guests.length){
    const empty=document.createElement('li');empty.textContent='No guests in the room.';guests.append(empty);
  }
  for(const guest of value.guests){
    const row=document.createElement('li'), name=document.createElement('strong'), button=document.createElement('button');
    name.textContent=guest.name;
    button.type='button';
    button.disabled=!guest.connected;
    button.textContent=guest.seconds ? 'End drawing access' : 'Allow drawing';
    button.setAttribute('aria-label',`${button.textContent} for ${guest.name}`);
    button.addEventListener('click',()=>void change('/access','POST',{guest_id:guest.id,
      duration_seconds:guest.seconds?0:Number(control('draw-guest-duration').value)}));
    const status=document.createTextNode(guest.enabled?' · Drawing enabled':guest.seconds?' · Invited':guest.connected?'':' · Backstage connection pending');
    row.append(name,button,status);guests.append(row);
  }
}

async function change(path, method, body) {
  if(writing||!data)return;
  writing=true;
  revision++;
  control('draw-problem').hidden=true;
  try{render(await read(endpoint+path,method,body));}
  catch(error){problem(error);render(data);}
  finally{writing=false;}
}

function board(changeSet) {
  if(data)void change('','PUT',{...data.board,...changeSet});
}

control('draw-publish').addEventListener('click',()=>{if(data)board({publish:!data.board.publish});});
control('draw-duration').addEventListener('change',event=>board({lifetime_seconds:Number(event.target.value)}));
control('draw-ratio').addEventListener('change',event=>{
  if(data?.strokes.length&&!window.confirm('Changing canvas format clears the current marks. Continue?')){
    render(data);return;
  }
  control('draw-picture').hidden=true;
  board({ratio:event.target.value});
});
control('draw-undo').addEventListener('click',()=>void change('/undo','POST'));
control('draw-clear').addEventListener('click',()=>void change('/clear','POST'));
control('draw-copy').addEventListener('click',async ()=>{
  try{await navigator.clipboard.writeText(control('draw-output-link').value);control('draw-status').textContent='Drawing link copied.';}
  catch{control('draw-output-link').select();problem(new Error('Copy the selected Browser Source link.'));}
});
control('draw-snapshot').addEventListener('click',async ()=>{
  const button=control('draw-snapshot');
  if(data?.board.ratio==='portrait'){problem(new Error('Use the portrait canvas on OBS as the drawing reference.'));return;}
  button.disabled=true;
  try{
    const frames=await read('/api/obs-production/frames');
    const source=frames.program?.image;
    if(typeof source!=='string'||!/^data:image\/(png|jpeg|jpg);base64,/.test(source))throw new Error('Connect OBS and open the scene you want to reference.');
    control('draw-picture').src=source;control('draw-picture').hidden=false;
  }catch(error){problem(error);}
  finally{button.disabled=false;}
});

MymioDraw.watch(async ()=>{
  if(writing)return;
  const before=revision;
  const value=await read(endpoint);
  if(before===revision)return value;
},render,{delay:530,onError:problem});
