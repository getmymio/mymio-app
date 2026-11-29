'use client';
import {useEffect,useRef,useState} from 'react';

export function PendingProfileSaveExit({disabled,onLeave}:{disabled:boolean;onLeave:()=>void}){
  const [confirming,setConfirming]=useState(false);
  const open=useRef<HTMLButtonElement>(null),confirm=useRef<HTMLButtonElement>(null);
  useEffect(()=>{if(confirming)confirm.current?.focus({preventScroll:true});},[confirming]);
  return <section className="voice-profile-draft-note voice-profile-save-exit" aria-label="Leave pending profile save">
    {confirming?<>
      <strong>Discard this pending profile draft?</strong>
      <p>This clears only the unfinished profile in this browser tab. Your saved recordings and voice profiles are kept.</p>
      <p>A save already sent to Mymio may still finish. Check My voice profiles before creating another profile.</p>
      <div className="section-row"><button ref={confirm} type="button" className="button small" disabled={disabled} onClick={onLeave}>Discard pending profile draft</button><button type="button" className="text-button" disabled={disabled} onClick={()=>{setConfirming(false);requestAnimationFrame(()=>open.current?.focus({preventScroll:true}));}}>Keep checking this save</button></div>
    </>:<>
      <p>If this save cannot finish, you can leave its pending draft and continue using your saved voices.</p>
      <button ref={open} type="button" className="text-button" disabled={disabled} onClick={()=>setConfirming(true)}>Leave pending profile save</button>
    </>}
  </section>;
}
