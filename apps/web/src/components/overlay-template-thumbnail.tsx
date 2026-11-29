import type {CSSProperties} from 'react';
import type {OverlayTemplate} from '@/lib/overlay-templates';
import {Avatar} from './avatars';
import {overlayStickerIcons} from './overlay-blocks';
import './overlay-design-library.css';

export function OverlayTemplateThumbnail({template}:{template:OverlayTemplate}){
  const d=template.design;
  const avatar=d.visualizer==='avatar'&&d.block_order?.includes('visual');
  const Sticker=overlayStickerIcons[d.sticker_icon??'star'];
  const sideInitials=(d.block_layout==='media-left'||d.block_layout==='media-right')&&d.block_order?.includes('initials')
    &&!d.block_order.includes('sticker')&&!d.block_order.includes('visual');
  const initials=<span className={'mini-initials initials-'+d.initials_shape}>N</span>;
  return <span className={'template-swatch swatch-'+d.background_style} aria-hidden="true" style={{
    '--swatch-ink':d.caption_color,'--swatch-accent':d.accent,'--swatch-bg':d.background_color,
    '--swatch-radius':Math.min(12,(d.border_radius??12)*.4)+'px'
  } as CSSProperties}>
    <span className={'template-mini mini-'+d.block_layout+' mini-'+d.border_style}>
      {avatar?<Avatar id={d.avatar??'cat'} reducedMotion/>:
        d.block_order?.includes('visual')?<i className={'mini-visual mini-'+d.visualizer}>{[9,16,23,13,20,11,15].map((height,i)=><i style={{height}} key={i}/>)}</i>:
        d.block_order?.includes('sticker')?<i className="mini-star"><Sticker size={19}/></i>:sideInitials?initials:null}
      <span className={'mini-copy mini-font-'+d.font_family}>{d.block_order?.map(block=>{
        if(block==='headline'&&d.headline_text)return <small key={block}>{d.headline_text}</small>;
        if(block==='supporter')return <b key={block}>{d.supporter_format==='amount'?'£25':'Nova'}</b>;
        if(block==='amount'||block==='event'||block==='channel')return <small key={block} className={'mini-badge mini-'+block}>{block==='amount'?'£25':block==='event'?d.event_donation_text:d.channel_text}</small>;
        if(block==='initials'&&!sideInitials)return <span className={'mini-initials initials-'+d.initials_shape} key={block}>N</span>;
        if(block==='progress')return <i key={block} className={'mini-progress progress-'+d.progress_style}/>;
        if(block==='timestamp')return <small key={block} className="mini-time">{d.timestamp_format==='12h'?'3:46 PM':'15:46'}</small>;
        if(block==='divider')return <i key={block} className={'mini-divider divider-'+d.divider_style}/>;
        if(block==='note'&&d.note_text)return <small key={block} className="mini-note">{d.note_text.replaceAll('{{name}}','Nova').replaceAll('{{amount}}','£25')}</small>;
        if(block==='message')return <span className="mini-caption" key={block}><i/><i/></span>;
        return null;
      })}</span>
    </span>
  </span>;
}
