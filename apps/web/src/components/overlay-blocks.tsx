import {cloneElement, Fragment, memo, useEffect, useRef, type HTMLAttributes, type ReactElement} from 'react';
import {Clock3, Crown, Flame, Gamepad2, Gift, Heart, Mic, Sparkles, Star} from 'lucide-react';
import type {OverlayBlock, OverlayBlockAppearance} from '@/lib/overlay-blocks';
import {blockNames,overlayBlockDefaults,sideGraphic} from '@/lib/overlay-blocks';
import './overlay-blocks.css';

const icons={star:Star,heart:Heart,sparkles:Sparkles,crown:Crown,gamepad:Gamepad2,mic:Mic,gift:Gift,flame:Flame};
export {icons as overlayStickerIcons};

type Props={
  appearance:Required<OverlayBlockAppearance> & {width:number};
  donor:string;
  amount:string;
  reply:boolean;
  reduced:boolean;
  createdAt?:string;
  deliveredAt?:string;
  displaySeconds?:number;
  speechProgress?:number;
  visual:ReactElement<HTMLAttributes<HTMLElement>>;
  message:ReactElement<HTMLAttributes<HTMLElement>>;
  onEditBlock?:(block:OverlayBlock)=>void;
};

const clockFormats = {
  '24h':new Intl.DateTimeFormat(undefined,{hour:'2-digit',minute:'2-digit',hourCycle:'h23'}),
  '12h':new Intl.DateTimeFormat(undefined,{hour:'numeric',minute:'2-digit',hourCycle:'h12'}),
};
type EditProps=HTMLAttributes<HTMLElement>;
const AlertTime = memo(function AlertTime({value,format,edit}:{value?:string;format:'12h'|'24h';edit?:EditProps}){
  const time=value?Date.parse(value):NaN;
  return <div className="overlay-block-time" data-overlay-block="timestamp" {...edit}><Clock3 aria-hidden="true"/>
    {Number.isFinite(time)?<time dateTime={value}>{clockFormats[format].format(time)}</time>:'Time unavailable'}
  </div>;
});
const letters=new Intl.Segmenter(undefined,{granularity:'grapheme'});
const SupporterInitials = memo(function SupporterInitials({name,shape,edit}:{name:string;shape:string;edit?:EditProps}){
  const parts=name.trim().split(/\s+/u), words=parts.length>1?[parts[0],parts[parts.length-1]]:parts;
  const initials=words.map(word=>letters.segment(word)[Symbol.iterator]().next().value?.segment??'').join('').toLocaleUpperCase();
  return <div data-overlay-block="initials" {...edit}><span className={'overlay-block-initials shape-'+shape} aria-label={name}>{initials||'?'}</span></div>;
});

function PlaybackBar({speech,deliveredAt,seconds,reduced,style,edit}:{
  speech?:number;deliveredAt?:string;seconds?:number;reduced:boolean;style:'bar'|'segments';edit?:EditProps
}){
  const fill=useRef<HTMLSpanElement>(null);
  const hasSpeech=typeof speech==='number'&&Number.isFinite(speech);
  useEffect(()=>{
    if(hasSpeech||!deliveredAt||!seconds||!fill.current)return;
    const start=Date.parse(deliveredAt),duration=seconds*1000;
    if(!Number.isFinite(start)||!(duration>0))return;
    // A compositor animation follows the display window without another
    // requestAnimationFrame loop or React updates on silent OBS alerts.
    const animation=fill.current.animate([{transform:'scaleX(0)'},{transform:'scaleX(1)'}],{
      duration,easing:reduced?'steps(4,end)':'linear',fill:'both',
    });
    animation.currentTime=Math.max(0,Math.min(duration,Date.now()-start));
    return ()=>animation.cancel();
  },[hasSpeech,deliveredAt,seconds,reduced]);
  const fraction=hasSpeech?Math.max(0,Math.min(1,speech!)):.5;
  return <div className={'overlay-block-progress meter-'+style} data-overlay-block="progress" role="img"
    aria-label={hasSpeech?`Speech playback ${Math.round(fraction*100)}%`:'Alert playback progress'} {...edit}>
    <span ref={fill} style={{transform:`scaleX(${fraction})`}}/>
  </div>;
}

/** Keep the visualizer and timed caption as their original components wherever they are placed. */
export function OverlayBlocks({appearance,donor,amount,reply,reduced,createdAt,deliveredAt,displaySeconds,speechProgress,visual,message,onEditBlock}:Props){
  function label(text:string,fallback:string){
    return (text.trim()||fallback).replace(/\{\{(name|amount)\}\}/g,(_,token)=>token==='name'?donor:amount);
  }
  function render(block:OverlayBlock){
    // Interactive only inside the designer's idle sample. Keep the same block
    // roots so editing doesn't change text fitting, layout or OBS semantics.
    const edit:EditProps|undefined=onEditBlock?{
      role:'button',tabIndex:0,title:`Open settings for ${blockNames[block]}`,'aria-label':`Open settings for ${blockNames[block]}`,
      onClick:event=>{event.currentTarget.focus({preventScroll:true});onEditBlock(block);},
      onKeyDown:event=>{if(event.key==='Enter'||event.key===' '){event.preventDefault();onEditBlock(block);}},
    }:undefined;
    switch(block){
      case 'visual': return edit?cloneElement(visual,edit):visual;
      case 'message': return edit?cloneElement(message,edit):message;
      case 'supporter': return <div className="overlay-donor" data-overlay-block="supporter" {...edit}>
        {appearance.supporter_format!=='amount'&&donor}
        {appearance.supporter_format!=='name'&&<span>{appearance.supporter_format==='full'?' ':null}{reply?'AI reply':appearance.supporter_format==='amount'?amount:`sent ${amount}`}</span>}
      </div>;
      case 'headline': return <div className="overlay-block-headline" data-overlay-block="headline" {...edit}>{label(appearance.headline_text,overlayBlockDefaults.headline_text)}</div>;
      case 'note': return <div className="overlay-block-note" data-overlay-block="note" {...edit}>{label(appearance.note_text,overlayBlockDefaults.note_text)}</div>;
      case 'amount': return <div data-overlay-block="amount" {...edit}><span className={'overlay-block-amount amount-'+appearance.amount_style}>{reply?label(appearance.event_reply_text,overlayBlockDefaults.event_reply_text):amount}</span></div>;
      case 'event': return <div data-overlay-block="event" {...edit}><span className="overlay-block-event">{reply?label(appearance.event_reply_text,overlayBlockDefaults.event_reply_text):label(appearance.event_donation_text,overlayBlockDefaults.event_donation_text)}</span></div>;
      case 'channel': return <div className="overlay-block-channel" data-overlay-block="channel" {...edit}>{appearance.channel_text.trim()||overlayBlockDefaults.channel_text}</div>;
      case 'timestamp': return <AlertTime value={createdAt} format={appearance.timestamp_format} edit={edit}/>;
      case 'initials': return <SupporterInitials name={donor} shape={appearance.initials_shape} edit={edit}/>;
      case 'progress': return <PlaybackBar speech={speechProgress} deliveredAt={deliveredAt} seconds={displaySeconds} reduced={reduced} style={appearance.progress_style} edit={edit}/>;
      case 'divider': return <div className={'overlay-block-divider divider-'+appearance.divider_style} data-overlay-block="divider" aria-hidden={edit?undefined:true} {...edit}/>;
      case 'sticker': {
        const Icon=icons[appearance.sticker_icon];
        const image=appearance.sticker_asset;
        return <div className="overlay-block-sticker" data-overlay-block="sticker" aria-hidden={edit?undefined:true} {...edit}>
          {image && !(reduced&&image.startsWith('data:image/gif;'))
            ? <img src={image} alt="" width={appearance.sticker_size} height={appearance.sticker_size}/>
            : <Icon size={appearance.sticker_size} strokeWidth={1.8}/>}
        </div>;
      }
    }
  }
  const order=appearance.block_order;
  const graphic=sideGraphic(appearance.block_layout,appearance.width,order);
  if(graphic){
    return <div className={'overlay-block-split '+appearance.block_layout}>
      {render(graphic)}
      <div className="overlay-block-column">
        {order.filter(block=>block!==graphic).map(block=><Fragment key={block}>{render(block)}</Fragment>)}
      </div>
    </div>;
  }
  return <>{order.map(block=><Fragment key={block}>{render(block)}</Fragment>)}</>;
}
