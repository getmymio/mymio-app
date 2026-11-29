'use client';
import { useCallback, useEffect, useRef, useState } from 'react';
import { api, mediaUrl, websocket, type Donation, type WordTiming } from './api';
import {createPlaybackReporter,mayResumePlayback,pairedPlaybackToken} from './obs-playback';
import {attemptKey,expiredAlert,playbackProgress,rememberPlayback} from './live-attempts';
import {overlayFrameReader} from './overlay-artwork';
import {useOverlayBackground} from './overlay-background-audio';

type Clip = { donation: Donation; audio_url: string|null; words?: WordTiming[]; word_timing?: 'audio'|'approximate'; duration?: number; confirmPlayback?:boolean };
type QueuedAlert = { donation: Donation; clip?: Clip; message?: string };
type DeliveryIdentity = Pick<Donation, 'id' | 'delivered_at'>;
const monitorMuteKey = 'mymio.live.monitor-muted';
export function useAlertPlayer(mode: 'source' | 'monitor' = 'source', fixedExitMs?:number) {
  const [donation, setDonation] = useState<Donation | null>(null);
  const [analyser, setAnalyser] = useState<AnalyserNode | null>(null);
  const [progress, setProgress] = useState(1);
  const [speaking, setSpeaking] = useState(false);
  const [speechClock, setSpeechClock] = useState(false);
  const [visible, setVisible] = useState(false);
  const [blocked, setBlocked] = useState(false);
  const [notice, setNotice] = useState('Preview is ready');
  const [monitorMuted, setMonitorMuted] = useState(mode === 'monitor');
  const muted = useRef(mode === 'monitor');
  const [alertsMuted, setAlertsMutedState] = useState(false);
  const alertMute = useRef(false);
  const outputGain = useRef<GainNode | null>(null);
  const clipGain = useRef<GainNode | null>(null);
  const [words, setWords] = useState<WordTiming[]>([]);
  const [currentTime, setCurrentTime] = useState(0);
  const [duration, setDuration] = useState(0);
  const [exiting,setExiting]=useState(false),[paused,setPausedState]=useState(false);
  const background=useOverlayBackground(donation?.background_sound,visible&&donation?attemptKey(donation):undefined,speaking,exiting,monitorMuted||alertsMuted,donation?.delivered_at,donation?.expires_at);
  const pausedRef=useRef(false);
  const audio = useRef<HTMLAudioElement | null>(null);
  const context = useRef<AudioContext | null>(null);
  const report = useRef<ReturnType<typeof createPlaybackReporter>>(null);
  const pending = useRef<QueuedAlert[]>([]);
  const current = useRef<Clip | null>(null);
  const phase = useRef<'sound'|'speech'>('speech');
  const visual = useRef<QueuedAlert | null>(null);
  const mounted = useRef(false);
  const epoch = useRef(0);
  const watch=useRef<ReturnType<typeof setTimeout>|undefined>(undefined),deferred=useRef(false),introSkipped=useRef(false);
  const hide = useRef<ReturnType<typeof setTimeout> | null>(null);
  const exitTimer=useRef<ReturnType<typeof setTimeout>|null>(null);
  const fixedExit=useRef(fixedExitMs);
  const visualUntil=useRef(0);
  const next = useRef<() => void>(() => {});
  const clearHide = useCallback(() => { if (hide.current) clearTimeout(hide.current);if(exitTimer.current)clearTimeout(exitTimer.current); hide.current = null;exitTimer.current=null; }, []);
  const scheduleExit=useCallback((item:Donation,deadline:number)=>{
    if(exitTimer.current)clearTimeout(exitTimer.current);
    exitTimer.current=null;
    const wait=Math.max(0,deadline-Date.now());
    const design=item.appearance;
    const exitMs=fixedExit.current??(design?.exit_animation==='none'?0:design?.exit_ms??400);
    setExiting(wait>0&&exitMs>=wait);
    if(exitMs>0&&wait>exitMs)exitTimer.current=setTimeout(()=>setExiting(true),wait-exitMs);
  },[]);
  const hold=useCallback((item:QueuedAlert,fallback:number)=>{
    clearHide();visual.current=item;
    const now=Date.now(),expires=Date.parse(item.donation.expires_at??'');
    visualUntil.current=Number.isFinite(expires)?expires:now+fallback;
    const wait=Math.max(0,visualUntil.current-now);
    scheduleExit(item.donation,visualUntil.current);
    hide.current=setTimeout(()=>{if(!mounted.current||visual.current!==item)return;visual.current=null;setExiting(false);if(pending.current.length&&!pausedRef.current)next.current();else setVisible(false);},wait);
  },[clearHide,scheduleExit]);
  useEffect(()=>{
    if(fixedExit.current===fixedExitMs)return;
    fixedExit.current=fixedExitMs;
    // A local HTML wrapper can finish its handshake after an alert is already on screen.
    if(visual.current)hold(visual.current,Math.max(0,visualUntil.current-Date.now()));
    else if(current.current){
      const expires=Date.parse(current.current.donation.expires_at??'');
      if(Number.isFinite(expires))scheduleExit(current.current.donation,expires);
    }
  },[fixedExitMs,hold,scheduleExit]);

  const showMutedClip = useCallback((clip: Clip) => {
    setSpeechClock(false); setSpeaking(false); setBlocked(false); setProgress(1); setWords([]); setDuration(0);
    setNotice('Preview audio muted for this alert');
    const seconds = (clip.duration ?? 0) + (clip.donation.alert_sound?.duration ?? 0);
    hold({donation:clip.donation, clip}, Math.max(1500, seconds * 1000));
  }, [hold]);

  const changeMonitorMute = useCallback((value: boolean) => {
    if (mode !== 'monitor') return;
    muted.current = value;
    setMonitorMuted(value);
    const ctx = context.current;
    if (ctx && outputGain.current) outputGain.current.gain.setTargetAtTime(value || alertMute.current ? 0 : 1, ctx.currentTime, 0.006);
    if (value && current.current && (blocked || ctx?.state !== 'running')) {
      const clip = current.current;
      epoch.current++;
      current.current = null;
      audio.current?.pause();
      showMutedClip(clip);
    }
    try { localStorage.setItem(monitorMuteKey, String(value)); } catch { /* Per-tab choice still applies. */ }
  }, [mode, blocked, showMutedClip]);

  const setAlertsMuted=useCallback((value:boolean)=>{
    if(alertMute.current===value)return;
    alertMute.current=value;
    const ctx=context.current;
    const gain=outputGain.current?.gain;
    if(ctx&&gain){
      gain.cancelScheduledValues(ctx.currentTime);
      gain.setValueAtTime(value||muted.current?0:1,ctx.currentTime);
    }
    background.muteNow(value||muted.current);
    const clip=current.current,player=audio.current;
    if(clip?.confirmPlayback&&clip.audio_url&&phase.current==='speech'&&player&&!player.paused&&!player.ended){
      report.current?.(clip.donation,'playing',Boolean(value||player.muted||player.volume===0),undefined,introSkipped.current);
    }
    if(mounted.current)setAlertsMutedState(value);
  },[background.muteNow]);

  const unlock = useCallback(async () => {
    if (muted.current && !current.current) return;
    if (!context.current) {
      const player = new Audio();
      player.crossOrigin = 'anonymous';
      const ctx = new AudioContext();
      const node = ctx.createAnalyser();
      const gain = ctx.createGain();
      ctx.createMediaElementSource(player).connect(gain).connect(node);
      clipGain.current = gain;
      const output = ctx.createGain();
      output.gain.value = muted.current || alertMute.current ? 0 : 1;
      node.connect(output).connect(ctx.destination);
      outputGain.current = output;
      audio.current = player; context.current = ctx;
      if (mounted.current) setAnalyser(node);
    }
    if (current.current && context.current.state === 'suspended' && mounted.current) {
      // Some browsers leave resume() pending until a user gesture instead of
      // rejecting it. Keep an explicit recovery button visible in that case.
      setBlocked(true); setNotice('Your browser needs permission to play alert audio.');
    }
    await context.current.resume();
  }, []);

  const play = useCallback(async (item: Clip, token: number, retry = false) => {
    const sound = item.donation.alert_sound?.audio_url;
    const volume = item.donation.alert_sound?.volume ?? 1;
    const soundUrl = item.donation.kind !== 'reply' && volume > 0 && sound && /^\/api\/live\/sounds\/[a-zA-Z0-9_-]+\/audio$/.test(sound) ? sound : null;
    if (!retry) {
      phase.current = soundUrl && playbackProgress(item.donation,mode)!=='intro' ? 'sound' : 'speech';
      introSkipped.current=false;
    }
    const attemptPhase = phase.current;
    clearTimeout(watch.current);
    const expires=Date.parse(item.donation.expires_at??'');
    const receipt = (state:'blocked'|'playing'|'ended'|'failed', reason?:'expired'|'stalled'|'media_error') => {
      if (!mounted.current || token !== epoch.current || !item.confirmPlayback || !item.audio_url) return;
      const player = audio.current;
      report.current?.(item.donation,state,Boolean(alertMute.current || player?.muted || player?.volume===0),reason,introSkipped.current);
    };
    let blockedTimer:ReturnType<typeof setTimeout>|undefined;
    const owns=()=>mounted.current && token===epoch.current && phase.current===attemptPhase;
    const abandon=(reason:'expired'|'stalled'=expiredAlert(item.donation)?'expired':'stalled')=>{
      if(!owns())return;
      receipt('failed',reason);rememberPlayback(item.donation,mode,'finished');
      epoch.current++;current.current=null;deferred.current=false;audio.current?.pause();
      setSpeaking(false);setBlocked(false);setProgress(1);
      setNotice(reason==='expired'?'Skipped an alert that could not start in time.':'Skipped stalled alert audio.');
      hold({donation:item.donation,message:'Audio skipped'},0);
    };
    const toSpeech=()=>{
      if(!owns())return;
      if(expiredAlert(item.donation)){abandon();return;}
      phase.current='speech';setSpeaking(false);setCurrentTime(0);setProgress(0);
      void play(item,++epoch.current,true);
    };
    const arm=(budget:number)=>{
      clearTimeout(watch.current);
      const left=Number.isFinite(expires)?Math.max(0,expires-Date.now()):budget;
      watch.current=setTimeout(()=>{
        if(!owns())return;
        if(attemptPhase==='sound' && item.audio_url && !expiredAlert(item.donation)){introSkipped.current=true;toSpeech();}
        else abandon();
      },Math.min(budget,left));
    };
    if(expiredAlert(item.donation)){abandon();return;}
    arm(attemptPhase==='sound' ? 2500 : 12000);
    try {
      const unlocking = unlock();
      if(context.current?.state==='suspended')arm(60000);
      if (report.current && item.confirmPlayback && context.current?.state === 'suspended') {
        blockedTimer = setTimeout(()=>{if(context.current?.state==='suspended')receipt('blocked');}, 600);
      }
      await unlocking;
      if (!mounted.current || token !== epoch.current) return;
      if(expiredAlert(item.donation)){abandon();return;}
      if(pausedRef.current){deferred.current=true;setSpeaking(false);setBlocked(false);setNotice('Audio is waiting for the queue to resume.');arm(60000);return;}
      deferred.current=false;
      arm(attemptPhase==='sound'?2500:12000);
      const player = audio.current!;
      const source = attemptPhase === 'sound' ? soundUrl : item.audio_url;
      if (!source) throw new Error('Alert audio is unavailable.');
      if(clipGain.current)clipGain.current.gain.value=attemptPhase==='sound'?Math.min(1,volume):1;
      const url = mediaUrl(source);
      // A suspended AudioContext can wait for the recovery click before the
      // first attempt has assigned a URL. Retry the intended phase explicitly.
      if (!retry || player.getAttribute('src') !== url) player.src = url;
      const finish = (failed = false) => {
        if (!mounted.current || token !== epoch.current) return;
        clearTimeout(watch.current);rememberPlayback(item.donation,mode,'finished');
        if (phase.current === 'speech') receipt(failed ? 'failed' : 'ended',failed?'media_error':undefined);
        epoch.current++;
        current.current = null;
        setSpeaking(false); setBlocked(false); setProgress(1);
        setCurrentTime(Number.isFinite(player.duration) ? player.duration : 0);
        setNotice(failed ? 'This alert’s audio could not play. Check Heart and the audio file.' : 'Alert finished');
        if(Number.isFinite(Date.parse(item.donation.expires_at??'')))hold({donation:item.donation,message:failed?'Audio unavailable':'Alert finished'},0);
        else if (pending.current.length&&!pausedRef.current) next.current();
        else hold({donation:item.donation,message:'Alert finished'},1500);
      };
      player.ontimeupdate = () => {
        if (mounted.current && token === epoch.current && phase.current==='speech') { setCurrentTime(player.currentTime);setDuration(Number.isFinite(player.duration)?player.duration:0);setProgress(Number.isFinite(player.duration) && player.duration > 0 ? player.currentTime / player.duration : 0); }
      };
      const continueToSpeech=()=>{
        if(!mounted.current||token!==epoch.current)return;
        if(!item.audio_url){finish();return;}
        toSpeech();
      };
      player.onended = () => phase.current==='sound'?continueToSpeech():finish();
      player.onerror = () => {if(phase.current==='sound'){introSkipped.current=true;continueToSpeech();}else finish(true);};
      let started=false;
      player.onplaying = () => {
        if(!owns())return;
        started=true;
        clearTimeout(watch.current);
        rememberPlayback(item.donation,mode,attemptPhase==='sound'?'intro':'speech');
        if(attemptPhase==='sound')arm(Math.min(10,item.donation.alert_sound?.duration||10)*1000+500);
        else {
          receipt('playing');
          // Some suspended output devices leave the element "playing" without
          // another media event. Keep long, advancing speech and release a frozen one.
          let position = player.currentTime;
          const checkClock = () => {
            if (!owns()) return;
            if (player.currentTime <= position + .01) { abandon('stalled'); return; }
            position = player.currentTime;
            watch.current = setTimeout(checkClock, 12000);
          };
          watch.current = setTimeout(checkClock, 12000);
        }
      };
      player.onwaiting=player.onstalled=()=>{
        // Network events can fire while already buffered speech keeps playing.
        // Once it starts, its media clock owns the watchdog through the final word.
        if(owns()&&(!started||attemptPhase==='sound'))arm(attemptPhase==='sound'?2500:12000);
      };
      player.onvolumechange = () => {
        if (started && phase.current === 'speech' && !player.paused && !player.ended) receipt('playing');
      };
      await player.play();
      if (mounted.current && token === epoch.current && phase.current===attemptPhase) { setSpeaking(phase.current==='speech'); setBlocked(false); setNotice(phase.current==='sound'?'Playing alert sound':'Playing generated voice'); }
    } catch (error) {
      if (!mounted.current || token !== epoch.current || phase.current!==attemptPhase) return;
      setSpeaking(false);
      if (error instanceof DOMException && error.name === 'NotAllowedError') {
        arm(60000);
        receipt('blocked');
        setBlocked(true); setProgress(0); setNotice('Your browser needs permission to play alert audio.');
      } else if(phase.current==='sound'&&item.audio_url&&audio.current){
        introSkipped.current=true;toSpeech();
      } else {
        clearTimeout(watch.current);rememberPlayback(item.donation,mode,'finished');
        receipt('failed','media_error');
        epoch.current++; current.current = null; setBlocked(false); setProgress(1);
        setNotice('This alert’s audio could not play. Check Heart and try again.');
        if (pending.current.length&&!pausedRef.current&&!item.donation.expires_at) next.current();
        else hold({donation:item.donation,message:'Audio unavailable'},5000);
      }
    } finally {clearTimeout(blockedTimer);}
  }, [unlock,hold,mode]);

  next.current = () => {
    if (!mounted.current || pausedRef.current || current.current || visual.current || !pending.current.length) return;
    while(pending.current.length && expiredAlert(pending.current[0].donation)){
      const stale=pending.current.shift()!;
      if(stale.clip?.confirmPlayback&&stale.clip.audio_url)report.current?.(stale.donation,'failed',false,'expired');
      rememberPlayback(stale.donation,mode,'finished');
    }
    if(!pending.current.length){setVisible(false);return;}
    const item = pending.current.shift()!;
    clearHide();
    setDonation(item.donation); setVisible(true);setExiting(false); setCurrentTime(0);
    if (item.clip) {
      if (muted.current) {
        // Keep incoming alerts visual-only even when an earlier audition
        // left the dashboard's audio context running.
        showMutedClip(item.clip);
        return;
      }
      if(!item.clip.audio_url&&!item.donation.alert_sound&&item.donation.background_sound){
        setSpeechClock(false);setSpeaking(false);setBlocked(false);setWords([]);setDuration(0);setProgress(1);
        setNotice('Playing the overlay soundtrack');hold(item,(item.donation.display_seconds??8)*1000);return;
      }
      current.current = item.clip;
      // A fixed visual may take longer to leave than the tier's reserved exit.
      // Let it animate over the last words while the voice keeps its media clock.
      const expires=Date.parse(item.donation.expires_at??'');
      if(fixedExit.current!==undefined&&Number.isFinite(expires))scheduleExit(item.donation,expires);
      setSpeechClock(Boolean(item.clip.audio_url));
      setProgress(0); setWords(item.clip.word_timing==='approximate'?[]:item.clip.words ?? []); setDuration(item.clip.duration ?? 0);
      setNotice(item.donation.alert_sound && item.donation.kind !== 'reply' ? 'Loading alert sound…' : 'Loading generated voice…');
      void play(item.clip, ++epoch.current);
    } else {
      setSpeechClock(false);
      setProgress(1); setWords([]); setDuration(0);
      setNotice(item.message ?? 'Alert received');
      hold(item,item.message?5000:10000);
    }
  };
  const enqueue = useCallback((item: Clip) => {
    if (!mounted.current) return;
    const key=attemptKey(item.donation);
    if (current.current && attemptKey(current.current.donation)===key) return;
    if (visual.current && attemptKey(visual.current.donation)===key) {
      clearHide(); visual.current = null;
      pending.current.unshift({ donation: item.donation, clip: item });
    } else {
      const queued = pending.current.find(alert => attemptKey(alert.donation)===key);
      if (queued) queued.clip = item;
      else {
        if (pending.current.length >= 50) { setNotice('The alert queue is full. This alert was skipped.'); return; }
        pending.current.push({ donation: item.donation, clip: item });
      }
    }
    next.current();
  }, [clearHide]);
  const showVisual = useCallback((item: Donation) => {
    const key=attemptKey(item);
    if (!mounted.current || current.current&&attemptKey(current.current.donation)===key || visual.current&&attemptKey(visual.current.donation)===key || pending.current.some(alert => attemptKey(alert.donation)===key)) return;
    if (pending.current.length >= 50) { setNotice('The alert queue is full. This alert was skipped.'); return; }
    pending.current.push({ donation: item }); next.current();
  }, []);
  const fail = useCallback((id: string, message: string) => {
    if (!mounted.current) return;
    const queued = pending.current.find(alert => alert.donation.id === id);
    if (queued) { queued.message = message; return; }
    if (visual.current?.donation.id === id) {
      const item = visual.current;
      item.message = message; setNotice(message);hold(item,5000);
    } else if (current.current?.donation.id === id || (!current.current && !visual.current)) setNotice(message);
  }, [hold]);
  const skipAlert=useCallback((target:DeliveryIdentity,announce=true)=>{
    if(!mounted.current)return;
    const matches=(donation:Donation)=>donation.id===target.id&&donation.delivered_at===target.delivered_at;
    pending.current=pending.current.filter(item=>!matches(item.donation));
    const clip=current.current, frame=visual.current;
    const stopVoice=clip&&matches(clip.donation),stopVisual=frame&&matches(frame.donation);
    if(!stopVoice&&!stopVisual)return;
    if(stopVoice){
      rememberPlayback(clip.donation,mode,'finished');
      epoch.current++;
      clearTimeout(watch.current);
      deferred.current=false;
      current.current=null;
      audio.current?.pause();
    }
    if(stopVisual){
      rememberPlayback(frame.donation,mode,'finished');
      visual.current=null;
    }
    background.muteNow(true);
    clearHide();
    setVisible(false);setDonation(null);setSpeaking(false);setSpeechClock(false);
    setExiting(false);setBlocked(false);setProgress(1);setWords([]);setCurrentTime(0);setDuration(0);
    if(announce)setNotice('Alert skipped');
    next.current();
  },[background.muteNow,clearHide,mode]);
  const syncDelivery=useCallback((active:DeliveryIdentity|null)=>{
    const known=[...pending.current.map(item=>item.donation),current.current?.donation,visual.current?.donation];
    for(const item of known){
      if(item?.delivered_at&&(item.id!==active?.id||item.delivered_at!==active?.delivered_at))skipAlert(item,false);
    }
  },[skipAlert]);
  const setPaused=useCallback((value:boolean)=>{
    pausedRef.current=value;if(mounted.current)setPausedState(value);
    if(!value){if(deferred.current && current.current){deferred.current=false;void play(current.current,++epoch.current,true);}else next.current();}
  },[play]);
  const resume = useCallback(() => {
    if(pausedRef.current)return;
    background.resume();
    if(background.blocked&&!blocked)return;
    if (current.current) { setProgress(0); void play(current.current, ++epoch.current, true); }
    else { void unlock(); next.current(); }
  }, [play, unlock,background.resume,background.blocked,blocked]);

  useEffect(() => {
    if (!speaking) return;
    let frame = 0, previous = -Infinity;
    const update = (now: number) => {
      const player = audio.current;
      if (player && now - previous >= 1000 / 30) {
        previous = now;
        // Read the media clock, so word boundaries follow actual playback
        // rather than the browser's relatively sparse timeupdate events.
        setCurrentTime(player.currentTime);
        setDuration(Number.isFinite(player.duration) ? player.duration : 0);
        setProgress(Number.isFinite(player.duration) && player.duration > 0 ? player.currentTime / player.duration : 0);
      }
      frame = requestAnimationFrame(update);
    };
    frame = requestAnimationFrame(update);
    return () => cancelAnimationFrame(frame);
  }, [speaking]);

  useEffect(() => {
    mounted.current = true;
    report.current = mode === 'source' ? createPlaybackReporter() : null;
    const reportInterrupted = () => {
      const clip=current.current;
      if(clip?.confirmPlayback && clip.audio_url && playbackProgress(clip.donation,mode)==='speech') {
        const player=audio.current;
        report.current?.(clip.donation,'failed',Boolean(alertMute.current || player?.muted || player?.volume===0),'interrupted',introSkipped.current);
      }
    };
    window.addEventListener('pagehide',reportInterrupted);
    if (mode === 'monitor') {
      try { muted.current = localStorage.getItem(monitorMuteKey) !== 'false'; } catch { /* Use the session default. */ }
      setMonitorMuted(muted.current);
    }
    return () => {
      window.removeEventListener('pagehide',reportInterrupted);
      reportInterrupted();
      mounted.current = false; epoch.current++; clearTimeout(watch.current);clearHide(); pending.current = []; current.current = null; visual.current = null;
      report.current = null;
      if (audio.current) { audio.current.onwaiting = audio.current.onstalled = audio.current.onplaying = audio.current.onvolumechange = null; audio.current.onended = null; audio.current.onerror = null; audio.current.ontimeupdate = null; audio.current.pause(); audio.current.removeAttribute('src'); audio.current.load(); }
      void context.current?.close(); audio.current = null; context.current = null; outputGain.current = null; clipGain.current=null;
    };
  }, [clearHide, mode]);
  return { donation, analyser, progress, speaking, speechClock, visible, blocked:(!alertsMuted&&blocked)||background.blocked, notice, words, currentTime, duration,exiting,paused,setPaused,setAlertsMuted,skipAlert,syncDelivery, monitorMuted,changeMonitorMute, appearance: donation?.appearance ?? null, enqueue, showVisual, fail, resume, unlock };
}

type EventHandlers = {
  onDonation: (donation: Donation) => void;
  onAudio: (clip: Clip) => void;
  onError: (id: string, message: string) => void;
  onAppearance: (appearance: unknown) => void;
  onQueueState?: (state:{paused:boolean;muted:boolean})=>void;
  onSkip?: (target:DeliveryIdentity)=>void;
  onDeliverySync?: (active:DeliveryIdentity|null)=>void;
  onDefaultVoice?: (profileId: string | null) => void;
};
export function useLiveEvents(handlers: EventHandlers,mode:'source'|'monitor'='source') {
  const latest = useRef(handlers); latest.current = handlers;
  const [connected, setConnected] = useState(false);
  useEffect(() => {
    let stopped = false, attempt = 0;
    let socket: WebSocket | null = null;
    let retry: ReturnType<typeof setTimeout> | null = null;
    let heartbeat: ReturnType<typeof setTimeout> | undefined;
    let appearanceRequest: AbortController | null = null;
    let manualPaused = false, scenePaused = false, muted = false;
    const publishQueue = () => latest.current.onQueueState?.({paused: manualPaused || scenePaused, muted});
    const waiting = new Map<string, Donation>();
    const consumed = new Set<string>();
    function consume(key:string){
      if(consumed.size>=200)consumed.delete(consumed.values().next().value!);
      consumed.add(key);
    }
    function admit(donation:Donation,restoreSilentVisual=false){
      const previous=playbackProgress(donation,mode);
      const key=attemptKey(donation);
      if(expiredAlert(donation)||consumed.has(key)||(!restoreSilentVisual&&(previous==='speech'||previous==='finished')))return false;
      consume(key);return true;
    }
    function scheduleReconnect(){
      if (stopped) return;
      setConnected(false);
      retry = setTimeout(connect, Math.min(15000, 1000 * 2 ** attempt++));
    }
    function connect() {
      if (stopped) return;
      let liveAppearance = false, livePause = false;
      const readFrame=overlayFrameReader();
      try { socket = new WebSocket(websocket('/ws/events?delivery=2&art=1')); }
      catch { scheduleReconnect(); return; }
      const connection=socket;
      function disconnect(){
        if (stopped || connection!==socket) return;
        socket=null;
        clearTimeout(heartbeat);
        appearanceRequest?.abort();
        connection.onclose=connection.onerror=connection.onopen=connection.onmessage=null;
        connection.close();
        scheduleReconnect();
      }
      // Both protocol versions send an idle ping every 20 seconds. OBS can
      // retain an open socket after sleep without receiving a close event.
      function expectHeartbeat(){
        clearTimeout(heartbeat);
        heartbeat=setTimeout(disconnect,45000);
      }
      expectHeartbeat();
      let readingBase=false;
      function loadBaseAppearance(){
        if(readingBase||liveAppearance||!appearanceRequest)return;
        const {signal}=appearanceRequest;
        readingBase=true;
        api('/api/live/appearance',{signal}).then(value=>{
          if(!signal.aborted&&!liveAppearance){
            liveAppearance=true;
            latest.current.onAppearance(value);
          }
        }).catch(()=>{}).finally(()=>{readingBase=false;});
      }
      const inspecting=new Set<string>();
      async function receiveDelivery(frame:{donation:Donation;outcome:{type:string;id:string;audio_url:string|null;duration?:number;words?:WordTiming[];word_timing?:Clip['word_timing'];playback_confirmation?:boolean;message?:string}},recover:boolean){
        const item=frame?.donation,outcome=frame?.outcome;
        if(!item?.id||!item.delivered_at||outcome?.id!==item.id||expiredAlert(item))return;
        const key=attemptKey(item);
        if(inspecting.has(key)||consumed.has(key))return;
        const token=recover && outcome.playback_confirmation ? pairedPlaybackToken() : null;
        if(token){
          inspecting.add(key);
          try{
            const play=await mayResumePlayback(item,token,appearanceRequest?.signal);
            if(stopped||connection!==socket||connection.readyState!==WebSocket.OPEN||play===null)return;
            if(!play){rememberPlayback(item,mode,'finished');return;}
          }catch{return;}finally{inspecting.delete(key);}
        }
        // OBS may unload a hidden scene. A still-current visual-only alert can be
        // redrawn on reload without repeating media or reserving a new queue slot.
        const restoreSilentVisual=recover&&outcome.type==='donation_error'&&!item.alert_sound&&!item.background_sound;
        if(stopped||connection!==socket||connection.readyState!==WebSocket.OPEN||!admit(item,restoreSilentVisual))return;
        if(!item.appearance)loadBaseAppearance();
        latest.current.onDonation(item);
        if(outcome.type==='donation_audio'){
          latest.current.onAudio({donation:item,audio_url:outcome.audio_url,duration:outcome.duration,words:outcome.words,word_timing:outcome.word_timing,confirmPlayback:outcome.playback_confirmation===true});
        }else if(outcome.type==='donation_error'){
          rememberPlayback(item,mode,'finished');latest.current.onError(item.id,outcome.message??'Visual alert');
        }
      }
      socket.onopen = () => {
        if (stopped || connection!==socket) return;
        expectHeartbeat(); setConnected(true);
        appearanceRequest?.abort(); appearanceRequest = new AbortController();
        // The editor needs the base design immediately. Current on-air alerts
        // deliver their own design, which can include several large images.
        if(mode==='monitor')loadBaseAppearance();
      };
      socket.onerror = socket.onclose = disconnect;
      socket.onmessage = event => {
        if (stopped || connection!==socket) return;
        try {
          const data = readFrame(event.data);
          if(typeof data?.type !== 'string')return;
          attempt=0;expectHeartbeat();
          if (data.type === 'connected') {
            if(data.version===1)loadBaseAppearance();
            scenePaused = data.scene_paused === true;
            muted=data.queue_muted===true;
            if(data.version===2&&typeof data.queue_muted==='boolean')latest.current.onDeliverySync?.(data.active_delivery?.donation??null);
            if (typeof data.queue_paused === 'boolean') {
              manualPaused = data.queue_paused;
              publishQueue();
            } else if (appearanceRequest) {
              // Older Hearts send only the protocol version on connection.
              const {signal} = appearanceRequest;
              api<{paused:boolean}>('/api/live/queue/settings', { signal }).then(value => {
                if (!signal.aborted && !livePause && typeof value.paused === 'boolean') {
                  manualPaused = value.paused;
                  publishQueue();
                }
              }).catch(() => {});
            }
            if(data.active_delivery)void receiveDelivery(data.active_delivery,true);
          }
          if(data.type==='live_delivery')void receiveDelivery(data,false);
          if (data.type === 'appearance') {
            liveAppearance = true;
            latest.current.onAppearance(data.appearance);
          }
          if (data.type === 'queue_status' && typeof data.paused === 'boolean') {
            livePause = true;
            manualPaused = data.paused;
            if(typeof data.muted==='boolean')muted=data.muted;
            publishQueue();
          }
          if(data.type==='alert_skipped'&&typeof data.id==='string'&&typeof data.delivered_at==='string'){
            const target={id:data.id,delivered_at:data.delivered_at};
            consume(target.id+'/'+target.delivered_at);
            if(waiting.get(target.id)?.delivered_at===target.delivered_at)waiting.delete(target.id);
            latest.current.onSkip?.(target);
          }
          if (data.type === 'live_rules_changed' && (typeof data.profile_id === 'string' || data.profile_id === null)) {
            latest.current.onDefaultVoice?.(data.profile_id);
          }
          if (data.type === 'scene_policy' && typeof data.paused === 'boolean') {
            scenePaused = data.paused;
            publishQueue();
          }
          if (data.type === 'donation') {
            const previous=playbackProgress(data.donation,mode);
            if (expiredAlert(data.donation)||previous==='speech'||previous==='finished'||consumed.has(attemptKey(data.donation))) return;
            if(!data.donation.appearance)loadBaseAppearance();
            if (waiting.size >= 100) waiting.delete(waiting.keys().next().value!);
            waiting.set(data.donation.id, data.donation); latest.current.onDonation(data.donation);
          }
          if (data.type === 'donation_audio') {
            const donation = waiting.get(data.id); waiting.delete(data.id);
            if (donation && admit(donation)) {
              latest.current.onAudio({ donation:{...donation,...Object.fromEntries(['display_seconds','cooldown_seconds','delivered_at','expires_at','next_at'].filter(key=>data[key]!==undefined).map(key=>[key,data[key]]))}, audio_url: data.audio_url, words: data.words, word_timing: data.word_timing, duration: data.duration, confirmPlayback:data.playback_confirmation===true });
            }
          }
          if (data.type === 'donation_error') { waiting.delete(data.id); latest.current.onError(data.id, data.message); }
        } catch { /* Ignore malformed events; reconnecting remains independent. */ }
      };
    }
    connect();
    return () => { stopped = true; if (retry) clearTimeout(retry); clearTimeout(heartbeat); appearanceRequest?.abort(); socket?.close(); waiting.clear(); };
  }, [mode]);
  return connected;
}
