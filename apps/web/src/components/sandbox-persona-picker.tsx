'use client';

import {useEffect,useMemo,useRef,useState} from 'react';
import {Check,Search,X} from 'lucide-react';
import type {SandboxPersonaPreset} from '@/lib/speech-sandbox';
import type {AnalysisLanguage} from '@/lib/donation-analysis';
import {DialogTourLauncher} from './tours/dialog-tour-launcher';
import {SandboxPersonaAvatar} from './sandbox-persona-avatar';
import {keepDialogTabInside,lockWorkspaceScroll,restoreWorkspaceDialogFocus} from './workspace-dialog-focus';

const languages=[['en','English'],['pl','Polish'],['de','German'],['fr','French'],['it','Italian'],['sv','Swedish'],['es','Spanish']] as const;

/** A draft-only character browser. Opening or inspecting a card never calls a model. */
export function SandboxPersonaPicker({presets,selectedId,language,onChoose,onClose}:{presets:SandboxPersonaPreset[];selectedId:string|null;language:Exclude<AnalysisLanguage,'auto'>;onChoose:(preset:SandboxPersonaPreset)=>void;onClose:()=>void}){
  const dialog=useRef<HTMLDialogElement>(null),header=useRef<HTMLElement>(null),search=useRef<HTMLInputElement>(null),focusFrame=useRef(0);
  const [query,setQuery]=useState(''),[previewId,setPreviewId]=useState(selectedId??presets[0]?.id??''),[promptLanguage,setPromptLanguage]=useState(language);
  const filtered=useMemo(()=>{const value=query.trim().toLocaleLowerCase();return presets.filter(preset=>[preset.name,preset.inspired_by,preset.summary,...preset.tags].join(' ').toLocaleLowerCase().includes(value));},[presets,query]);
  const preview=filtered.find(preset=>preset.id===previewId)??filtered[0];
  function revealFocusedControl(){
    cancelAnimationFrame(focusFrame.current);
    focusFrame.current=requestAnimationFrame(()=>{
      const element=dialog.current,heading=header.current,control=document.activeElement;
      if(!element?.open||!heading||!(control instanceof HTMLElement)||!element.contains(control)||heading.contains(control))return;
      const bounds=element.getBoundingClientRect(),field=control.getBoundingClientRect();
      const top=Math.max(0,bounds.top,heading.getBoundingClientRect().bottom)+8,bottom=Math.min(innerHeight,bounds.bottom)-8;
      // Native focus scrolling can put a control underneath the sticky heading.
      // Measure after it finishes, including nested gallery scrolling and wraps.
      if(field.top<top)element.scrollTop+=field.top-top;
      else if(field.bottom>bottom)element.scrollTop+=field.bottom-bottom;
    });
  }
  useEffect(()=>{
    const previous=document.activeElement instanceof HTMLElement?document.activeElement:null,element=dialog.current,returnUrl=window.location.href;
    const syncInset=()=>{if(element&&header.current)element.style.scrollPaddingTop=`${header.current.getBoundingClientRect().height+12}px`;revealFocusedControl();};
    const observer=new ResizeObserver(syncInset);
    if(header.current)observer.observe(header.current);if(element)observer.observe(element);
    const unlock=lockWorkspaceScroll();element?.showModal();syncInset();search.current?.focus();window.addEventListener('resize',syncInset);
    return()=>{cancelAnimationFrame(focusFrame.current);observer.disconnect();window.removeEventListener('resize',syncInset);element?.close();unlock();restoreWorkspaceDialogFocus(previous,returnUrl);};
  },[]);
  return <dialog id="sandbox-persona-picker" ref={dialog} className="sandbox-persona-dialog" aria-labelledby="sandbox-persona-title" aria-describedby="sandbox-persona-description" onFocusCapture={revealFocusedControl} onCancel={event=>{if(event.target===event.currentTarget){event.preventDefault();onClose();}}} onKeyDown={event=>{
    if(event.key!=='Tab'||(event.target instanceof Element&&event.target.closest('dialog')!==event.currentTarget))return;
    if(keepDialogTabInside(event.currentTarget,event.shiftKey))event.preventDefault();
  }} onClick={event=>{if(event.target!==event.currentTarget)return;const bounds=event.currentTarget.getBoundingClientRect();if(event.clientX<bounds.left||event.clientX>bounds.right||event.clientY<bounds.top||event.clientY>bounds.bottom)onClose();}}>
    <header ref={header} className="sandbox-persona-dialog-header"><div><span className="eyebrow">SANDBOX CHARACTERS</span><h2 id="sandbox-persona-title">Choose a test persona</h2><p id="sandbox-persona-description">Fictional chat personas with exaggerated strengths and flaws. Choose a personality for this private test.</p></div><DialogTourLauncher dialogId="sandbox-persona-picker"/><button type="button" className="icon-button" aria-label="Close persona browser" onClick={onClose}><X size={20}/></button></header>
    <div className="sandbox-persona-dialog-body">
      <div className="sandbox-persona-browse"><label className="sandbox-persona-search"><Search size={17}/><span className="sr-only">Search test personas</span><input ref={search} aria-label="Search test personas" value={query} maxLength={100} placeholder="Search a name or vibe" onChange={event=>setQuery(event.target.value)}/></label><p className="sandbox-persona-count" role="status">{filtered.length} of {presets.length} characters · inspect a card, then choose</p>
        <div className="sandbox-persona-cards" role="group" aria-label="Fictional persona presets">{filtered.map(preset=><button type="button" key={preset.id} className={`sandbox-persona-card${preview?.id===preset.id?' is-previewed':''}`} aria-pressed={preview?.id===preset.id} onClick={()=>setPreviewId(preset.id)}><SandboxPersonaAvatar id={preset.avatar.id} label={`${preset.name} fictional avatar`}/><span><strong>{preset.name}</strong><span>{preset.tags.slice(0,2).join(' · ')}</span></span>{selectedId===preset.id&&<Check size={15} aria-label="Current test persona"/>}</button>)}</div>
        {!filtered.length&&<div className="sandbox-persona-no-results"><p>No matching character. Try a character name or a vibe such as competitive, warm or chaotic.</p><button type="button" className="button small spaced" onClick={()=>{setQuery('');search.current?.focus();}}>Clear search</button></div>}
      </div>
      {preview&&<section className="sandbox-persona-detail" aria-label="Persona preview"><div className="sandbox-persona-detail-heading"><SandboxPersonaAvatar id={preview.avatar.id} label={`${preview.name} fictional avatar`}/><div><span className="tag">FICTIONAL PRESET</span><h3>{preview.name}</h3></div></div><p className="sandbox-persona-description">{preview.summary}</p><div className="sandbox-persona-traits"><div><h4>At their best</h4><ul>{preview.strengths.map(trait=><li key={trait}>{trait}</li>)}</ul></div><div><h4>Rough edges</h4><ul>{preview.rough_edges.map(trait=><li key={trait}>{trait}</li>)}</ul></div></div><div className="sandbox-persona-languages" aria-label="Supported persona languages">{languages.map(([id,name])=><span key={id} lang={id}>{name}</span>)}</div><details className="sandbox-persona-prompt"><summary>Inspect the translated prompt</summary><label>Preview prompt language<select aria-label="Preview persona prompt language" value={promptLanguage} onChange={event=>setPromptLanguage(event.target.value as typeof promptLanguage)}>{languages.map(([id,name])=><option key={id} value={id}>{name}</option>)}</select></label><p className="sandbox-persona-prompt-text" lang={promptLanguage}>{preview.prompts[promptLanguage]}</p><p>Preview only. Replies follow the language selected in your sandbox.</p></details><button type="button" className="button primary sandbox-persona-use" onClick={()=>onChoose(preview)}>Use {preview.name}</button><p className="sandbox-persona-choice-note">Enables AI replies for this test. Your model, speech voice and live personality stay as selected. No model download or saved persona is created.</p></section>}
    </div>
  </dialog>;
}
