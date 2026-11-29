/** Administrative reads pause in background tabs; audio and live sockets are independent. */
export function pollWhileVisible(refresh:()=>void,intervalMs:number,{immediate=true}:{immediate?:boolean}={}){
  let timer:ReturnType<typeof setInterval>|undefined,stopped=false;
  const clear=()=>{if(timer!==undefined){clearInterval(timer);timer=undefined;}};
  const update=(initial=false)=>{
    clear();if(stopped||document.visibilityState!=='visible')return;
    if(!initial||immediate)refresh();
    timer=setInterval(()=>{if(document.visibilityState==='visible')refresh();},intervalMs);
  };
  const changed=()=>update();document.addEventListener('visibilitychange',changed);update(true);
  return()=>{stopped=true;clear();document.removeEventListener('visibilitychange',changed);};
}
