'use client';
import {useEffect, useId, useRef, useState, type ReactNode} from 'react';
import {ArrowDown, ArrowUp, AtSign, BadgeDollarSign, Captions, ChevronDown, Clock3, Film, Heading, IdCard, Image as ImageIcon, LetterText, Minus, PanelBottom, Plus, Radio, Sticker, Timer, Trash2, Undo2} from 'lucide-react';
import type {Appearance} from '@/lib/api';
import {blockGroups,blockNames,layoutNames,overlayBlockDefaults,sideGraphic,stickerNames,type OverlayBlock} from '@/lib/overlay-blocks';
import {overlayTextOptions} from '@/lib/overlay-options';
import {defaultAppearance} from '@/lib/streamer-defaults';
import {OverlayAvatarPicker,builtInAvatarPatch} from './overlay-avatar-picker';
import {avatarGifType,avatarImageTypes,prepareAvatarAsset} from './avatar-assets';
import {TalkingHeadEditor} from './talking-head';
import './overlay-blocks.css';

const blockIcons={visual:ImageIcon,supporter:LetterText,message:Captions,headline:Heading,divider:Minus,sticker:Sticker,note:PanelBottom,amount:BadgeDollarSign,event:Radio,initials:IdCard,channel:AtSign,timestamp:Clock3,progress:Timer};
const blockHints:Record<OverlayBlock,string>={
  visual:'An avatar, your own artwork or an audio meter',supporter:'The sender’s name and tip',message:'The words being spoken',
  headline:'A title you write',divider:'A line between blocks',sticker:'Your artwork or a built-in icon',
  note:'A short sign-off',amount:'The tip in its original currency',event:'A label for donations or replies',
  initials:'Letters from the sender’s name',channel:'Your channel name or handle',timestamp:'When the alert arrived',progress:'How much of the alert has played',
};

export function OverlayBlocksEditor({appearance,initialBlock,onChange,preview,onDone,previewReply,setPreviewReply}:{
  appearance:Appearance; initialBlock?:OverlayBlock; onChange:(patch:Partial<Appearance>)=>void; preview:(reply:boolean)=>ReactNode; onDone:()=>void;
  previewReply:boolean; setPreviewReply:(reply:boolean)=>void;
}){
  const style={...overlayBlockDefaults,...appearance};
  const [editing,setEditing]=useState<OverlayBlock|null>(initialBlock??null);
  const [adding,setAdding]=useState(false);
  const [removed,setRemoved]=useState<{id:OverlayBlock;index:number}|null>(null);
  const [previousBlocks,setPreviousBlocks]=useState<OverlayBlock[]|null>(null);
  const [status,setStatus]=useState(''),[uploading,setUploading]=useState<'sticker'|'visual'|null>(null);
  const [graphicStatus,setGraphicStatus]=useState<{message:string;error?:boolean}|null>(null);
  const uploadVersion=useRef(0);
  const graphicInput=useRef<HTMLInputElement>(null);
  const graphicType=useRef<'image'|'gif'>('image');
  const list=useRef<HTMLOListElement>(null);
  const addButton=useRef<HTMLButtonElement>(null);
  const prefix=useId();
  useEffect(()=>()=>{uploadVersion.current++;},[]);
  const order=style.block_order, editor=editing && order.includes(editing)?editing:null;
  const graphic=sideGraphic(style.block_layout,style.width,order);
  const rows:OverlayBlock[]=graphic?[graphic,...order.filter(id=>id!==graphic)]:order;
  const available=(Object.keys(blockNames) as OverlayBlock[]).filter(id=>!order.includes(id));
  function focusRow(id:OverlayBlock){
    requestAnimationFrame(()=>list.current?.querySelector<HTMLButtonElement>(`[data-edit-block="${id}"]`)?.focus());
  }
  useEffect(()=>{
    if(!initialBlock)return;
    const frame=requestAnimationFrame(()=>list.current?.querySelector<HTMLButtonElement>(`[data-edit-block="${initialBlock}"]`)?.focus());
    return ()=>cancelAnimationFrame(frame);
  },[initialBlock]);
  function edit(id:OverlayBlock,focus=false){
    setEditing(id);
    setAdding(false);
    if(focus)focusRow(id);
  }
  function add(id:OverlayBlock){
    setPreviousBlocks(null);
    onChange({block_order:[...order,id]});
    if(removed?.id===id)setRemoved(null);
    setStatus(blockNames[id]+' added.');
    edit(id,true);
  }

  function move(id:OverlayBlock,direction:number){
    const neighbor=rows[rows.indexOf(id)+direction], next=[...order];
    const from=order.indexOf(id), to=order.indexOf(neighbor);
    [next[from],next[to]]=[next[to],next[from]];
    setPreviousBlocks(null);onChange({block_order:next});
    setStatus(`${blockNames[id]} moved ${direction<0?'up':'down'}.`);
  }
  function remove(id:OverlayBlock){
    if(order.length<=1)return;
    if(id===uploading){uploadVersion.current++;setUploading(null);}
    if(id==='visual')setGraphicStatus(null);
    setPreviousBlocks(null);setRemoved({id,index:order.indexOf(id)});
    setEditing(null);
    onChange({block_order:order.filter(block=>block!==id)});
    focusRow(rows[rows.indexOf(id)+1]??rows[rows.indexOf(id)-1]);
    setStatus(`${blockNames[id]} removed.`);
  }
  function restore(){
    if(!removed||order.includes(removed.id))return;
    const restored=[...order];
    restored.splice(removed.index,0,removed.id);
    onChange({block_order:restored});
    setRemoved(null);setStatus(blockNames[removed.id]+' restored.');edit(removed.id,true);
  }
  function startWithMessage(){
    uploadVersion.current++;setUploading(null);setGraphicStatus(null);
    setPreviousBlocks([...order]);setRemoved(null);onChange({block_order:['message']});
    setStatus('Only the spoken message is showing.');edit('message',true);
  }
  function chooseGraphic(kind:'image'|'gif'){
    if(!graphicInput.current)return;
    graphicType.current=kind;
    graphicInput.current.accept=kind==='gif'?avatarGifType:avatarImageTypes;
    graphicInput.current.click();
  }
  async function upload(file?:File,kind:'sticker'|'image'|'gif'='sticker'){
    if(!file)return;
    const version=++uploadVersion.current;
    setUploading(kind==='sticker'?'sticker':'visual');
    if(kind==='sticker')setStatus('');
    else setGraphicStatus(null);
    try {
      if(kind==='gif'&&file.type!==avatarGifType)throw new Error('Choose a GIF file for Upload GIF.');
      if(kind==='image'&&file.type===avatarGifType)throw new Error('Use Upload GIF to keep the animation.');
      const asset=await prepareAvatarAsset(file);
      if(version!==uploadVersion.current)return;
      if(kind==='sticker'){onChange({sticker_asset:asset});setStatus('Sticker ready in this design.');}
      else{
        onChange({custom_assets:[asset],visualizer:'avatar'});
        setGraphicStatus({message:kind==='gif'?'Your GIF is in the draft preview.':'Your image is in the draft preview.'});
      }
    } catch (error){
      if(version!==uploadVersion.current)return;
      const message=error instanceof Error?error.message:'Choose another image.';
      if(kind==='sticker')setStatus(message);
      else setGraphicStatus({message,error:true});
    } finally {if(version===uploadVersion.current)setUploading(null);}
  }
  function textField(id:'headline'|'note'){
    const key=id==='headline'?'headline_text':'note_text',max=id==='headline'?80:120;
    return <>
      <label>{id==='headline'?'Headline text':'Footer text'}<input value={style[key]} maxLength={max} placeholder={overlayBlockDefaults[key]} onChange={e=>onChange({[key]:e.target.value})}/></label>
      <div className="overlay-block-tokens">
        {(['name','amount'] as const).map(token=><button type="button" key={token} className="button small" disabled={style[key].length+token.length+5>max} onClick={()=>onChange({[key]:`${style[key]}${style[key].endsWith(' ')||!style[key]?'':' '}{{${token}}}`})}>Insert {token==='name'?'supporter name':'amount'}</button>)}
      </div>
    </>;
  }

  function blockSettings(editor:OverlayBlock){
    return <>
      {editor==='visual'&&<>
        <label>Graphic<select value={style.visualizer} disabled={uploading==='visual'} onChange={e=>{setGraphicStatus(null);onChange({visualizer:e.target.value});}}>
          <option value="avatar">Talking avatar</option><option value="bars">Voice bars</option><option value="circle">Pulse circle</option><option value="waveform">Frequency spectrum</option>
        </select></label>
        {style.visualizer==='avatar'&&<OverlayAvatarPicker label="Block avatar" appearance={appearance} onSelect={avatar=>{
          if(uploading==='visual'){uploadVersion.current++;setUploading(null);}
          setGraphicStatus(null);onChange(builtInAvatarPatch(appearance,avatar));
        }}/>}
        <section className="overlay-graphic-media" aria-label="Custom graphic">
          <strong>Use your own media</strong>
          <div className="overlay-graphic-actions">
            <button type="button" className="button small" disabled={Boolean(uploading)} onClick={()=>chooseGraphic('image')}><ImageIcon size={15}/>Upload image</button>
            <button type="button" className="button small" disabled={Boolean(uploading)} onClick={()=>chooseGraphic('gif')}><Film size={15}/>Upload GIF</button>
            <TalkingHeadEditor style={{...defaultAppearance,...appearance}} mediaFirst disabled={Boolean(uploading)} update={patch=>{
              onChange({...patch,visualizer:'avatar'});
              setGraphicStatus({message:'Your talking head is in the draft preview.'});
            }}/>
          </div>
          <input ref={graphicInput} type="file" accept={avatarImageTypes} hidden disabled={Boolean(uploading)} onChange={event=>{
            const file=event.target.files?.[0];event.target.value='';void upload(file,graphicType.current);
          }}/>
          <p className="overlay-timing-note">Use one picture or GIF, or build a voice-reactive head from two to four poses. GIFs can be up to 1 MB and 1024 × 1024 px.</p>
          {appearance.custom_assets.length>1&&<p className="overlay-timing-note">Uploading a single file replaces the poses in this draft.</p>}
          {uploading==='visual'&&<p role="status">Preparing media…</p>}
          {graphicStatus&&<p role={graphicStatus.error?'alert':'status'} className={graphicStatus.error?'error-text':undefined}>{graphicStatus.message}</p>}
        </section>
      </>}
      {editor==='supporter'&&<label>Show<select value={style.supporter_format} onChange={e=>onChange({supporter_format:e.target.value as Appearance['supporter_format']})}><option value="full">Name and amount</option><option value="name">Name only</option><option value="amount">Amount only</option></select></label>}
      {(editor==='headline'||editor==='note')&&textField(editor)}
      {editor==='message'&&<>
        <label>Text reveal<select value={style.text_animation??'words'} onChange={e=>onChange({text_animation:e.target.value as Appearance['text_animation']})}>
          {overlayTextOptions.map(([id,name])=><option key={id} value={id}>{name}</option>)}
        </select></label>
        <div className="overlay-block-controls"><label>Caption color<input type="color" value={style.caption_color??'#ffffff'} onChange={e=>onChange({caption_color:e.target.value})}/></label><button className="button small" type="button" disabled={!style.caption_color} onClick={()=>onChange({caption_color:null})}>Use typography color</button></div>
      </>}
      {editor==='divider'&&<label>Divider style<select value={style.divider_style} onChange={e=>onChange({divider_style:e.target.value as Appearance['divider_style']})}><option value="line">Solid line</option><option value="dash">Dashed line</option><option value="gradient">Fade at edges</option></select></label>}
      {editor==='amount'&&<label>Amount badge style<select value={style.amount_style} onChange={e=>onChange({amount_style:e.target.value as Appearance['amount_style']})}><option value="pill">Pill</option><option value="ticket">Ticket</option><option value="plain">Plain text</option></select></label>}
      {editor==='event'&&<div className="overlay-block-controls">
        <label>Donation label<input maxLength={36} placeholder={overlayBlockDefaults.event_donation_text} value={style.event_donation_text} onChange={e=>onChange({event_donation_text:e.target.value})}/></label>
        <label>Reply label<input maxLength={36} placeholder={overlayBlockDefaults.event_reply_text} value={style.event_reply_text} onChange={e=>onChange({event_reply_text:e.target.value})}/></label>
      </div>}
      {editor==='initials'&&<label>Initials frame<select value={style.initials_shape} onChange={e=>onChange({initials_shape:e.target.value as Appearance['initials_shape']})}><option value="circle">Circle</option><option value="rounded">Rounded square</option><option value="square">Square</option></select></label>}
      {editor==='channel'&&<label>Channel name or handle<input maxLength={48} placeholder={overlayBlockDefaults.channel_text} value={style.channel_text} onChange={e=>onChange({channel_text:e.target.value})}/></label>}
      {editor==='timestamp'&&<label>Time format<select value={style.timestamp_format} onChange={e=>onChange({timestamp_format:e.target.value as Appearance['timestamp_format']})}><option value="24h">24 hour</option><option value="12h">12 hour with AM/PM</option></select></label>}
      {editor==='progress'&&<><label>Progress style<select value={style.progress_style} onChange={e=>onChange({progress_style:e.target.value as Appearance['progress_style']})}><option value="bar">Continuous bar</option><option value="segments">Segmented bar</option></select></label><p className="overlay-timing-note">Follows the voice during speech and the display time for silent alerts.</p></>}
      {editor==='sticker'&&<div className="overlay-block-upload">
        <div className="overlay-block-controls"><label>Built-in sticker<select value={style.sticker_icon} onChange={e=>onChange({sticker_icon:e.target.value as Appearance['sticker_icon']})}>{Object.entries(stickerNames).map(([id,name])=><option key={id} value={id}>{name}</option>)}</select></label>
        <label>Sticker size <output>{style.sticker_size} px</output><input aria-label="Sticker size" type="range" min="24" max="160" value={style.sticker_size} onChange={e=>onChange({sticker_size:+e.target.value})}/></label></div>
        <label>Upload sticker image or GIF<input type="file" accept="image/png,image/jpeg,image/webp,image/gif" disabled={Boolean(uploading)} onChange={e=>{void upload(e.target.files?.[0]);e.target.value='';}}/></label>
        <p className="overlay-timing-note">GIFs can be up to 1 MB and 1024 × 1024 pixels. Reduced motion uses your built-in sticker.</p>
        {uploading==='sticker'&&<p role="status">Preparing sticker…</p>}
        {style.sticker_asset&&<><img alt="Your sticker" src={style.sticker_asset}/><button type="button" className="button small" onClick={()=>{if(uploading==='sticker'){uploadVersion.current++;setUploading(null);}onChange({sticker_asset:null});}}>Use built-in sticker</button></>}
      </div>}
    </>;
  }

  return <><div className="overlay-block-workbench">
    <section className="overlay-block-example">
      <div className="overlay-block-example-controls"><strong>Preview</strong><div role="group" aria-label="Preview alert type" className="overlay-block-kind" data-guide-navigation="block-preview-type">
        <button type="button" aria-pressed={!previewReply} aria-label="Preview donation" onClick={()=>setPreviewReply(false)}>Donation</button>
        <button type="button" aria-pressed={previewReply} aria-label="Preview AI reply" onClick={()=>setPreviewReply(true)}>AI reply</button>
      </div></div>
      <div className="overlay-block-preview" role="region" aria-label="Live block layout preview">{preview(previewReply)}</div>
    </section>
    <div className="overlay-block-editor">
    <fieldset><legend>Layout</legend><div className="overlay-block-layouts">
      {(Object.keys(layoutNames) as Array<keyof typeof layoutNames>).map(id=><button type="button" key={id} className="overlay-layout-option" aria-pressed={style.block_layout===id} onClick={()=>onChange({block_layout:id})}>
        <span className={'overlay-layout-diagram diagram-'+id} aria-hidden="true"><i/><span><b/><b/></span></span>
        {layoutNames[id]}
      </button>)}
    </div>{(style.block_layout==='media-left'||style.block_layout==='media-right')&&<p className="overlay-timing-note">{style.width<420?'This design is narrower than 420 px, so the blocks stack.':graphic?blockNames[graphic]+' stays on the '+(style.block_layout==='media-left'?'left.':'right.'):'Add a visualizer, sticker or initials to place a graphic on the side.'}</p>}
      {previousBlocks?<button type="button" className="text-button" onClick={()=>{
        onChange({block_order:previousBlocks});setPreviousBlocks(null);setEditing(null);setStatus('Previous blocks restored.');focusRow(previousBlocks[0]);
      }}><Undo2 size={14}/>Restore previous blocks</button>:!(order.length===1&&order[0]==='message')&&
        <button type="button" className="text-button" onClick={startWithMessage}>Start with just a message</button>}
    </fieldset>
    <section aria-label="Blocks in this design">
    <div className="overlay-block-heading"><h3>Blocks in this design</h3>
      <button type="button" ref={addButton} className="button small" aria-expanded={adding} aria-controls={adding?prefix+'-choices':undefined} disabled={!available.length} title={available.length?undefined:'Every block is already in this design'} onClick={()=>setAdding(!adding)}><Plus size={15}/>Add a block</button>
    </div>
    {adding&&available.length>0&&<div className="overlay-block-categories" id={prefix+'-choices'} role="group" aria-label="Available blocks" onKeyDown={event=>{
      if(event.key==='Escape'){event.preventDefault();event.stopPropagation();setAdding(false);addButton.current?.focus();}
    }}>
      {Object.entries(blockGroups).map(([group,ids])=>{
        const choices=ids.filter(id=>available.includes(id));
        return choices.length>0&&<div key={group} role="group" aria-label={group}><h4>{group}</h4><div className="overlay-block-palette">
          {choices.map(id=>{const Icon=blockIcons[id];return <button type="button" key={id} aria-label={'Add '+blockNames[id]} aria-describedby={prefix+'-hint-'+id} onClick={()=>add(id)}><Icon size={17} aria-hidden="true"/><span>{blockNames[id]}<small id={prefix+'-hint-'+id}>{blockHints[id]}</small></span></button>;})}
        </div></div>;
      })}
    </div>}
    <ol ref={list} className="overlay-block-list" aria-label="Overlay block order">
      {rows.map((id,i)=>{const Icon=blockIcons[id];const selected=editor===id;return <li key={id} className="overlay-block-row">
        <button type="button" className="overlay-block-select" aria-label={'Edit '+blockNames[id]} data-edit-block={id}
          aria-expanded={selected} aria-controls={selected?prefix+'-settings':undefined} onClick={()=>selected?setEditing(null):edit(id)}>
          <Icon size={17} aria-hidden="true"/><span>{blockNames[id]}</span><ChevronDown size={15} aria-hidden="true"/>
        </button>
        {selected&&<div className="overlay-block-settings" id={prefix+'-settings'} role="group" aria-label={'Settings for '+blockNames[id]}>
          {blockSettings(id)}
          <div className="overlay-block-row-actions">
            <button type="button" className="button small" aria-label={'Move '+blockNames[id]+' up'} disabled={i===0||Boolean(graphic)&&i===1} onClick={()=>move(id,-1)}><ArrowUp size={14}/>Up</button>
            <button type="button" className="button small" aria-label={'Move '+blockNames[id]+' down'} disabled={i===rows.length-1||id===graphic} onClick={()=>move(id,1)}><ArrowDown size={14}/>Down</button>
            <button type="button" className="text-button" aria-label={'Remove '+blockNames[id]} disabled={rows.length===1} title={rows.length===1?'Keep at least one visible block':'Remove block'} onClick={()=>remove(id)}><Trash2 size={14}/>Remove</button>
          </div>
        </div>}
      </li>;})}
    </ol>
    {removed&&!order.includes(removed.id)&&<button type="button" className="text-button overlay-restore-block" onClick={restore}><Undo2 size={14}/>Restore {blockNames[removed.id]}</button>}
    </section>
    <details className="overlay-block-spacing"><summary>Spacing</summary><div className="overlay-block-controls">
      <label>Panel padding <output>{style.panel_padding===null?'Automatic':style.panel_padding+' px'}</output><input aria-label="Panel padding" type="range" min="0" max="64" value={style.panel_padding??20} onChange={e=>onChange({panel_padding:+e.target.value})}/></label>
      <label>Space between blocks <output>{style.block_gap===null?'Automatic':style.block_gap+' px'}</output><input aria-label="Space between blocks" type="range" min="0" max="32" value={style.block_gap??8} onChange={e=>onChange({block_gap:+e.target.value})}/></label>
    </div>{(style.panel_padding!==null||style.block_gap!==null)&&<button type="button" className="text-button" onClick={()=>onChange({panel_padding:null,block_gap:null})}>Restore automatic spacing</button>}</details>
    {status&&<div role="status" className="muted">{status}</div>}
    </div>
  </div><div className="overlay-tools-done"><button type="button" className="button primary" disabled={Boolean(uploading)} onClick={onDone}>Done</button></div></>;
}
