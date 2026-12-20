'use client';
import {overlayEntryOptions,overlayExitOptions,overlayTextOptions,validMotionFields} from '@/lib/overlay-options';
import {AdvancedViewNotice} from './interface-mode';
import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type ReactNode } from 'react';
import Link from '@/components/app-link';
import { Check, Headphones, Layers3, LayoutTemplate, Plus, Radio, SlidersHorizontal, Sparkles, Trash2, Undo2, Upload, Volume2, VolumeX, X } from 'lucide-react';
import { API, api, type AlertSound, type Appearance, type Donation, type WordTiming } from '@/lib/api';
import { useStreamer } from '@/lib/streamer-context';
import { defaultAppearance as defaults } from '@/lib/streamer-defaults';
import { OverlaySource } from './overlay-source';
import {OverlayDesignLibrary, OverlayTemplateThumbnail} from './overlay-design-library';
import {overlayPresetNameTaken, overlayTemplates} from '@/lib/overlay-templates';
import {OverlayBlocksEditor} from './overlay-blocks-editor';
import {OverlayAudioEditor} from './overlay-audio-editor';
import {ChatDialog} from './chat-dialog';
import { OverlayBlocks } from './overlay-blocks';
import { validOverlayBlocks, type OverlayBlock } from '@/lib/overlay-blocks';
import { useHeart } from './workspace';
import { GreenroomOverlaySource } from './greenroom-overlay-source';
import { useAlertPlayer, useLiveEvents } from '@/lib/live-player';
import {OverlayAvatarPicker,builtInAvatarPatch} from './overlay-avatar-picker';
import {TalkingHead,TalkingHeadEditor} from './talking-head';
import { Visualizer, useReducedMotion } from './visualizer';
import {LiveSpeakingStyles} from './live-speaking-styles';
import {StreamerCurrentMood} from './streamer-current-mood';
import {FISH_DRAMA3_CHECKPOINT} from '@/lib/voice-checkpoint';
import {AlertSounds} from './alert-sounds';
import {GoalOverlay} from './goal-overlay';
import {OverlayPrompt} from './overlay-prompt';
import {readGoalDesign,type GoalDesign} from '@/lib/overlay-description';
import {StreamStatOverlay,type StreamStat} from './stream-stat-overlay';
import { prepareAvatarAsset } from './avatar-assets';
import { EmoteText } from './emote-text';
import { tokenizeEmotes, type EmotePart } from '@/lib/emotes';
import './workflow-next-steps.css';
import './overlay-starters.css';
export type { Appearance } from '@/lib/api';

const typography = [{ id: 'neon', name: 'Neon cyber glow' }, { id: 'comic', name: 'Comic pop' }, { id: 'kinetic', name: 'Kinetic reveal' }, { id: 'matrix', name: 'Glitch matrix' }];
const fonts = { sans: 'Arial, Helvetica, sans-serif', serif: 'Georgia, Times New Roman, serif', mono: 'Consolas, Menlo, monospace' };
const graphemes = new Intl.Segmenter('en', { granularity: 'grapheme' });
const quietLevels = { amplitude: 0, velocity: 0, bands: Array<number>(8).fill(0) };
const normalize = (appearance: Appearance): Required<Appearance> => ({ ...defaults, ...appearance });
const starterTemplateIds=['shiba-mail','night-frequency','reading-ribbon'];
const starterTemplates=starterTemplateIds.flatMap(id=>overlayTemplates.filter(template=>template.id===id));
const emptyTimings:WordTiming[]=[];
const blockPreviewDonation:Donation={id:'blocks-preview',user:'Nova',amount:15,currency:'GBP',profile_id:null,created_at:'2026-01-01T20:45:00Z',text:'Thank you for the stream!'};
const blockPreviewReply:Donation={...blockPreviewDonation,id:'blocks-reply-preview',kind:'reply',amount:0,text:'Thanks, Nova. That was a close round!'};
type PreviewContent='live'|'donation'|'reply';
const alignmentToken=(value:string)=>value.normalize('NFC').toLowerCase().replace(/^\p{P}+|\p{P}+$/gu,'')||value;
const usableWordTimings = (tokens:string[], timings: WordTiming[]) => timings.length > 0 && timings.length === tokens.length
  && timings.every((word, index) => typeof word?.word==='string' && alignmentToken(word.word)===alignmentToken(tokens[index])
    && Number.isFinite(word.start) && Number.isFinite(word.end) && word.start >= 0 && word.end >= word.start && (!index || word.start >= timings[index - 1].start));
function startedWords(timings:WordTiming[],time:number){
  let low=0,high=timings.length;
  while(low<high){
    const middle=Math.floor((low+high)/2);
    if(timings[middle].start<=time)low=middle+1;
    else high=middle;
  }
  return low;
}
const money = (donation: Donation) => {
  try { return new Intl.NumberFormat('en-GB', { style: 'currency', currency: donation.currency ?? 'GBP' }).format(donation.amount); }
  catch { return `${donation.amount.toFixed(2)} ${donation.currency ?? 'GBP'}`; }
};

function readWrapperDesign(value: unknown): Appearance | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const design = { ...defaults, ...value as Partial<Appearance> };
  if (!validOverlayBlocks(design)) return null;
  const range = (number: unknown, min: number, max: number, integer = false) => typeof number === 'number' && Number.isFinite(number) && number >= min && number <= max && (!integer || Number.isInteger(number));
  if (!range(design.width, 240, 1920, true) || !range(design.height, 240, 1080, true) || !range(design.font_size, 12, 96, true)
    || !range(design.position_x, 0, 100) || !range(design.position_y, 0, 100) || !range(design.background_opacity, 0, 1) || !range(design.background_image_opacity, 0, 1) || !range(design.border_radius, 0, 64, true)) return null;
  // Older saved designs can name a retired portrait. Avatar already provides the same
  // built-in fallback on the direct source and still renders any supplied custom poses.
  if (typeof design.avatar!=='string'||!design.avatar.length||[...design.avatar].length>80 || !['bars', 'circle', 'waveform', 'avatar'].includes(design.visualizer)
    || !['neon', 'comic', 'kinetic', 'matrix'].includes(design.typography) || !['left', 'center', 'right'].includes(design.align)
    || !['sans', 'serif', 'mono'].includes(design.font_family) || !['system', 'reduced', 'full'].includes(design.motion)) return null;
  if (!validMotionFields(design)||!range(design.enter_ms,0,3000,true)||!range(design.exit_ms,0,3000,true))return null;
  if (!['solid','gradient','grid','dots'].includes(design.background_style) || !['cover','contain'].includes(design.background_fit) || !['none','solid','glow','double'].includes(design.border_style)) return null;
  if (![design.accent, design.background_color].every(color => typeof color === 'string' && /^#[0-9a-f]{6}$/i.test(color))) return null;
  if (!Array.isArray(design.custom_assets) || design.custom_assets.length > 4) return null;
  for (const asset of [...design.custom_assets, ...[design.background_asset,design.sticker_asset].filter(asset=>asset!==null)]) {
    if (typeof asset !== 'string' || asset.length > 1_400_000 || !/^data:image\/(png|jpeg|webp|gif);base64,[A-Za-z0-9+/]+={0,2}$/.test(asset)) return null;
    try {
      const decoded = atob(asset.slice(asset.indexOf(',') + 1));
      const gif = (decoded.startsWith('GIF87a') || decoded.startsWith('GIF89a')) && decoded.length >= 10 && (decoded.charCodeAt(6) | decoded.charCodeAt(7) << 8) > 0 && (decoded.charCodeAt(6) | decoded.charCodeAt(7) << 8) <= 1024 && (decoded.charCodeAt(8) | decoded.charCodeAt(9) << 8) > 0 && (decoded.charCodeAt(8) | decoded.charCodeAt(9) << 8) <= 1024;
      if (decoded.length > 1_048_576 || !(decoded.startsWith('\x89PNG\r\n\x1a\n') || decoded.startsWith('\xff\xd8\xff') || (decoded.startsWith('RIFF') && decoded.slice(8, 12) === 'WEBP') || gif)) return null;
    } catch { return null; }
  }
  return design;
}

type CaptionToken={word:string;offset:number;characters:string[]|null;emoteParts?:EmotePart[]};
const CaptionWord=memo(function CaptionWord({token,index,visible,highlighted,typed,typography,reduced}:{
  token:CaptionToken;index:number;visible:boolean;highlighted:boolean;typed:number;typography:string;reduced:boolean;
}){
  const {word,offset,characters,emoteParts}=token;
  return <span className="overlay-word" aria-hidden="true" data-text={word} data-revealed={visible} data-highlighted={highlighted||undefined}
    style={{opacity:visible?1:0,'--word-phase':Math.sin(index*.8+1)} as CSSProperties}>
    {emoteParts?<span style={{opacity:typed>0?1:0}}><EmoteText text={word} parts={emoteParts} reducedMotion={reduced}/></span>:characters?characters.map((character,i)=>
      <span key={i} className={typography==='neon'?'neon-character':'typed-character'} data-typed={i<typed}
        style={typography==='neon'?{'--char-band':`var(--band-${(offset+i)%8}, 0)`} as CSSProperties:undefined}>{character}</span>):word}{' '}
  </span>;
});

export function OverlayStage({ appearance: value, donation, analyser, progress = 1, active = false, speechClock = false, words: timings = emptyTimings, currentTime = 0,exiting=false,artboardScale,onEditBlock }: {
  appearance: Appearance; donation: Donation | null; analyser?: AnalyserNode | null; progress?: number; active?: boolean; speechClock?:boolean; words?: WordTiming[]; currentTime?: number;exiting?:boolean;artboardScale?:number;
  onEditBlock?:(block:OverlayBlock)=>void;
}) {
  const appearance = normalize(value), reduced = useReducedMotion(appearance.motion);
  const amount=useMemo(()=>donation?money(donation):'a little kindness',[donation]);
  const [levels, setLevels] = useState(quietLevels);
  const caption=useRef<HTMLParagraphElement>(null);
  const showVisual=appearance.block_order.includes('visual'), showMessage=appearance.block_order.includes('message');
  const needsAmplitude = (showVisual && appearance.visualizer === 'avatar') || (showMessage && !reduced && (appearance.typography === 'comic' || appearance.typography === 'matrix'));
  const needsBands = showMessage && !reduced && appearance.typography === 'neon';
  const [visualProgress,setVisualProgress]=useState(()=>donation?.delivered_at?0:1);
  const visualClock=Boolean(showMessage&&!speechClock&&donation?.delivered_at&&donation.display_seconds&&Number.isFinite(Date.parse(donation.delivered_at)));
  useEffect(()=>{
    if(active||!visualClock){setVisualProgress(1);return;}
    let frame=0,previous=0;
    const start=Date.parse(donation!.delivered_at!),displayMs=donation!.display_seconds!*1000;
    const overflow=caption.current && caption.current.scrollHeight>caption.current.clientHeight+1;
    const span=Math.max(300,overflow?displayMs:Math.min(4000,displayMs*.6));
    const update=(now:number)=>{
      const fraction=Math.max(0,Math.min(1,(Date.now()-start)/span));
      if(fraction===1||now-previous>=33){setVisualProgress(fraction);previous=now;}
      if(fraction<1)frame=requestAnimationFrame(update);
    };
    frame=requestAnimationFrame(update);
    return ()=>cancelAnimationFrame(frame);
  },[active,visualClock,donation?.id,donation?.delivered_at,donation?.display_seconds]);
  useEffect(() => {
    if (!analyser || !active || (!needsAmplitude && !needsBands)) { setLevels(quietLevels); return; }
    let frame = 0, previousTime = 0, previousAmplitude = 0;
    const wave = new Uint8Array(analyser.fftSize), frequency = new Uint8Array(analyser.frequencyBinCount);
    const draw = (time: number) => {
      if (time - previousTime >= (reduced ? 160 : 33)) {
        let power = 0;
        if (needsAmplitude) {
          analyser.getByteTimeDomainData(wave);
          for (const sample of wave) power += ((sample - 128) / 128) ** 2;
        }
        const amplitude = Math.min(1, Math.sqrt(power / wave.length) * 4);
        const velocity = (amplitude - previousAmplitude) * Math.min(2, 33 / Math.max(1, time - previousTime));
        if (needsBands) analyser.getByteFrequencyData(frequency);
        const bands = needsBands ? Array.from({ length: 8 }, (_, index) => {
          const first = Math.floor(frequency.length * (index / 8) ** 2), last = Math.max(first + 1, Math.floor(frequency.length * ((index + 1) / 8) ** 2));
          let sum = 0; for (let bin = first; bin < last; bin++) sum += frequency[bin];
          return sum / (last - first) / 255;
        }) : quietLevels.bands;
        setLevels({ amplitude, velocity, bands }); previousTime = time; previousAmplitude = amplitude;
      }
      frame = requestAnimationFrame(draw);
    };
    frame = requestAnimationFrame(draw); return () => cancelAnimationFrame(frame);
  }, [analyser, active, reduced, needsAmplitude, needsBands]);
  const message = showMessage ? donation?.text ?? 'A little love for your next big idea.' : '';
  const emotes = donation?.emotes;
  const renderCharacters = appearance.typography === 'neon' || appearance.text_animation === 'typewriter';
  const {words, length} = useMemo(() => {
    const matches = emotes?.length ? tokenizeEmotes(message, emotes).filter(part=>part.emote) : [];
    let offset = 0, nextMatch = 0;
    const words = Array.from(message.matchAll(/\S+/gu), ({0:word,index:start}) => {
      const characters = renderCharacters ? Array.from(graphemes.segment(word), part => part.segment) : null;
      const token:CaptionToken = {word, offset, characters};
      const end = start + word.length;
      if (nextMatch < matches.length && matches[nextMatch].start < end) {
        const parts:EmotePart[] = [];
        let cursor = start;
        while (nextMatch < matches.length && matches[nextMatch].start < end) {
          const part = matches[nextMatch++];
          if (cursor < part.start) parts.push({text:message.slice(cursor,part.start),start:cursor});
          parts.push(part);
          cursor = part.start + part.text.length;
        }
        if (cursor < end) parts.push({text:message.slice(cursor,end),start:cursor});
        token.emoteParts = parts;
      }
      offset += (characters?.length ?? word.length) + 1;
      return token;
    });
    return {words, length: Math.max(0, offset - 1)};
  }, [message, renderCharacters, emotes]);
  const aligned = useMemo(() => usableWordTimings(words.map(token=>token.word), timings), [words, timings]);
  const textProgress=active||speechClock?progress:visualProgress,animateText=active||speechClock||visualClock;
  const waitingForSpeech = speechClock && !active && progress === 0;
  const revealed = waitingForSpeech ? 0 : aligned&&active ? startedWords(timings,currentTime) : Math.floor(Math.max(0, Math.min(1, textProgress)) * words.length) + 1;
  const cursor=Math.max(0,Math.min(words.length-1,revealed-1));
  useLayoutEffect(()=>{
    const box=caption.current;
    if(!box)return;
    if(!animateText||waitingForSpeech){box.scrollTop=0;return;}
    const word=box.children[cursor] as HTMLElement|undefined;
    if(word && (word.offsetTop<box.scrollTop || word.offsetTop+word.offsetHeight>box.scrollTop+box.clientHeight))box.scrollTop=word.offsetTop;
  },[cursor,animateText,waitingForSpeech,appearance.font_size,appearance.width,appearance.height,appearance.font_family,appearance.align,
    appearance.block_layout,appearance.block_order,appearance.block_gap,appearance.panel_padding,appearance.sticker_size,appearance.headline_text,appearance.note_text]);
  let typedCount=length;
  if(appearance.text_animation==='typewriter' && animateText){
    if(waitingForSpeech)typedCount=0;
    else if(active && aligned && words[cursor]){
      const timing=timings[cursor], count=words[cursor].characters?.length??0;
      typedCount=words[cursor].offset+Math.ceil(count*Math.max(0,Math.min(1,(currentTime-timing.start)/Math.max(.04,timing.end-timing.start))));
    }else typedCount=Math.floor(Math.max(0,Math.min(1,textProgress))*length)+1;
  }
  const animation=appearance.text_animation, typographyName=appearance.typography;
  const visibleCount=animation==='none'||animation==='spotlight'||!animateText?words.length:waitingForSpeech?0:animation==='typewriter'?words.length:revealed;
  const inWord=aligned&&active?currentTime>=timings[cursor].start&&currentTime<=timings[cursor].end:revealed>0;
  const spotlightWord=animation==='spotlight'&&animateText&&!waitingForSpeech&&textProgress<1&&inWord?cursor:-1;
  const captionWords=useMemo(()=>words.map((token,i)=><CaptionWord key={i} token={token} index={i} visible={i<visibleCount}
    highlighted={i===spotlightWord} typed={Math.max(0,Math.min(token.characters?.length??1,typedCount-token.offset))} typography={typographyName} reduced={reduced}/>),
    [words,visibleCount,typedCount,spotlightWord,typographyName,reduced]);
  const glitch = !reduced && active && (levels.amplitude > 0.42 || levels.velocity > 0.15);
  const style = {
    '--accent': appearance.accent, '--amplitude': levels.amplitude, '--overlay-font-size': `${appearance.font_size}px`,
    '--overlay-caption-color': appearance.caption_color??undefined,
    '--comic-rise':`${reduced?0:-Math.min(15,Math.max(0,levels.velocity*3+levels.amplitude*.3)*16)}px`,
    ...(needsBands?Object.fromEntries(levels.bands.map((band,i)=>['--band-'+i,band])):{}),
    '--overlay-width': `${appearance.width}px`, '--overlay-height': `${appearance.height}px`,
    '--glitch-offset': `${glitch ? Math.min(4, levels.amplitude * 5) : 0}px`,
    '--entry-ms':`${appearance.enter_ms}ms`,'--exit-ms':`${appearance.exit_ms}ms`,'--reveal-ms':`${appearance.text_reveal_ms}ms`,
    textAlign: appearance.align, fontFamily: fonts[appearance.font_family],
    backgroundColor: `${appearance.background_color}${Math.round(appearance.background_opacity * 255).toString(16).padStart(2, '0')}`,
    borderRadius: `${appearance.border_radius}px`,
    ...(appearance.panel_padding!==null ? {padding:appearance.panel_padding} : {}),
    ...(appearance.block_gap!==null ? {'--overlay-block-gap':`${appearance.block_gap}px`} : {}),
  } as CSSProperties;
  return <div className={`overlay-stage text-${appearance.typography} enter-${appearance.enter_animation} exit-${appearance.exit_animation} border-${appearance.border_style} background-${appearance.background_style} ${exiting?'is-exiting':''} ${active ? 'is-speaking' : ''} ${glitch ? 'is-glitching' : ''} ${reduced ? 'motion-reduced' : ''}`} style={style} data-block-layout={appearance.block_layout} data-block-spacing={appearance.block_gap!==null || undefined} data-timing={aligned ? 'aligned' : active ? 'approximate' : 'visual'} data-motion={reduced ? 'reduced' : 'full'} data-text-animation={appearance.text_animation}>
    {appearance.background_asset && !(reduced && appearance.background_asset.startsWith('data:image/gif;')) && <div className="overlay-background-image" aria-hidden="true" style={{backgroundImage:`url("${appearance.background_asset}")`,backgroundSize:appearance.background_fit,opacity:appearance.background_image_opacity}}/>}
    <OverlayBlocks appearance={appearance} donor={donation?.user??'Someone wonderful'} amount={amount} reply={donation?.kind==='reply'} reduced={reduced} onEditBlock={onEditBlock}
      createdAt={donation?.created_at??blockPreviewDonation.created_at} deliveredAt={donation?.delivered_at} displaySeconds={donation?.display_seconds}
      speechProgress={speechClock||active?progress:undefined}
      visual={<div className="overlay-visual" data-overlay-block="visual">{appearance.visualizer === 'avatar'
      ? <TalkingHead style={appearance} amplitude={active?levels.amplitude:0} reduced={reduced}/>
      : <Visualizer mode={appearance.visualizer} color={appearance.accent} analyser={active ? analyser : null} reducedMotion={reduced} artboardScale={artboardScale}/>}</div>}
      message={<p ref={caption} className="overlay-message" data-overlay-block="message" aria-label={message} style={appearance.caption_color?{color:appearance.caption_color}:undefined}>{captionWords}</p>}/>
  </div>;
}

function OverlayCanvas({ appearance: value, full = false, ...stage }: Omit<Parameters<typeof OverlayStage>[0], 'appearance'> & { appearance: Appearance; full?: boolean }) {
  const appearance = normalize(value), box = useRef<HTMLDivElement>(null), [scale, setScale] = useState(1);
  useEffect(() => {
    const element = box.current; if (!element) return;
    const fit = () => { const rect = element.getBoundingClientRect(); setScale(Math.max(0.01, Math.min(rect.width / (full ? 1920 : appearance.width), rect.height / (full ? 1080 : appearance.height)))); };
    const resize = new ResizeObserver(fit);
    fit(); resize.observe(element); return () => resize.disconnect();
  }, [full, appearance.width, appearance.height]);
  return <div ref={box} className={full ? 'overlay-canvas overlay-full-canvas' : 'overlay-canvas overlay-focus-canvas'}>
    {full ? <div className="overlay-artboard" style={{ transform: `translate(-50%, -50%) scale(${scale})` }}><div className="overlay-positioned" style={{ width: appearance.width, height: appearance.height, left: `${appearance.position_x}%`, top: `${appearance.position_y}%`, transform: `translate(-${appearance.position_x}%, -${appearance.position_y}%)` }}><OverlayStage key={stage.donation?.id??'preview'} appearance={appearance} {...stage} artboardScale={scale}/></div></div>
      : <div className="overlay-detail-artboard" style={{ width: appearance.width, height: appearance.height, transform: `translate(-50%, -50%) scale(${scale})` }}><OverlayStage key={stage.donation?.id??'preview'} appearance={appearance} {...stage} artboardScale={scale}/></div>}
  </div>;
}

function BoundedNumber({ label, value, min, max, onChange, advanced=false }: { label: string; value: number; min: number; max: number; onChange: (value: number) => void; advanced?: boolean }) {
  const [text, setText] = useState(String(value));
  useEffect(() => setText(String(value)), [value]);
  return <label data-advanced={advanced ? '' : undefined}>{label}<input type="number" min={min} max={max} value={text} onChange={event => {
    const next = event.target.value; setText(next);
    const parsed = Number(next);
    if (next !== '' && Number.isInteger(parsed) && parsed >= min && parsed <= max) onChange(parsed);
  }} onBlur={() => {
    const parsed = text === '' ? value : Number(text), next = Number.isFinite(parsed) ? Math.round(Math.max(min, Math.min(max, parsed))) : value;
    setText(String(next)); onChange(next);
  }}/></label>;
}

export function OverlayEditor({relatedSources}:{relatedSources?:ReactNode}={}) {
  const { appearance, setAppearance, settings, setSettings, dirty, loaded } = useStreamer();
  const { notify } = useHeart();
  const [dragging, setDragging] = useState(false);
  const canvasView = useState(false);
  const [assetBusy,setAssetBusy]=useState(false);
  const [presetName, setPresetName] = useState(''), [selectedPreset, setSelectedPreset] = useState('');
  const restoreTarget=useRef(true);
  const targetKey='mymio:live:overlay-edit-target:'+API;
  const [tool,setTool]=useState<'browse'|'build'|'blocks'|'sound'|null>(null);
  const [initialTemplateId,setInitialTemplateId]=useState<string>();
  const [initialBlock,setInitialBlock]=useState<OverlayBlock>();
  const [previewContent,setPreviewContent]=useState<PreviewContent>('live');
  const layoutButton=useRef<HTMLButtonElement>(null);
  const samplePanel=useRef<HTMLDivElement>(null);
  const [lastTemplate,setLastTemplate]=useState<{applied:Appearance;previous:Appearance;name:string}|null>(null);
  const assetInput = useRef<HTMLInputElement>(null), mounted = useRef(true),assetVersion=useRef(0),backgroundVersion=useRef(0);
  const [backgroundBusy,setBackgroundBusy]=useState(false),[confirmRemoval,setConfirmRemoval]=useState(false);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
  const presets = settings.appearances ?? [];
  const presetNames=presets.map(preset=>preset.name);
  const nameTaken=overlayPresetNameTaken(presetName,presetNames);
  const editing = presets.find(preset=>preset.id===selectedPreset);
  useEffect(()=>{
    if(!loaded)return;
    try{
      if(restoreTarget.current){
        restoreTarget.current=false;
        const id=sessionStorage.getItem(targetKey);
        if(id&&presets.some(preset=>preset.id===id))setSelectedPreset(id);
        else if(id)sessionStorage.removeItem(targetKey);
      }else if(selectedPreset&&!editing){
        setSelectedPreset('');sessionStorage.removeItem(targetKey);
      }
    }catch{/* The selected style still works for the open editor. */}
  },[loaded,presets,selectedPreset,editing,targetKey]);
  const currentStyle = editing?.appearance ?? appearance;
  useEffect(()=>{setLastTemplate(last=>last?.applied===currentStyle?last:null);},[currentStyle]);
  const style = useMemo(() => normalize(currentStyle), [currentStyle]);
  const selectedVisualizer=style.block_order.includes('visual')?style.visualizer:'none';
  const update = (patch: Partial<Appearance>) => {
    restoreTarget.current=false;
    setLastTemplate(null);
    if (patch.position_x !== undefined || patch.position_y !== undefined) canvasView[1](true);
    if (!editing) setAppearance(current => ({ ...current, ...patch }));
    else setSettings(current=>({...current,appearances:current.appearances?.map(preset=>
      preset.id===editing.id?{...preset,appearance:{...preset.appearance,...patch}}:preset)}));
  };
  function editTarget(id:string) {
    restoreTarget.current=false;
    try{if(id)sessionStorage.setItem(targetKey,id);else sessionStorage.removeItem(targetKey);}catch{/* Private browsing can disable storage. */}
    ++assetVersion.current; ++backgroundVersion.current;
    setAssetBusy(false); setBackgroundBusy(false); setConfirmRemoval(false); setSelectedPreset(id);setLastTemplate(null);setTool(null);
  }
  function chooseVisualizer(id:string){
    ++assetVersion.current;
    setAssetBusy(false);
    if(id==='none'){
      const other=style.block_order.filter(block=>block!=='visual');
      update({block_order:other.length?other:['message']});
      return;
    }
    update({visualizer:id,block_order:style.block_order.includes('visual')?style.block_order:['visual',...style.block_order]});
  }
  function browseTemplates(id?:string){
    setInitialTemplateId(id);
    setTool('browse');
  }
  function editBlocks(block?:OverlayBlock){
    setInitialBlock(block);
    setTool('blocks');
  }
  function closeBlocks(){
    setTool(null);
    if(initialBlock)requestAnimationFrame(()=>{
      const target=samplePanel.current?.querySelector<HTMLElement>(`[data-overlay-block="${initialBlock}"][role="button"]`);
      (target??layoutButton.current)?.focus();
    });
  }
  function useDesign(design:Appearance,name:string,newPreset:boolean){
    restoreTarget.current=false;
    if(newPreset){
      if(!name.trim()||presets.length>=20||overlayPresetNameTaken(name,presetNames))return;
      const id=`style-${crypto.randomUUID().slice(0,8)}`;
      setSettings(current=>({...current,appearances:[...current.appearances??[],{id,name,appearance:design}]}));
      editTarget(id);notify('Preset created in your draft. Save changes, then select it in Voice rules.');
      return;
    }
    ++assetVersion.current; ++backgroundVersion.current;setAssetBusy(false);setBackgroundBusy(false);
    if(editing)setSettings(current=>({...current,appearances:current.appearances?.map(preset=>preset.id===editing.id?{...preset,appearance:design}:preset)}));
    else setAppearance(design);
    setLastTemplate({applied:design,previous:style,name});setTool(null);
    notify('Design applied to your draft. Save changes when ready.');
  }
  async function assets(files: FileList | File[] | null) {
    if (!files?.length) return;
    const version=++assetVersion.current;setAssetBusy(true);
    try {
      const selected = Array.from(files);
      if (selected.length > 4) throw new Error('Choose up to four images, ordered idle, quiet speech, normal speech, emphatic speech.');
      const data:string[]=[];for(const file of selected){data.push(await prepareAvatarAsset(file));if(!mounted.current||version!==assetVersion.current)return;}
      if (!mounted.current||version!==assetVersion.current) return;
      update({ custom_assets: data, visualizer: 'avatar' });
      notify(data.length === 1 ? 'Single image added. It will bounce and glow with audio.' : data.length===2?'Two states added: idle, then talking.':`${data.length} states added. Large images were resized for your overlay.`);
    } catch (error) { if(mounted.current&&version===assetVersion.current)notify(String(error), true); }
    finally{if(mounted.current&&version===assetVersion.current)setAssetBusy(false);}
  }
  async function background(file: File | undefined) {
    if (!file) return;
    const version=++backgroundVersion.current;setBackgroundBusy(true);
    try {
      const asset=await prepareAvatarAsset(file);
      if(mounted.current&&version===backgroundVersion.current)update({background_asset:asset});
    } catch (error) { if(mounted.current&&version===backgroundVersion.current)notify(error instanceof Error ? error.message : 'Could not add this background.', true); }
    finally {if(mounted.current&&version===backgroundVersion.current)setBackgroundBusy(false);}
  }
  function savePreset() {
    if (!presetName.trim() || nameTaken || presets.length >= 20) return;
    const id = `style-${crypto.randomUUID().slice(0, 8)}`;
    setSettings(current => ({ ...current, appearances: [...current.appearances ?? [], { id, name: presetName.trim(), appearance: style }] }));
    editTarget(id); setPresetName(''); notify('Style preset added. Save changes to make it available to alerts.');
  }
  function removePreset(id: string) {
    setSettings(current => ({ ...current, appearances: (current.appearances ?? []).filter(item => item.id !== id), default_appearance_id: current.default_appearance_id === id ? null : current.default_appearance_id, rules: current.rules.map(rule => ({ ...rule, appearance_id: rule.appearance_id === id ? null : rule.appearance_id })) }));
    if (selectedPreset === id) editTarget('');
  }
  return <div className="overlay-editor-workflow">
    <section className="panel overlay-start-panel" id="overlay-design-step" aria-label="Start designing">
      <div className="panel-title">
        <h2><LayoutTemplate size={16}/>Overlay designer</h2>
        <nav className="overlay-workflow-nav" aria-label="Overlay setup steps"><a href="#overlay-preview-step">Preview</a><a href="#overlay-style-step">Appearance</a><a href="#overlay-publish-step">Add to OBS</a>{relatedSources&&<a href="#streamer-other-obs-sources">Other OBS sources</a>}</nav>
      </div>
      <div className="panel-content">
        {!!presets.length&&<label className="overlay-edit-target">Edit overlay style<select aria-label="Edit overlay style" value={editing?.id??''} onChange={event=>editTarget(event.target.value)}><option value="">Base style</option>{presets.map(preset=><option key={preset.id} value={preset.id}>{preset.name}</option>)}</select></label>}
        <div className="overlay-entry-paths">
        <section className="overlay-starters" aria-label="Starter presets">
          <div className="overlay-starters-heading"><h3>Start from a preset</h3>
            <button type="button" className="text-button" aria-label="Browse templates" onClick={()=>browseTemplates()}>
              <LayoutTemplate size={15}/>Browse templates <span>({overlayTemplates.length})</span>
            </button>
          </div>
          <div className="overlay-starter-cards">{starterTemplates.map(template=><button type="button" key={template.id}
            aria-label={`Preview ${template.name} preset`} onClick={()=>browseTemplates(template.id)}>
            <OverlayTemplateThumbnail template={template}/><span className="overlay-starter-name">{template.name}</span>
          </button>)}</div>
        </section>
          <section className="overlay-arrange-entry"><h3>Edit your current layout</h3>
            <p>Add, remove or move the parts of your alert.</p>
            <button type="button" ref={layoutButton} className="button" onClick={()=>editBlocks()}><Layers3 size={16}/>Layout and blocks</button>
            <OverlayPrompt current={style} preview={(design,persona)=><div className="checker-canvas">
              <OverlayCanvas appearance={design} donation={persona?blockPreviewReply:blockPreviewDonation}/></div>}
              onDraft={design=>useDesign(design,'Prompt design',false)}/>
          </section>
        </div>
        {lastTemplate&&lastTemplate.applied===currentStyle&&<div className="design-undo" role="status"><span>{lastTemplate.name} applied to your draft</span><a href="#overlay-preview-step">See my preview</a><button type="button" className="text-button" onClick={()=>update(lastTemplate.previous)}><Undo2 size={14}/>Undo design</button></div>}
      </div>
    </section>
    <div className="overlay-editor-layout">
    <div ref={samplePanel} className="overlay-editor-preview-stack" id="overlay-preview-step"><OverlayPreview draft design={currentStyle} canvasView={canvasView} onEditBlock={editBlocks} previewContent={previewContent} onPreviewContent={setPreviewContent}/></div>
    <section className="panel overlay-builder live-editor" id="overlay-style-step" aria-label="Overlay appearance editor" data-avatar-motion={style.motion}>
      <div className="panel-title"><h2><Sparkles size={16}/>Appearance and sound</h2></div>
      <div className="panel-content">
        <div className="overlay-design-tools" role="group" aria-label="Overlay design tools">
          <button type="button" className="button" onClick={()=>setTool('build')}><SlidersHorizontal size={16}/>Remix this design</button>
          <button type="button" className="button" onClick={()=>setTool('sound')}><Volume2 size={16}/>Sound mix</button>
        </div>
        {(tool==='browse'||tool==='build')&&<OverlayDesignLibrary initial={tool} initialTemplateId={tool==='browse'?initialTemplateId:undefined} current={style} target={editing?.name??'Base style'} canAddPreset={presets.length<20} presetNames={presetNames} close={()=>setTool(null)} apply={useDesign}
          renderPreview={(design,donation,full,exiting)=><OverlayCanvas key={donation.id} appearance={design} donation={donation} full={full} exiting={exiting}/>}/>}
        {(tool==='blocks'||tool==='sound')&&<ChatDialog id="overlay-design-tools" eyebrow={editing?.name??'BASE STYLE'} title={tool==='blocks'?'Layout and blocks':'Overlay sound mix'} onClose={tool==='blocks'?closeBlocks:()=>setTool(null)}>
          {tool==='blocks'?<OverlayBlocksEditor key={selectedPreset} initialBlock={initialBlock} appearance={style} onChange={update} onDone={closeBlocks} previewReply={previewContent==='reply'} setPreviewReply={reply=>setPreviewContent(reply?'reply':'donation')}
            preview={reply=><OverlayCanvas appearance={style} donation={reply?blockPreviewReply:blockPreviewDonation}/>}/>:<OverlayAudioEditor key={selectedPreset} appearance={style} onChange={update} onDone={()=>setTool(null)}/>}
        </ChatDialog>}
        {settings.default_appearance_id&&<p className="overlay-timing-note">Default alert style: {presets.find(preset=>preset.id===settings.default_appearance_id)?.name??'Unavailable style'}. <Link href="/streamer/?tab=voices">Change voice and amount rules</Link></p>}
        <div className="section-label">Voice visualizer</div><div className="segmented design-visualizers" role="group" aria-label="Alert visualizer">{[['none','No visualizer'],['bars', 'Voice bar'], ['circle', 'Pulse'], ['waveform', 'Frequency spectrum'], ['avatar', 'Avatar']].map(([id, name]) => <button className={selectedVisualizer===id?'selected':''} aria-pressed={selectedVisualizer===id} key={id} onClick={()=>chooseVisualizer(id)}>{name}</button>)}</div>
        {selectedVisualizer === 'avatar' && <>
          <OverlayAvatarPicker label="Overlay avatar" appearance={style} onSelect={avatar=>{assetVersion.current++;setAssetBusy(false);update(builtInAvatarPatch(style,avatar));}}/>
          <TalkingHeadEditor key={selectedPreset} style={style} update={update} disabled={assetBusy}/>
          <details className="overlay-disclosure"><summary>Upload your own avatar</summary>
          <div className={`asset-dropzone ${dragging ? 'dragging' : ''}`} role="group" aria-label="Custom avatar drop zone" onDragOver={event => { event.preventDefault(); setDragging(true); }} onDragLeave={() => setDragging(false)} onDrop={event => { event.preventDefault(); setDragging(false); void assets(event.dataTransfer.files); }}>
            <button className="button full" disabled={assetBusy} onClick={() => assetInput.current?.click()}><Upload size={14}/>{assetBusy?'Preparing avatar images...':'Upload custom avatar'} <span className="muted">1–4 states</span></button><p>Drop PNG, JPEG, WebP or animated GIF images here. Order: idle, quiet, normal, emphatic. GIFs must be under 1 MB and 1024 × 1024 pixels.</p>
            <input ref={assetInput} type="file" accept="image/png,image/jpeg,image/webp,image/gif" multiple hidden onChange={event => { void assets(event.target.files); event.target.value = ''; }}/>
            {!!style.custom_assets.length && <><div className="asset-states">{style.custom_assets.map((source, index) => <figure key={index}><img src={source} alt={index ? `${style.custom_assets.length===2?'Talking':['Idle','Quiet','Normal','Emphatic'][index]} avatar asset` : 'Idle avatar asset'}/><figcaption>{style.custom_assets.length===2&&index===1?'Talking':['Idle','Quiet','Normal','Emphatic'][index]}</figcaption></figure>)}</div><p>{style.custom_assets.length === 1 ? 'One image responds through movement and glow, without mouth animation.' : style.custom_assets.length===2?'Two images switch at the audio amplitude gate.':'Images switch with the real speech volume: quiet, normal and emphatic levels.'}</p><button className="text-button" onClick={() => {assetVersion.current++;setAssetBusy(false);update({ custom_assets: [] });}}>Remove custom assets <X size={12}/></button></>}
          </div>
          </details>
        </>}
        <div className="appearance-controls spaced">
          <label>Accent color<input type="color" value={style.accent} onChange={event => update({ accent: event.target.value })}/></label>
          <BoundedNumber label="Text size" value={style.font_size} min={12} max={96} onChange={font_size => update({ font_size })}/>
        </div>
        <details className="overlay-disclosure"><summary>Caption style</summary>
          {!style.block_order.includes('message')&&<div className="overlay-timing-note">Message text is hidden in this layout. <button type="button" className="text-button" onClick={()=>update({block_order:[...style.block_order,'message']})}>Show message text</button></div>}
          <div className="typography-options">{typography.map(value => <button className={`${style.typography === value.id ? 'selected' : ''} style-${value.id}`} aria-pressed={style.typography === value.id} key={value.id} onClick={() => update({ typography: value.id, ...(value.id === 'matrix' ? { font_family: 'mono' as const } : {}) })}><strong>Aa</strong><span>{value.name}</span>{style.typography === value.id && <Check size={14}/>}</button>)}</div>
          <div className="appearance-controls">
          <label data-advanced>Font family<select aria-label="Font family" value={style.font_family} onChange={event => update({ font_family: event.target.value as Appearance['font_family'] })}><option value="serif">Editorial serif</option><option value="sans">Clean sans serif</option><option value="mono">Terminal monospace</option></select></label>
          <label data-advanced>Alignment<select aria-label="Alignment" value={style.align} onChange={event => update({ align: event.target.value as Appearance['align'] })}><option>left</option><option>center</option><option>right</option></select></label>
          </div>
        </details>
        <details data-advanced className="overlay-disclosure"><summary>Size and position</summary><div className="appearance-controls">
          <BoundedNumber advanced label="Width (px)" value={style.width} min={240} max={1920} onChange={width => update({ width })}/>
          <BoundedNumber advanced label="Height (px)" value={style.height} min={240} max={1080} onChange={height => update({ height })}/>
          <label data-advanced>Horizontal position (%)<input aria-label="Horizontal position (%)" type="range" min="0" max="100" value={style.position_x} onChange={event => update({ position_x: +event.target.value })}/><output>{style.position_x}%</output></label>
          <label data-advanced>Vertical position (%)<input aria-label="Vertical position (%)" type="range" min="0" max="100" value={style.position_y} onChange={event => update({ position_y: +event.target.value })}/><output>{style.position_y}%</output></label>
        </div><p className="overlay-timing-note">Position is measured on the 1920 × 1080 canvas.</p></details>
        <details className="overlay-disclosure"><summary>Text and alert animations</summary><div className="appearance-controls">
          <label>Motion preference<select aria-label="Motion preference" value={style.motion} onChange={event => update({ motion: event.target.value as Appearance['motion'] })}><option value="system">Follow system preference</option><option value="reduced">Reduce motion</option><option value="full">Full reactive motion</option></select></label>
          <label>Alert entry<select aria-label="Alert entry animation" value={style.enter_animation} onChange={event=>update({enter_animation:event.target.value as Appearance['enter_animation']})}>{overlayEntryOptions.map(([id,name])=><option key={id} value={id}>{name}</option>)}</select></label>
          <label data-advanced>Alert exit<select aria-label="Alert exit animation" value={style.exit_animation} onChange={event=>update({exit_animation:event.target.value as Appearance['exit_animation']})}>{overlayExitOptions.map(([id,name])=><option key={id} value={id}>{name}</option>)}</select></label>
          <label>Text reveal<select aria-label="Text reveal animation" value={style.text_animation} onChange={event=>update({text_animation:event.target.value as Appearance['text_animation']})}>{overlayTextOptions.map(([id,name])=><option key={id} value={id}>{name}</option>)}</select></label>
          <BoundedNumber advanced label="Entry duration (ms)" value={style.enter_ms} min={0} max={3000} onChange={enter_ms=>update({enter_ms})}/>
          <BoundedNumber advanced label="Exit duration (ms)" value={style.exit_ms} min={0} max={3000} onChange={exit_ms=>update({exit_ms})}/>
          {!['none','words','typewriter','spotlight'].includes(style.text_animation)&&<BoundedNumber advanced label="Word transition (ms)" value={style.text_reveal_ms} min={0} max={1500} onChange={text_reveal_ms=>update({text_reveal_ms})}/>}
        </div>
        <p className="overlay-timing-note">Word reveals follow the recording when word timing is available. Set alert duration and pauses in <Link href="/streamer/?tab=queue#alert-queue-settings">Queue settings</Link>.</p></details>
        <details className="overlay-custom-background overlay-disclosure"><summary>Background, image and border</summary><p className="overlay-timing-note">Animated GIFs are hidden when reduced motion is active.</p><div className="appearance-controls">
          <label>Background style<select aria-label="Background style" value={style.background_style} onChange={event=>update({background_style:event.target.value as Appearance['background_style']})}><option value="solid">Solid / transparent</option><option value="gradient">Accent gradient</option><option value="grid">Grid</option><option value="dots">Dots</option></select></label>
          <label>Background color<input type="color" value={style.background_color} onChange={event=>update({background_color:event.target.value})}/></label>
          <label>Background opacity<input aria-label="Background opacity" type="range" min="0" max="1" step="0.05" value={style.background_opacity} onChange={event=>update({background_opacity:+event.target.value})}/><output>{Math.round(style.background_opacity*100)}%</output></label>
          <label>Border<select aria-label="Overlay border" value={style.border_style} onChange={event=>update({border_style:event.target.value as Appearance['border_style']})}><option value="none">None</option><option value="solid">Accent outline</option><option value="double">Double outline</option><option value="glow">Glow</option></select></label>
          <BoundedNumber label="Corner roundness" value={style.border_radius} min={0} max={64} onChange={border_radius=>update({border_radius})}/>
          <label>Background image or GIF<input aria-label="Background image or GIF" type="file" accept="image/png,image/jpeg,image/webp,image/gif" onChange={event=>{void background(event.target.files?.[0]);event.target.value='';}}/></label>
          {backgroundBusy&&<p role="status">Preparing background image…</p>}
          {style.background_asset && <><label>Image fit<select aria-label="Background image fit" value={style.background_fit} onChange={event=>update({background_fit:event.target.value as Appearance['background_fit']})}><option value="cover">Fill</option><option value="contain">Fit inside</option></select></label><label>Image opacity<input aria-label="Background image opacity" type="range" min="0" max="1" step="0.05" value={style.background_image_opacity} onChange={event=>update({background_image_opacity:+event.target.value})}/><output>{Math.round(style.background_image_opacity*100)}%</output></label><button type="button" className="text-button" onClick={()=>{++backgroundVersion.current;setBackgroundBusy(false);update({background_asset:null});}}>Remove background image</button></>}
        </div><p className="overlay-timing-note">GIFs: up to 1 MB and 1024 × 1024 pixels. Other images are resized locally.</p></details>
        <details data-advanced className="overlay-disclosure"><summary>Save or manage style presets</summary>
        <p className="overlay-timing-note">Use Save changes to publish preset edits. {presets.length} of 20 presets used.</p>
        <label className="spaced">Preset name<input value={presetName} maxLength={80} aria-invalid={nameTaken||undefined} aria-describedby={nameTaken?'preset-name-used':undefined} onChange={event => setPresetName(event.target.value)} placeholder="e.g. Golden supporter"/></label>
        {nameTaken&&<small id="preset-name-used">That name is already in the style selector. Choose a different name.</small>}
        <button className="button full spaced" disabled={!presetName.trim() || nameTaken || presets.length >= 20} onClick={savePreset}><Plus size={14}/>Save current style as preset</button>
        {editing&&<div className="preset-actions"><button className="button" onClick={()=>setConfirmRemoval(true)}><Trash2 size={14}/>Remove preset</button>
          {confirmRemoval&&<div role="group" aria-label="Remove overlay style"><p>Remove {editing.name} from your draft? Rules using it will fall back to the default style.{settings.default_appearance_id===editing.id?' The base style will become the default.':''}</p><button className="button small" onClick={()=>setConfirmRemoval(false)}>Keep style</button><button className="button small" onClick={()=>removePreset(editing.id)}>Remove style</button></div>}</div>}</details>
        <AdvancedViewNotice title="More overlay options">Advanced adds precise positioning, saved styles and HTML export.</AdvancedViewNotice>
      </div>
    </section>
    </div>
    <div className="overlay-publish-step" id="overlay-publish-step"><OverlaySource appearance={style} dirty={dirty} loaded={loaded}/></div>
    {relatedSources}
  </div>;
}

export function OverlayPreview({ draft = false, design, canvasView,onEditBlock,previewContent='live',onPreviewContent }: {
  draft?:boolean; design?:Appearance; canvasView?:[boolean,(full:boolean)=>void]; onEditBlock?:(block:OverlayBlock)=>void;
  previewContent?:PreviewContent; onPreviewContent?:(content:PreviewContent)=>void;
}) {
  const { appearance, savedAppearance, player, connected, dirty } = useStreamer();
  const monitorView = useState(false);
  const [fullCanvas, setFullCanvas] = canvasView ?? monitorView;
  const [rehearsal,setRehearsal]=useState<Donation|null>(null),[rehearsalExit,setRehearsalExit]=useState(false);
  const sample=previewContent==='reply'?blockPreviewReply:blockPreviewDonation;
  const message = player.donation?.text ?? '';
  const aligned = useMemo(() => usableWordTimings(message.split(/\s+/u).filter(Boolean), player.words), [message, player.words]);
  const shownAppearance = draft ? design??appearance : player.visible ? player.donation?.appearance ?? savedAppearance : savedAppearance;
  useEffect(()=>{
    if(!rehearsal)return;
    const leave=setTimeout(()=>setRehearsalExit(true),3000);
    const finish=setTimeout(()=>setRehearsal(null),3000+(shownAppearance.exit_animation==='none'?0:shownAppearance.exit_ms??400));
    return ()=>{clearTimeout(leave);clearTimeout(finish);};
  },[rehearsal,shownAppearance.exit_animation,shownAppearance.exit_ms]);
  function replay(donation:Donation){
    const now=new Date().toISOString();setRehearsalExit(false);
    setRehearsal({...donation,id:crypto.randomUUID(),created_at:now,delivered_at:now,display_seconds:3});
  }
  const previewing=Boolean(rehearsal);
  const sampling=draft&&!previewing&&(!player.visible||previewContent!=='live');
  const editable=sampling?onEditBlock:undefined;
  return <section className="panel overlay-preview" aria-label={draft ? 'Draft overlay preview' : 'Live alert monitor'}>
    <div className="panel-title"><div className="overlay-preview-heading"><h2><Radio size={16}/>{draft ? 'Overlay preview' : 'Live alert monitor'}</h2>{draft && dirty && <span className="tag">DRAFT</span>}</div><span className="local-pill"><span className={`status-dot ${connected ? 'online' : ''}`}/>{connected ? 'Connected' : 'Waiting for Heart'}</span></div>
    {draft&&<div className="overlay-sample-tools">
      <label>Show in preview<select data-guide-navigation="canvas-preview" value={previewContent} onChange={event=>{onPreviewContent?.(event.target.value as PreviewContent);setRehearsal(null);}}>
        <option value="live">Follow live alerts</option><option value="donation">Donation sample</option><option value="reply">AI reply sample</option></select></label>
      {editable&&<span>Select any part of the sample to edit it.</span>}
    </div>}
    <div className="checker-canvas" onPointerDown={event => {
      if(!previewing&&!(event.target instanceof Element&&event.target.closest('[data-overlay-block][role="button"]')))void player.unlock().catch(() => {});
    }}>
      <span className="canvas-label">{fullCanvas?'FULL 1920 × 1080 CANVAS':previewing?'PRIVATE REHEARSAL':sampling?'SAMPLE ALERT':'CURRENT ALERT'}</span>
      <OverlayCanvas full={fullCanvas} appearance={shownAppearance} onEditBlock={editable} donation={rehearsal??(sampling?sample:player.donation)}
        {...(rehearsal?{exiting:rehearsalExit}:sampling?{}:{analyser:player.analyser,progress:player.progress,active:player.speaking,speechClock:player.speechClock,words:player.words,currentTime:player.currentTime,exiting:player.exiting})}/>
      <span className="canvas-size">1920 × 1080</span></div>
    <div className="overlay-preview-footer"><span role="status">{previewing?'Playing a silent preview on this screen.':sampling&&player.visible?'Showing your private sample.':player.notice}</span>
      {draft&&<button className="text-button" type="button" onClick={()=>replay(sample)}>Preview animation</button>}
      <button className="text-button" type="button" aria-label="Mute this monitor" aria-pressed={player.monitorMuted}
        title="This browser preview has its own volume. OBS uses the browser source."
        onClick={() => { player.changeMonitorMute(!player.monitorMuted); if (player.monitorMuted) void player.unlock().catch(() => {}); }}>
        {player.monitorMuted ? <VolumeX size={14}/> : <Volume2 size={14}/>}
        {player.monitorMuted ? 'Unmute monitor' : 'Mute monitor'}
      </button>
      <button className="text-button" onClick={() => setFullCanvas(!fullCanvas)}>{fullCanvas ? 'Show overlay detail' : 'Show full canvas'}</button></div>
    {!previewing&&!sampling&&normalize(shownAppearance).typography === 'kinetic' && shownAppearance.text_animation!=='none' && player.speaking && <p className="overlay-timing-note" role="note">{aligned ? 'Word reveal uses audio alignment.' : 'Word reveal follows audio progress approximately.'}</p>}
  </section>;
}

export function VoiceRouting() {
  const { settings, setSettings, loaded, saving, dirty, setup, acknowledgeSetup, voiceReadiness, voiceCheckError, reloadSettings } = useStreamer();
  const { profiles, refreshing, health } = useHeart();
  const [sounds,setSounds]=useState<AlertSound[]>([]),[soundsLoading,setSoundsLoading]=useState(false),[soundsError,setSoundsError]=useState('');
  const soundsOnline=Boolean(health);
  const loadSounds=useCallback(async()=>{if(!soundsOnline)return;setSoundsLoading(true);setSoundsError('');try{setSounds(await api<AlertSound[]>('/api/live/sounds'));}catch(error){setSoundsError(error instanceof Error?error.message:'Could not load alert sounds.');}finally{setSoundsLoading(false);}},[soundsOnline]);
  useEffect(()=>{void loadSounds();},[loadSounds]);
  const [requestedVoice,setRequestedVoice]=useState('');
  useEffect(()=>{
    const read=()=>{const value=new URL(window.location.href).searchParams.get('voice');setRequestedVoice(value&&/^[a-zA-Z0-9_-]{1,100}$/.test(value)?value:'');};
    read();window.addEventListener('popstate',read);return()=>window.removeEventListener('popstate',read);
  },[]);
  const linkedVoice=profiles.find(profile=>profile.id===requestedVoice);
  const routedVoiceIds=new Set([settings.default_profile_id,...settings.rules.map(rule=>rule.profile_id)]);
  const pendingAuditions=profiles.filter(profile=>routedVoiceIds.has(profile.id)&&profile.import_completion&&!profile.import_completion.clone_review?.auditioned);
  const presets = settings.appearances ?? [];
  const invalidDefaultVoice=Boolean(settings.default_profile_id&&!refreshing&&!profiles.some(profile=>profile.id===settings.default_profile_id));
  const invalidDefaultStyle=Boolean(settings.default_appearance_id&&!presets.some(preset=>preset.id===settings.default_appearance_id));
  const invalidAdvancedSelection=invalidDefaultStyle||settings.rules.some(rule=>Boolean(rule.profile_id&&!profiles.some(profile=>profile.id===rule.profile_id))||Boolean(rule.appearance_id&&!presets.some(preset=>preset.id===rule.appearance_id)));
  return <section className="panel voice-routing-panel" aria-label="Voice and overlay rules">
    <div className="panel-title"><h2><Headphones size={16}/>A voice for every moment</h2><span className="tag">VOICE ROUTING</span></div>
    <div className="panel-content"><div className="voice-routing-intro"><p>Choose the voice used for your spoken alerts. Save changes to apply it to your stream. Saved rules can choose another voice for matching donations.</p></div>
      {requestedVoice&&(!refreshing||profiles.length>0)&&<aside className="model-voice-handoff" aria-label="Voice chosen in My Voices"><div><strong>{linkedVoice?`Use ${linkedVoice.name} for your stream`:'This linked voice profile is unavailable'}</strong><p>{linkedVoice?(settings.default_profile_id===linkedVoice.id?'This voice is selected as your current default. Save any pending changes before testing your stream.':'Choose this voice as the default, then save your Streamer changes to use it for spoken alerts.'):'Open My Voices to choose or create an available profile.'}</p></div>{linkedVoice?<button className="button small" type="button" disabled={!loaded||saving||settings.default_profile_id===linkedVoice.id} onClick={()=>setSettings(current=>({...current,default_profile_id:linkedVoice.id}))}>{settings.default_profile_id===linkedVoice.id?'Default voice selected':`Use ${linkedVoice.name} as default`}</button>:<Link className="button small" href="/voices/">Open My Voices</Link>}</aside>}
        <div className="section-label">DEFAULT VOICE</div><select aria-label="Default voice" value={settings.default_profile_id ?? ''} aria-invalid={invalidDefaultVoice} aria-describedby={invalidDefaultVoice?'default-voice-error':undefined} onChange={event => setSettings({ ...settings, default_profile_id: event.target.value || null })}><option value="">No voice · visual alerts only</option>{settings.default_profile_id&&!profiles.some(profile=>profile.id===settings.default_profile_id)&&<option value={settings.default_profile_id}>{refreshing?'Loading saved default voice…':'Unavailable default voice'}</option>}{profiles.map(item => <option key={item.id} value={item.id}>{item.name}</option>)}</select>
        {invalidDefaultVoice&&<p id="default-voice-error" className="voice-rule-error" role="alert">This saved default voice is unavailable. Choose another saved voice or select visual alerts only before saving. <Link href="/voices/">Manage voices</Link></p>}
        {voiceReadiness?.issues.map(issue=><p key={issue.message} className="voice-rule-error">{issue.message}</p>)}
        {profiles.some(profile=>profile.checkpoint_id===FISH_DRAMA3_CHECKPOINT&&routedVoiceIds.has(profile.id))&&<StreamerCurrentMood online={Boolean(health)}/>}
        {pendingAuditions.length>0&&<details className="spaced" open={dirty?true:undefined}>
          <summary>{pendingAuditions.length===1?'One imported voice still needs an audition':`${pendingAuditions.length} imported voices still need an audition`}</summary>
          <p className="muted">Listen to fresh speech from these voices before using them on stream. You can still save your routing choices.</p>
          <ul>{pendingAuditions.map(profile=><li key={profile.id}><Link href={`/voices/?voice=${encodeURIComponent(profile.id)}`}>Review {profile.name} in My Voices</Link></li>)}</ul>
        </details>}
        {voiceCheckError&&<button type="button" className="text-button" disabled={!health||saving} onClick={()=>void reloadSettings()}>Check saved voice files again</button>}
        {voiceReadiness&&!voiceCheckError&&!voiceReadiness.profile_ids.length&&!voiceReadiness.issues.length&&!settings.default_profile_id&&!settings.rules.some(rule=>rule.profile_id)&&
          <div className="stream-setup-handoff">
            <label className="check-label"><input type="checkbox" checked={setup.visualOnly} disabled={!health||!setup.ready||dirty||saving} onChange={event=>acknowledgeSetup('visual',event.target.checked)}/>Use visual alerts only for stream setup</label>
            {dirty&&<small>Save your changes to confirm this choice.</small>}
            {setup.visualOnly&&!dirty&&!setup.filtersReviewed&&<Link className="text-button" href="/streamer/?tab=moderation#streamer-message-rules">Review message rules</Link>}
          </div>}
        <AlertSounds sounds={sounds} onChange={setSounds} loading={soundsLoading} error={soundsError} retry={()=>void loadSounds()}/>
        <div data-advanced><LiveSpeakingStyles profileId={settings.default_profile_id}/>
        <label className="spaced">Default overlay style<select aria-label="Default overlay style" value={settings.default_appearance_id ?? ''} aria-invalid={invalidDefaultStyle} aria-describedby={invalidDefaultStyle?'default-overlay-error':undefined} onChange={event => setSettings({ ...settings, default_appearance_id: event.target.value || null })}><option value="">Current base style</option>{invalidDefaultStyle&&<option value={settings.default_appearance_id!}>Unavailable default overlay style</option>}{presets.map(preset => <option key={preset.id} value={preset.id}>{preset.name}</option>)}</select></label>
        {invalidDefaultStyle&&<p id="default-overlay-error" className="voice-rule-error" role="alert">This saved overlay style is unavailable. Choose an available style or the current base style before saving.</p>}
        <p className="muted">Unmatched donations use your default voice, style and sound. The highest matching minimum wins. At the same minimum, the earlier rule wins. Amounts use the donated currency. <Link href="/streamer/?tab=overlay#overlay-design-step">Create or edit overlay styles</Link></p>
        <div className="section-label spaced">DONATION AMOUNT RULES<button className="text-button" disabled={settings.rules.length>=30} onClick={() => setSettings({ ...settings, rules: [...settings.rules, { min_amount: 10, command: null, tier: null, profile_id: null, appearance_id: null, sound_id:null }] })}><Plus size={13}/>Add rule</button></div>
        {settings.rules.map((rule, index) => { const invalidVoice = Boolean(rule.profile_id&&!profiles.some(profile => profile.id === rule.profile_id)); const invalidStyle=Boolean(rule.appearance_id&&!presets.some(preset=>preset.id===rule.appearance_id)); const patch = (value: Partial<typeof rule>) => setSettings({ ...settings, rules: settings.rules.map((item, at) => at === index ? { ...item, ...value } : item) });
          const blockedBy=settings.rules.findIndex((earlier,i)=>i<index&&earlier.min_amount===rule.min_amount
            &&(!earlier.command||rule.command?.startsWith(earlier.command))&&(!earlier.tier||earlier.tier===rule.tier));
          return <div className={`mapping-rule ${invalidVoice||invalidStyle ? 'has-error' : ''}`} role="group" aria-label={`Voice rule ${index + 1}`} key={index}>
          {blockedBy>=0&&<div className="voice-rule-error" role="note">Rule {blockedBy+1} already matches every donation this rule could receive. <button type="button" className="text-button" onClick={()=>setSettings(current=>{
            const reordered=[...current.rules];const [moved]=reordered.splice(index,1);reordered.splice(blockedBy,0,moved);return {...current,rules:reordered};
          })}>Move this rule before rule {blockedBy+1}</button></div>}
          <label>Minimum amount<input type="number" min="0" max="1000000" step="0.01" value={rule.min_amount} onChange={event => patch({ min_amount: +event.target.value })}/></label><label>Command<input placeholder="Optional, e.g. !hello" maxLength={50} value={rule.command ?? ''} onChange={event => patch({ command: event.target.value || null })}/></label><label>User tier<input placeholder="Optional" maxLength={50} value={rule.tier ?? ''} onChange={event => patch({ tier: event.target.value || null })}/></label>
          <label htmlFor={`voice-rule-profile-${index}`}>Voice<select id={`voice-rule-profile-${index}`} aria-label="Voice" value={rule.profile_id??''} aria-invalid={invalidVoice} aria-describedby={invalidVoice ? `voice-rule-error-${index}` : undefined} onChange={event => patch({ profile_id: event.target.value || null })}><option value="">Default voice</option>{invalidVoice&&rule.profile_id&&<option value={rule.profile_id}>Unavailable voice profile</option>}{profiles.map(item => <option key={item.id} value={item.id}>{item.name}</option>)}</select></label><label>Overlay style<select aria-label="Overlay style" value={rule.appearance_id ?? ''} aria-invalid={invalidStyle} aria-describedby={invalidStyle?`voice-rule-overlay-error-${index}`:undefined} onChange={event => patch({ appearance_id: event.target.value || null })}><option value="">Default style</option>{invalidStyle&&<option value={rule.appearance_id!}>Unavailable overlay style</option>}{presets.map(preset => <option key={preset.id} value={preset.id}>{preset.name}</option>)}</select></label><label>Alert sound<select aria-label={`Alert sound for rule ${index+1}`} value={rule.sound_mode==='none'?'__none__':rule.sound_id??''} disabled={soundsLoading||Boolean(soundsError)} onChange={event=>patch({sound_id:event.target.value&&event.target.value!=='__none__'?event.target.value:null,sound_mode:event.target.value==='__none__'?'none':event.target.value?'custom':'default'})}><option value="">Default sound</option><option value="__none__">No sound for this amount</option>{rule.sound_id&&!sounds.some(sound=>sound.id===rule.sound_id)&&<option value={rule.sound_id}>Unavailable sound</option>}{sounds.map(sound=><option key={sound.id} value={sound.id}>{sound.name}</option>)}</select></label><label>Display time (seconds)<input aria-label={`Display time for rule ${index+1}`} type="number" min="2" max="120" step="1" placeholder="Queue default" value={rule.display_seconds??''} onChange={event=>patch({display_seconds:event.target.value===''?null:Number(event.target.value)})}/></label><label>Gap after (seconds)<input aria-label={`Gap after rule ${index+1}`} type="number" min="0" max="60" step="1" placeholder="Queue default" value={rule.cooldown_seconds??''} onChange={event=>patch({cooldown_seconds:event.target.value===''?null:Number(event.target.value)})}/></label><button className="icon-button" aria-label={`Remove rule ${index + 1}`} onClick={() => setSettings({ ...settings, rules: settings.rules.filter((_, at) => at !== index) })}><Trash2 size={14}/></button>
          {invalidVoice&&<p id={`voice-rule-error-${index}`} className="voice-rule-error" role="alert">Choose an available voice profile or remove this rule before saving.</p>}
          {invalidStyle&&<p id={`voice-rule-overlay-error-${index}`} className="voice-rule-error" role="alert">Choose an available overlay style or its default style before saving this rule.</p>}
        </div>; })}</div>
      <AdvancedViewNotice title="Custom voice and overlay rules">Advanced includes speaking styles and rules for donation amounts, commands and supporter tiers. Existing saved rules keep working in Simple view.</AdvancedViewNotice>
      {invalidAdvancedSelection&&<AdvancedViewNotice title="Saved rules need attention">A saved voice or overlay style is unavailable. Switch to Advanced to correct the marked choices before saving Streamer changes.</AdvancedViewNotice>}
      {!profiles.length && <div className="voice-routing-empty">Your references and reusable voice profiles live in <Link href="/voices/">My Voices</Link>. Create a profile there to enable spoken alerts.</div>}
    </div>
  </section>;
}

export function Overlay() {
  const [widget,setWidget]=useState<{kind:'alert'|'greenroom'}|{kind:'goal';id:string;design?:GoalDesign}|{kind:StreamStat;currency:string}|null>(null);
  useEffect(()=>{
    const query=new URL(window.location.href).searchParams;
    const kind=query.get('widget')?.toLowerCase();
    if(kind===undefined||kind==='alert')setWidget({kind:'alert'});
    if(kind==='greenroom')setWidget({kind:'greenroom'});
    if(kind==='goal')setWidget({kind,id:query.get('id')??'',design:query.has('theme')?readGoalDesign(query):undefined});
    if(kind==='recent')setWidget({kind,currency:''});
    if(kind==='total'){
      const currency=(query.get('currency')??'GBP').toUpperCase();
      if(/^[A-Z]{3}$/.test(currency))setWidget({kind,currency});
    }
  },[]);
  return <div className="obs-source-document">
    {widget?.kind==='alert'&&<AlertOverlay/>}
    {widget?.kind==='greenroom'&&<GreenroomOverlaySource renderDonation={donation=><div className="obs-overlay"><OverlayCanvas full appearance={donation.appearance??defaults} donation={donation}/></div>}/>}
    {widget?.kind==='goal'&&<GoalOverlay goalId={widget.id} design={widget.design}/>}
    {(widget?.kind==='total'||widget?.kind==='recent')&&<StreamStatOverlay kind={widget.kind} currency={widget.currency}/>}
  </div>;
}

function AlertOverlay() {
  const [appearance, setAppearance] = useState<Appearance>(defaults);
  const [wrapperDesign, setWrapperDesign] = useState<Appearance | null>(null);
  const fixedExitMs=wrapperDesign ? (wrapperDesign.exit_animation==='none'?0:wrapperDesign.exit_ms??400) : undefined;
  const player=useAlertPlayer('source',fixedExitMs);
  const connected = useLiveEvents({ onDonation: player.showVisual, onAudio: player.enqueue, onError: player.fail,onQueueState:state=>{player.setAlertsMuted(state.muted);player.setPaused(state.paused);},onSkip:player.skipAlert,onDeliverySync:player.syncDelivery,onAppearance: value => setAppearance(normalize(value as Appearance)) });
  useEffect(() => {
    const allowed = new Set([window.location.origin, new URL(API).origin, 'http://127.0.0.1:3000', 'http://localhost:3000', 'null']);
    const receive = (event: MessageEvent<unknown>) => {
      // A downloaded OBS HTML file has a null origin. It may style only its own
      // embedded source; messages cannot save settings, change audio or call APIs.
      if (window.parent === window || event.source !== window.parent || !allowed.has(event.origin)) return;
      if (!event.data || typeof event.data !== 'object' || (event.data as { type?: unknown }).type !== 'mymio:overlay-design') return;
      const design = readWrapperDesign((event.data as { appearance?: unknown }).appearance);
      if (design) setWrapperDesign(design);
    };
    window.addEventListener('message', receive);
    if (window.parent !== window) window.parent.postMessage({ type: 'mymio:overlay-ready' }, '*');
    return () => window.removeEventListener('message', receive);
  }, []);
  return <div className="obs-overlay" data-connected={connected} data-wrapper-design={Boolean(wrapperDesign)} data-queue-paused={player.paused}>{player.visible && <OverlayCanvas full appearance={wrapperDesign ?? player.donation?.appearance ?? appearance} donation={player.donation} analyser={player.analyser} progress={player.progress} active={player.speaking} speechClock={player.speechClock} words={player.words} currentTime={player.currentTime} exiting={player.exiting}/ >}{player.blocked && <button className="button" disabled={player.paused} onClick={player.resume}>{player.paused?'Waiting for Live to resume':'Enable overlay audio'}</button>}</div>;
}
