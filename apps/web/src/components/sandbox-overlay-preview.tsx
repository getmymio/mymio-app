'use client';

import {useCallback,useEffect,useId,useMemo,useRef,useState} from 'react';
import {Film,LoaderCircle,Maximize2,Minimize2,Play,Square,Volume2} from 'lucide-react';
import {api,heartOrigin,mediaUrl,type AlertSound,type Appearance,type Donation,type Synthesis,type WordTiming} from '@/lib/api';
import {useOverlayBackground} from '@/lib/overlay-background-audio';
import {defaultAppearance} from '@/lib/streamer-defaults';
import {OverlayStage} from './live';
import './sandbox-overlay-preview.css';

export type SandboxOverlayDonation=Pick<Donation,'id'|'user'|'amount'|'text'> & Partial<Pick<Donation,'currency'|'kind'|'emotes'>>;
type Props={previewKey:string;donation:SandboxOverlayDonation|null;appearance:Appearance;audio?:Synthesis|null;displaySeconds?:number;disabled?:boolean;onGenerateSpeech?:()=>void;generating?:boolean;routedIntro?:string|null;explicitIntro?:boolean};
type Phase='idle'|'loading'|'intro'|'visual'|'speaking'|'holding'|'exiting'|'finished'|'blocked'|'error';
type Resources={player:HTMLAudioElement;context:AudioContext;source:MediaElementAudioSourceNode;analyser:AnalyserNode};

const playingPhases=new Set<Phase>(['loading','intro','visual','speaking','holding','exiting']);

function playPrivateIntro(player:HTMLAudioElement,sound:AlertSound,signal:AbortSignal){
  return new Promise<void>((resolve,reject)=>{
    let settled=false;
    const abort=()=>done(new DOMException('Preview stopped','AbortError'));
    const timer=setTimeout(()=>done(),Math.min(10,sound.duration)*1000+2500);
    function done(error?:unknown){
      if(settled)return;settled=true;
      clearTimeout(timer);signal.removeEventListener('abort',abort);player.onended=null;player.onerror=null;player.pause();
      if(error)reject(error);else resolve();
    }
    signal.addEventListener('abort',abort,{once:true});
    player.onended=()=>done();player.onerror=()=>done();player.src=mediaUrl(sound.audio_url);player.volume=sound.volume??1;
    void player.play().catch(e=>done(e instanceof DOMException&&e.name==='NotAllowedError'?e:undefined));
  });
}
function audioAddress(value:string|undefined):string|null{
  if(!value)return null;
  try{
    const heart=new URL(heartOrigin()),url=new URL(mediaUrl(value),heart);
    return url.origin===heart.origin&&url.pathname.startsWith('/api/')&&!url.username&&!url.password&&!url.hash?url.href:null;
  }catch{return null;}
}
function matchingWords(text:string,words:WordTiming[]|undefined):WordTiming[]{
  if(!words?.length)return [];
  const tokens=text.trim().split(/\s+/u);
  return words.length===tokens.length&&words.every((word,index)=>typeof word.word==='string'&&word.word.trim().normalize('NFC')===tokens[index].normalize('NFC')
    &&Number.isFinite(word.start)&&Number.isFinite(word.end)&&word.start>=0&&word.end>=word.start&&(!index||word.start>=words[index-1].start))?words:[];
}

/** This preview owns only its media element. It has no live events or write API. */
export function SandboxOverlayPreview({previewKey,donation,appearance,audio=null,displaySeconds=8,disabled=false,onGenerateSpeech,generating=false,routedIntro,explicitIntro=false}:Props){
  const style=useMemo(()=>({...defaultAppearance,...appearance}),[appearance]);
  const appearanceKey=useMemo(()=>JSON.stringify(appearance),[appearance]);
  const [phase,setPhase]=useState<Phase>('idle'),[notice,setNotice]=useState('Static preview. Play to test its motion.'),[error,setError]=useState('');
  const [shown,setShown]=useState<Donation|null>(null),[analyser,setAnalyser]=useState<AnalyserNode|null>(null);
  const [progress,setProgress]=useState(1),[currentTime,setCurrentTime]=useState(0),[scale,setScale]=useState(1);
  const [fullSize,setFullSize]=useState(false),canvasId=useId(),viewHelpId=useId();
  const fit=useRef<HTMLDivElement>(null),mounted=useRef(false),epoch=useRef(0),resources=useRef<Resources|null>(null);
  const frame=useRef(0),timers=useRef(new Set<ReturnType<typeof setTimeout>>()),minimumUntil=useRef(0);
  const address=audioAddress(audio?.audio_url),valid=Boolean(donation?.text.trim())&&!disabled;
  const running=playingPhases.has(phase);
  const controller=useRef<AbortController|null>(null);
  useOverlayBackground(shown?.background_sound,shown?.id,phase==='speaking',phase==='exiting',false);
  const words=useMemo(()=>matchingWords(donation?.text??'',audio?.words),[donation?.text,audio?.words]);
  const exactTiming=audio?.word_timing==='audio'&&words.length>0;
  const seconds=Math.max(2,Math.min(120,Number.isFinite(displaySeconds)?displaySeconds:8));

  const releaseAudio=useCallback(()=>{
    cancelAnimationFrame(frame.current);frame.current=0;
    const previous=resources.current;resources.current=null;
    if(previous){
      previous.player.onended=null;previous.player.onerror=null;previous.player.ontimeupdate=null;
      previous.player.pause();previous.player.removeAttribute('src');previous.player.load();
      try{previous.source.disconnect();previous.analyser.disconnect();}catch{}
      if(previous.context.state!=='closed')void previous.context.close().catch(()=>{});
    }
    if(mounted.current)setAnalyser(null);
  },[]);
  const clear=useCallback(()=>{
    epoch.current++;controller.current?.abort();for(const timer of timers.current)clearTimeout(timer);timers.current.clear();releaseAudio();
  },[releaseAudio]);
  const later=useCallback((callback:()=>void,delay:number)=>{
    const timer=setTimeout(()=>{timers.current.delete(timer);callback();},delay);timers.current.add(timer);return timer;
  },[]);
  const stop=useCallback(()=>{
    clear();setShown(null);setPhase('idle');setProgress(1);setCurrentTime(0);setError('');setNotice('Preview stopped. Your live stream was not changed.');
  },[clear]);
  useEffect(()=>{
    mounted.current=true;
    return()=>{mounted.current=false;clear();};
  },[clear]);
  useEffect(()=>{
    clear();setShown(null);setPhase('idle');setProgress(1);setCurrentTime(0);setError('');
    setNotice(disabled||!donation?'Run a test to preview its overlay.':'Static preview. Play to test its motion.');
  },[previewKey,appearanceKey,donation?.id,donation?.text,donation?.user,donation?.amount,donation?.currency,audio?.audio_url,disabled,clear]);
  useEffect(()=>{
    const element=fit.current;if(!element)return;
    const measure=()=>{const box=element.getBoundingClientRect();setScale(Math.max(.01,Math.min(box.width/style.width,box.height/style.height)));};
    const observer=new ResizeObserver(measure);observer.observe(element);measure();return()=>observer.disconnect();
  },[style.width,style.height]);
  useEffect(()=>{
    const element=fit.current;if(!element)return;
    const frame=requestAnimationFrame(()=>{
      element.scrollLeft=fullSize?Math.max(0,(element.scrollWidth-element.clientWidth)/2):0;
      element.scrollTop=fullSize?Math.max(0,(element.scrollHeight-element.clientHeight)/2):0;
    });
    return()=>cancelAnimationFrame(frame);
  },[fullSize,style.width,style.height]);

  const finish=useCallback((token:number,visual=false)=>{
    if(!mounted.current||token!==epoch.current)return;
    releaseAudio();setProgress(1);
    const exit=style.motion==='reduced'?0:style.exit_animation==='none'?0:style.exit_ms;
    const wait=Math.max(0,minimumUntil.current-performance.now()-exit);
    if(wait&&!visual)setPhase('holding');
    later(()=>{
      if(!mounted.current||token!==epoch.current)return;
      if(exit)setPhase('exiting');
      later(()=>{if(!mounted.current||token!==epoch.current)return;setShown(null);setPhase('finished');setNotice('Preview finished. Play again to compare your test settings.');},exit);
    },wait);
  },[later,releaseAudio,style.exit_animation,style.exit_ms,style.motion]);
  const snapshot=(visual=false)=>({...donation!,id:`sandbox-${donation!.id}-${epoch.current}`,profile_id:null,created_at:new Date().toISOString(),display_seconds:seconds,...(visual?{delivered_at:new Date().toISOString()}:{})});

  function playVisual(){
    if(!valid)return;
    clear();const token=epoch.current;minimumUntil.current=performance.now()+seconds*1000;
    setError('');setCurrentTime(0);setProgress(0);setShown(snapshot(true));setPhase('visual');setNotice(`Playing visual-only preview for ${seconds} seconds. No speech is played.`);
    finish(token,true);
  }
  async function playSpeech(){
    if(!valid||!audio||!address)return;
    clear();const token=epoch.current;setError('');setShown(null);setProgress(0);setCurrentTime(0);setPhase('loading');setNotice('Opening generated audio for this private preview…');
    const fail=(message:string,blocked=false)=>{
      if(!mounted.current||token!==epoch.current)return;
      clear();setShown(null);setPhase(blocked?'blocked':'error');setProgress(1);setError(message);setNotice(blocked?'Audio permission needed.':'Audio preview unavailable.');
    };
    const request=new AbortController();controller.current=request;
    let watchdog=later(()=>fail('Preview audio did not start. Check Heart, then select Play speech preview again.'),12000);
    let openingContext:AudioContext|null=null;
    try{
      const player=new Audio();player.crossOrigin='anonymous';player.preload='metadata';
      const context=new AudioContext();openingContext=context;
      const node=context.createAnalyser();node.fftSize=512;
      const source=context.createMediaElementSource(player);source.connect(node);node.connect(context.destination);
      resources.current={player,context,source,analyser:node};
      await context.resume();if(!mounted.current||token!==epoch.current)return;
      const display:Donation=snapshot();
      if(routedIntro||style.soundtrack?.intro_id||style.soundtrack?.background_id){
        const mix=await api<Pick<Donation,'alert_sound'|'background_sound'>>('/api/live/sounds/preview',{method:'POST',signal:request.signal,
          body:JSON.stringify({soundtrack:style.soundtrack,intro_id:routedIntro??null,explicit_intro:explicitIntro,kind:donation?.kind??'donation'})});
        if(!mounted.current||token!==epoch.current)return;
        Object.assign(display,mix);
        if(mix.alert_sound){
          clearTimeout(watchdog);timers.current.delete(watchdog);
          setShown(display);setPhase('intro');setNotice('Playing the donation intro in this private overlay.');
          await playPrivateIntro(player,mix.alert_sound,request.signal);
          if(!mounted.current||token!==epoch.current)return;
          watchdog=later(()=>fail('The generated speech did not start. Try playing the preview again.'),12000);
        }
      }
      player.volume=1;player.src=address;
      player.onerror=()=>fail('The generated recording could not play. Check Heart or generate speech again.');
      let ended=false;
      player.onended=()=>{
        if(!mounted.current||token!==epoch.current)return;
        ended=true;
        setCurrentTime(Number.isFinite(player.duration)?player.duration:audio.duration);setProgress(1);setNotice('Speech finished. Completing the overlay’s display time.');finish(token);
      };
      await player.play();
      if(!mounted.current||token!==epoch.current)return;
      clearTimeout(watchdog);timers.current.delete(watchdog);
      if(ended)return;
      minimumUntil.current=performance.now()+Math.max(0,seconds-(display.alert_sound?.duration??0))*1000;setShown(display);setAnalyser(node);setPhase('speaking');setNotice('Playing generated speech in this private overlay.');
      let previous=0;
      const update=(now:number)=>{
        if(!mounted.current||token!==epoch.current)return;
        if(now-previous>=33){previous=now;const duration=Number.isFinite(player.duration)&&player.duration>0?player.duration:audio.duration;setCurrentTime(player.currentTime);setProgress(duration>0?Math.max(0,Math.min(1,player.currentTime/duration)):0);}
        frame.current=requestAnimationFrame(update);
      };
      frame.current=requestAnimationFrame(update);
    }catch(failure){
      if(openingContext&&resources.current?.context!==openingContext&&openingContext.state!=='closed')void openingContext.close().catch(()=>{});
      if(failure instanceof DOMException&&failure.name==='NotAllowedError')fail('Your browser blocked preview audio. Select Play speech preview again to allow it.',true);
      else fail('Preview audio could not start. Check your browser audio output, then try again.');
    }
  }
  const display=shown??(valid?{...donation!,profile_id:null,created_at:''}:null);
  const stageWords=phase==='speaking'&&exactTiming?words:[];
  return <section className="panel sandbox-overlay-preview" aria-label="Private sandbox overlay">
    <div className="panel-header"><h2><Film size={17}/>Private overlay preview</h2><span className="tag">SANDBOX ONLY</span></div>
    <div className="panel-content">
      <p className="sandbox-overlay-privacy">This preview stays on this screen. It does not send an alert to OBS or your live queue.</p>
      <div className="sandbox-overlay-view-controls"><span id={viewHelpId}>{fullSize?'100% size. Scroll inside the canvas or use arrow keys to inspect it.':'The whole design is scaled to fit. Inspect full size to read its details.'}</span><button type="button" className="button small" disabled={!valid} aria-controls={canvasId} onClick={()=>setFullSize(value=>!value)}>{fullSize?<Minimize2 size={14}/>:<Maximize2 size={14}/>} {fullSize?'Fit preview':'Inspect full size'}</button></div>
      <div className="sandbox-overlay-viewport" id={canvasId} data-phase={phase} data-view={fullSize?'full-size':'fit'}>
        <span className="sandbox-overlay-label">{phase==='loading'?'OPENING AUDIO':running?'LOCAL PLAYBACK':'STATIC PREVIEW'}</span>
        <div className={`sandbox-overlay-fit${fullSize?' is-full-size':''}`} ref={fit} tabIndex={fullSize?0:-1} role={fullSize?'region':undefined} aria-label={fullSize?'Full-size overlay canvas':undefined} aria-describedby={fullSize?viewHelpId:undefined}>{display?<div className="sandbox-overlay-surface" style={fullSize?{width:style.width,height:style.height}:{width:'100%',height:'100%'}}><div className={`sandbox-overlay-artboard ${shown?'is-playing':'is-static'}`} style={{width:style.width,height:style.height,...(fullSize?{left:0,top:0,transform:'none'}:{transform:`translate(-50%, -50%) scale(${scale})`})}}>
          <OverlayStage key={display.id} appearance={style} donation={display} analyser={analyser} active={phase==='speaking'} progress={progress} currentTime={currentTime} words={stageWords} exiting={phase==='exiting'} artboardScale={fullSize?1:scale}/>
        </div></div>:<div className="sandbox-overlay-empty"><Film size={28}/><strong>{phase==='loading'?'Opening your generated speech…':'Your test overlay appears here'}</strong><p>{phase==='loading'?'Playback starts when the recording is ready.':'Run analysis, then play a visual preview or generate speech to hear it.'}</p></div>}</div>
        <span className="sandbox-overlay-size">{style.width} × {style.height}</span>
      </div>
      <div className="sandbox-overlay-controls">
        <button type="button" className="button" disabled={!valid||running} onClick={playVisual}><Play size={15}/>Play visual preview</button>
        {!audio&&onGenerateSpeech
          ?<button type="button" className="button primary" disabled={!valid||running||generating} onClick={onGenerateSpeech}>{generating?<LoaderCircle size={15} className="spin"/>:<Volume2 size={15}/>} {generating?'Generating speech…':'Generate preview speech'}</button>
          :<button type="button" className="button primary" disabled={!valid||!audio||!address||running} onClick={()=>void playSpeech()}>{phase==='loading'?<LoaderCircle size={15} className="spin"/>:<Volume2 size={15}/>}Play speech preview</button>}
        <button type="button" className="button" disabled={!running} onClick={stop}><Square size={15}/>Stop preview</button>
      </div>
      {!generating&&<p className="sandbox-overlay-status" role="status">{notice}</p>}
      {!audio&&<p className="sandbox-overlay-help">Visual preview tests text, timing and design. Generate speech to hear the voice and test audio-reactive motion.</p>}
      {audio&&(['words','typewriter'].includes(style.text_animation))&&<p className="sandbox-overlay-help">{exactTiming?'Word reveal uses audio-based timing for this exact overlay text.':'Word reveal follows playback progress approximately. Display text can differ from the words prepared for speech.'}</p>}
      {error&&<p className="notice error-text" role="alert">{error}</p>}
    </div>
  </section>;
}
