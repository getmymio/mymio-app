'use client';
import {useWorkField} from '@/lib/studio-progress';

import {useRef,useState} from 'react';
import {chapterList,chapterTime,emptyChapters,locateChapter,availableChapterStarts,markKey,suggestChapters,type ChapterSettings} from '@/lib/studio-chapters';
import {parseVideoTime,type VideoCue,type VideoCut} from '@/lib/studio-video';
import './studio-publishing.css';

export function StudioChapters({sourceId,cuts,cues=[],settings=emptyChapters(),onChange}:{sourceId:string;cuts:VideoCut[];cues?:VideoCue[];settings?:ChapterSettings;onChange:(v:ChapterSettings)=>void}){
  const [at,setAt]=useWorkField(sourceId+':chapter-at',''),[title,setTitle]=useWorkField(sourceId+':chapter-title',''),[moving,setMoving]=useWorkField(sourceId+':chapter-moving','');
  const [feedback,setFeedback]=useState(''),[timeError,setTimeError]=useState('');
  const input=useRef<HTMLInputElement>(null),description=useRef<HTMLTextAreaElement>(null);
  const chapters=chapterList(cuts,settings);
  const visible=new Set(chapters.entries.map(entry=>entry.key));
  const unplaced=settings.marks.filter(m=>!visible.has(markKey(m)));
  const available=availableChapterStarts(chapters.entries.filter(c=>c.key!==moving).map(c=>c.second),chapters.duration);
  const firstGap=available[0];
  function update(v:ChapterSettings){setFeedback('');setTimeError('');onChange(v);}
  function reset(){setMoving('');setAt('');setTitle('');setTimeError('');}
  function remove(key:string,custom:boolean){
    const titles={...settings.titles};
    if(custom)delete titles[key];
    update({...settings,titles,hidden:custom?settings.hidden:[...settings.hidden,key],marks:custom?settings.marks.filter(m=>markKey(m)!==key):settings.marks});
    if(moving===key)reset();
  }
  function add(){
    const second=parseVideoTime(at);
    if(!Number.isInteger(second)||!available.some(gap=>second>=gap.first&&second<=gap.last)){
      setTimeError(firstGap?'Use a whole second at least ten seconds from the other chapters and the end. Try '+chapterTime(firstGap.first)+'.':'The chapter starts are too close. Remove a start or lengthen the edit.');
      input.current?.focus();
      return;
    }
    const anchor=locateChapter(cuts,second);
    if(!anchor||!title.trim())return;
    const marks=settings.marks.filter(m=>markKey(m)!==moving);
    if(marks.length>=200){setTimeError('This edit has 200 manual chapter starts. Remove one before adding another.');return;}
    const titles={...settings.titles};
    if(moving)delete titles[moving];
    delete titles[markKey(anchor)];
    update({...settings,titles,marks:[...marks,{...anchor,title:title.trim()}]});
    setFeedback((moving?'Moved':'Added')+' chapter at '+chapterTime(second)+'.');reset();
    input.current?.focus();
  }
  async function copy(){
    try{await navigator.clipboard.writeText(chapters.text);setFeedback('Chapters copied. Paste them into your YouTube description.');}
    catch{description.current?.focus();description.current?.select();setFeedback('Chapter text selected. Use your usual Copy shortcut.');}
  }
  function suggest(){
    const suggestion=suggestChapters(cuts,cues,settings);
    if(!suggestion){setFeedback('Your chapter list already uses the available starts and titles.');return;}
    update(suggestion.settings);
    setFeedback('Chapter draft updated. Review the times and names before copying.');
  }
  return <details className="sve-disclosure sve-channel-copy sve-chapters"><summary>YouTube chapters</summary>
    {chapters.duration<30?<p className="sve-field-help">Keep at least 30 seconds of footage to make three ten-second chapters. This edit is {chapterTime(chapters.duration)}.</p>:<>
      <button type="button" className="button small" onClick={suggest}>Suggest chapters</button>
      <p className="sve-field-help">Fill gaps using the cuts and captions. You can rename the chapters or set another start. Times follow the finished video.</p>
      {chapters.entries.map(c=><div key={c.key} className="sve-chapter-row">
        <time>{chapterTime(c.second)}</time><label className="sr-only" htmlFor={'chapter-'+c.key}>Chapter title at {chapterTime(c.second)}</label>
        <input id={'chapter-'+c.key} maxLength={110} placeholder="Chapter title" value={c.title} onChange={e=>update({...settings,titles:{...settings.titles,[c.key]:e.target.value}})}/>
        {c.second>0&&<button type="button" className="text-button" aria-label={'Remove chapter at '+chapterTime(c.second)} onClick={()=>remove(c.key,c.custom)}>Remove</button>}
      </div>)}
      {settings.hidden.length>0&&<button type="button" className="text-button" onClick={()=>update({...settings,hidden:[]})}>Restore cut chapters</button>}
      {unplaced.length>0&&<div className="sve-chapter-recovery"><strong>Chapter starts to review</strong><p>These starts moved outside their cuts or too close to another chapter.</p>
        {unplaced.map(mark=>{const key=markKey(mark),name=settings.titles[key]??mark.title;return <div key={key}><span>{name}</span>
          <button type="button" className="text-button" disabled={!firstGap} aria-label={'Move '+name} onClick={()=>{setMoving(key);setTitle(name);setAt(firstGap?chapterTime(firstGap.first):'');setTimeError('');setFeedback('');input.current?.focus();}}>Set new time</button>
          <button type="button" className="text-button" aria-label={'Remove '+name} onClick={()=>remove(key,true)}>Remove</button></div>;})}</div>}
      {firstGap?<form className="sve-chapter-add" onSubmit={e=>{e.preventDefault();add();}}>
        <label>Finished video time<input ref={input} placeholder={chapterTime(firstGap.first)} value={at} onChange={e=>{setAt(e.target.value);setTimeError('');}} aria-invalid={!!timeError} aria-describedby="sve-chapter-help"/></label>
        <label>New chapter title<input maxLength={110} value={title} onChange={e=>setTitle(e.target.value)}/></label>
        <button className="button small" type="submit" disabled={!at.trim()||!title.trim()}>{moving?'Move chapter':'Add chapter'}</button>
        {moving&&<button type="button" className="text-button" onClick={reset}>Cancel move</button>}
      </form>:null}
      {(firstGap||!chapters.ready||unplaced.length>0)&&<p id="sve-chapter-help" className="sve-field-help" role={timeError?'alert':undefined}>{timeError||(firstGap?'A chapter can start at '+chapterTime(firstGap.first)+'.':'Remove a chapter or extend the edit to make room for another start.')}</p>}
      {chapters.ready?<><label>Chapters for description<textarea ref={description} readOnly rows={Math.min(7,chapters.entries.length)} value={chapters.text}/></label>
        <button type="button" className="button" onClick={()=>void copy()}>Copy chapters</button></>:<p className="sve-field-help">{chapters.entries.length<3?'YouTube needs at least three chapters. '+chapters.entries.length+' of 3 chapter starts ready.':'Give each chapter a title to copy the list.'}</p>}
    </>}
    {feedback&&<p role="status">{feedback}</p>}
  </details>;
}
