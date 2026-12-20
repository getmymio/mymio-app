'use strict';

(() => {
  const control=id=>document.getElementById('guest-draw-'+id);
  const panel=document.getElementById('guest-draw');
  let state, api, stop, revision=0;
  let writes=false;
  const sketch=MymioDraw.surface(control('canvas'),{
    pen:()=>({tool:control('tool').value,color:control('color').value,width:9}),
    send:body=>action('draw/stroke',body),
  });
  function issue(error){control('status').textContent=error.message;}
  function off(){stop?.();stop=undefined;}
  function indicators(next){
    state=next;
    const allowed=state?.seconds>0;
    panel.hidden=!allowed;
    control('join').hidden=state?.enabled===true;
    control('leave').hidden=state?.enabled!==true;
    control('tools').hidden=state?.enabled!==true;
    if(!state?.enabled){off();sketch.cancel();}
    else if(panel.open&&!stop){
      stop=MymioDraw.watch(async ()=>{
        if(writes)return;
        const before=revision;
        const result=await api('draw');
        if(before===revision)return result;
      },value=>sketch.show(value),{delay:480,onError:issue});
    }
  }
  async function action(path,body){
    if(!api||writes)return;
    writes=true;revision++;
    try{
      const value=await api(path,{method:'POST',data:body});
      if(value.access)indicators(value.access);
      if(state?.enabled)sketch.show(value);
    }catch(error){issue(error);}
    finally{writes=false;}
  }
  panel.addEventListener('toggle',()=>{if(panel.open){indicators(state);}else off();});
  control('join').addEventListener('click',()=>void action('draw/access',{enabled:true}));
  control('leave').addEventListener('click',()=>void action('draw/access',{enabled:false}));
  control('undo').addEventListener('click',()=>void action('draw/undo'));
  window.addEventListener('mymio-guest-iso',event=>{
    api=event.detail.api;
    const next=event.detail.active?event.detail.state?.draw:null;
    indicators(next);
    if(next?.seconds)control('status').textContent=next.enabled?
      `You can draw for ${next.seconds} more seconds. Marks may appear in OBS if the host publishes them.`:
      'The host offered drawing access. Choose Join drawing when you want to take part.';
  });
})();
