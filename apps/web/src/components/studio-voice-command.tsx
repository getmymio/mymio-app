'use client';

import {useEffect,useState} from 'react';
import {Mic,MicOff,RefreshCw} from 'lucide-react';
import {api} from '@/lib/api';
import {armVoiceCommand,disarmVoiceCommand,useStudioVoiceCommand,voiceCommandPath,type VoiceCommandAvailability,type VoiceCommandMode} from '@/lib/studio-voice-command';
import {StudioSpeechSetup} from './studio-speech-setup';
import {StudioRecordingCueSettings} from './studio-recording-cue-settings';

export function StudioVoiceCommand({connected,buffer}: {connected:boolean;buffer:boolean|null}){
  const listener=useStudioVoiceCommand();
  const armed=listener.stage!=='off';
  const [open,setOpen]=useState(armed),[mode,setMode]=useState<VoiceCommandMode>(listener.mode);
  const [attempt,setAttempt]=useState(0),[availability,setAvailability]=useState<VoiceCommandAvailability|null>(null);
  const [problem,setProblem]=useState(''),[device,setDevice]=useState(''),[devices,setDevices]=useState<MediaDeviceInfo[]>([]);
  const selected=armed?listener.mode:mode;
  useEffect(()=>{
    if(!open||!connected||armed)return;
    const ctl=new AbortController();
    const refresh=()=>{
      void api<VoiceCommandAvailability>(voiceCommandPath,{signal:ctl.signal,cache:'no-store'}).then(value=>{
        if(ctl.signal.aborted)return;
        if(typeof value.ready!=='boolean')throw new Error('Reopen Mymio from the system tray to load voice commands.');
        setAvailability(value);setProblem('');
      }).catch(e=>{
        if(ctl.signal.aborted)return;
        setAvailability(null);
        setProblem((e as {status?:number}).status===404?'Quit Mymio from the system tray and reopen Mymio Live to load voice commands.':e instanceof Error?e.message:'Voice commands are unavailable. Check the connection and try again.');
      });
    };
    refresh();window.addEventListener('focus',refresh);
    return ()=>{ctl.abort();window.removeEventListener('focus',refresh);};
  },[open,connected,armed,attempt]);
  useEffect(()=>{
    if(!open||!navigator.mediaDevices?.enumerateDevices)return;
    const media=navigator.mediaDevices;let active=true;
    const discover=()=>{void media.enumerateDevices().then(all=>{if(active)setDevices(all.filter(d=>d.kind==='audioinput'&&d.deviceId&&d.deviceId!=='default'&&d.deviceId!=='communications'));}).catch(()=>{});};
    discover();media.addEventListener('devicechange',discover);
    return ()=>{active=false;media.removeEventListener('devicechange',discover);};
  },[open,listener.microphone]);
  const bufferNeeded=selected==='replay'&&buffer!==true;
  return <details className="studio-source-connect studio-voice-command" open={open} onToggle={e=>setOpen(e.currentTarget.open)}>
    <summary><Mic size={16}/>Hands-free capture <span>“Record video”</span></summary>
    {open&&<div className="studio-voice-body">
      <label>When I say “record video”<select value={selected} disabled={armed} onChange={e=>setMode(e.target.value as VoiceCommandMode)}>
        <option value="replay">Save the last moments</option><option value="record">Start recording from now</option>
        {selected==='highlight'&&<option value="highlight">Mark highlights</option>}
      </select></label>
      <p>{selected==='highlight'?'The show timeline is listening for “mark highlight”.':selected==='replay'?'The command saves the footage already in the Replay Buffer to Studio. Listening stays on for the next play.':'The command starts recording in OBS and disarms the microphone. Stop in OBS, then look for the file under Finished OBS recordings.'}</p>
      {selected==='record'&&<StudioRecordingCueSettings armed={armed||availability?.armed===true}/>}
      {armed?<div className="studio-voice-active">
        <div><strong>{listener.stage==='listening'?'Listening':listener.stage==='saving'?'Saving replay':'Arming microphone…'}</strong>
          <small>{listener.microphone}</small></div>
        <button className="button small" onClick={disarmVoiceCommand}><MicOff size={14}/>Disarm voice command</button>
      </div>:<>
        {devices.length>0&&<label>Microphone<select value={device} onChange={e=>setDevice(e.target.value)}>
          <option value="">Browser default microphone</option>{devices.map((d,i)=><option key={d.deviceId} value={d.deviceId}>{d.label||'Microphone '+(i+1)}</option>)}
        </select></label>}
        {!connected?<p>Connect OBS in Streamer connections to use voice capture.</p>:
          bufferNeeded?<p>{buffer===false?'Start the Replay Buffer above to save past footage.':'Enable the Replay Buffer in OBS Settings → Output to save past footage.'}</p>:
          problem?<div className="studio-voice-actions"><p role="alert">{problem}</p><button className="button small" onClick={()=>setAttempt(n=>n+1)}><RefreshCw size={13}/>Check again</button></div>:
          !availability?<p role="status">Checking local speech tools…</p>:
          availability.armed?<div className="studio-voice-actions"><p>Another Mymio tab is listening. Disarm it there to use this tab.</p><button className="button small" onClick={()=>setAttempt(n=>n+1)}>Check again</button></div>:
          !availability.ready?<StudioSpeechSetup voiceCommand needed onReady={()=>setAttempt(n=>n+1)}/>:
          <button className="button small" onClick={()=>void armVoiceCommand(device,selected)}><Mic size={14}/>Arm voice command</button>}
      </>}
      {listener.problem&&<p className="notice" role="alert">{listener.problem}</p>}
      {listener.message&&<p role="status">{listener.message}</p>}
      <small>Say the phrase on its own, then pause. Keep this tab open while you stream. Microphone audio is processed on this computer and discarded after recognition.</small>
    </div>}
  </details>;
}
