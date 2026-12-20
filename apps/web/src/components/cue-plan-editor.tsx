'use client';

import {useRef, useState, type FormEvent} from 'react';
import {ArrowDown, ArrowUp, ClipboardList, Clock3, Copy, Plus, Trash2} from 'lucide-react';
import {ChatDialog} from './chat-dialog';
import {cueTemplates, emptyCue, emptyShowSetup, timeText, type Cue, type CuePlan} from './cue-cards-model';
import {CueShowSetupFields, preparedShowSetup} from './cue-show-setup';

export function CuePlanStarters({onChoose,onClose}: {onChoose:(plan:CuePlan)=>void; onClose:()=>void}) {
  return <ChatDialog id="cue-plan-starters" title="Create a show plan" eyebrow="Cue Cards" onClose={onClose}>
    <div className="cue-plan-starters">{cueTemplates.map(template=><button type="button" key={template.title} onClick={()=>onChoose(template.build())}>
      <ClipboardList size={21} aria-hidden="true"/><span><strong>{template.title}</strong><span>{template.description}</span></span>
    </button>)}</div>
  </ChatDialog>;
}

type DraftCue = Cue & {key: number};

export function CuePlanEditor({initial,scenes,saving,error,changed,onSave,onClose}: {
  initial:CuePlan; scenes:string[]; saving:boolean; error:string; changed:boolean;
  onSave:(plan:CuePlan)=>void; onClose:()=>void;
}) {
  const serial = useRef(initial.cues.length);
  const titleField = useRef<HTMLInputElement>(null);
  const cueTitleField = useRef<HTMLInputElement>(null);
  const [title,setTitle] = useState(initial.title);
  const [setup,setSetup] = useState(initial.setup??emptyShowSetup);
  const [items,setItems] = useState<DraftCue[]>(()=>initial.cues.map((item,key)=>({...item,key})));
  const [selected,setSelected] = useState(0);
  const [problem,setProblem] = useState('');
  const [discard,setDiscard] = useState(false);
  const index = items.findIndex(item=>item.key===selected);
  const current = items[index];
  const cues = items.map(({key:_,...item})=>item);
  const dirty = title!==initial.title || setup!==(initial.setup??emptyShowSetup) || JSON.stringify(cues)!==JSON.stringify(initial.cues);

  function patch(update: Partial<Cue>) {
    setItems(items.map(item=>item.key===selected?{...item,...update}:item));
    setProblem('');
  }

  function move(offset:number) {
    const destination = index + offset;
    if(destination<0||destination>=items.length)return;
    const next = [...items];
    [next[index],next[destination]] = [next[destination],next[index]];
    setItems(next);
  }

  function add() {
    const key=serial.current++;
    setItems([...items,{...emptyCue(),key}]);
    setSelected(key);
    requestAnimationFrame(()=>cueTitleField.current?.focus());
  }

  function remove() {
    if(items.length===1)return;
    const next = items.filter(item=>item.key!==selected);
    setItems(next);
    setSelected(next[Math.min(index,next.length-1)].key);
    setProblem('');
  }

  function close() {
    if(saving)return;
    if(dirty&&!discard){setDiscard(true);return;}
    onClose();
  }

  function submit(event: FormEvent, asCopy=false) {
    event.preventDefault();
    if(saving||(!asCopy&&changed))return;
    if(!title.trim()){
      setProblem('Give your show plan a name.');
      titleField.current?.focus();
      return;
    }
    const invalid = items.findIndex(item=>!item.title.trim()||item.seconds!==null&&(item.seconds<1||item.seconds>14400));
    if(invalid!==-1){
      setSelected(items[invalid].key);
      setProblem(items[invalid].title.trim()?'Set a time between 1 second and 4 hours, or turn off the segment timer.':'Give each segment a name.');
      requestAnimationFrame(()=>cueTitleField.current?.focus());
      return;
    }
    setProblem('');
    const savedTitle = asCopy ? `${title.trim().slice(0,93)} (copy)` : title.trim();
    const savedCues = cues.map(item=>({...item,title:item.title.trim(),...(asCopy?{id:undefined}:{})}));
    try{onSave({id:asCopy?undefined:initial.id,title:savedTitle,cues:savedCues,setup:preparedShowSetup(setup)});}
    catch(error){setProblem(error instanceof Error?error.message:'Check your saved show setup.');}
  }

  return <ChatDialog id="cue-plan-editor" title={initial.id?'Edit show plan':'Set up your show'} eyebrow="Cue Cards" onClose={close}>
    <form className="cue-plan-form" noValidate onSubmit={event=>submit(event)}>
      <label>Plan name<input ref={titleField} value={title} maxLength={100} onChange={event=>{setTitle(event.currentTarget.value);setProblem('');}}/></label>
      <div className="cue-plan-grid">
        <section className="cue-plan-order" aria-label="Segment order">
          <div className="cue-inline-head"><h3>Segments</h3><button type="button" className="button small" disabled={items.length>=60} onClick={add}><Plus size={15} aria-hidden="true"/> Add segment</button></div>
          <ol>{items.map((item,slot)=><li key={item.key}><button type="button" aria-pressed={item.key===selected} onClick={()=>setSelected(item.key)}>
            <span className="cue-segment-index">{slot+1}</span><span>{item.title.trim()||'Untitled segment'}</span>
            {item.seconds!==null&&item.seconds>0&&<small>{timeText(item.seconds)}</small>}
          </button></li>)}</ol>
          <div className="cue-row cue-reorder"><button type="button" className="button small" disabled={!index} onClick={()=>move(-1)}><ArrowUp size={14} aria-hidden="true"/> Move up</button><button type="button" className="button small" disabled={index===items.length-1} onClick={()=>move(1)}><ArrowDown size={14} aria-hidden="true"/> Move down</button></div>
        </section>
        {current&&<section className="cue-plan-fields" aria-label={`Edit segment ${index+1}`}>
          <div className="cue-inline-head"><h3>Segment {index+1}</h3><button type="button" className="text-button" disabled={items.length===1} onClick={remove}><Trash2 size={15} aria-hidden="true"/> Remove</button></div>
          <label>Segment name<input ref={cueTitleField} value={current.title} maxLength={100} onChange={event=>patch({title:event.currentTarget.value})}/></label>
          <label>Talking points<textarea value={current.notes} rows={4} maxLength={2400} placeholder="What do you want to cover?" onChange={event=>patch({notes:event.currentTarget.value})}/></label>
          <details className="cue-details"><summary>Teleprompter script</summary><label>Script for this segment<textarea value={current.script??''} rows={5} maxLength={5000} placeholder="Write what you want to say word for word." onChange={event=>patch({script:event.currentTarget.value})}/></label></details>
          <label className="cue-check"><input type="checkbox" checked={current.seconds!==null} onChange={event=>patch({seconds:event.currentTarget.checked?60:null})}/> Set a time target</label>
          {current.seconds!==null&&<div className="cue-duration"><Clock3 size={17} aria-hidden="true"/>
            <label>Minutes<input type="number" min={0} max={240} step={1} value={Math.floor(current.seconds/60)} onChange={event=>patch({seconds:60*Math.min(240,Math.max(0,Math.floor(Number(event.currentTarget.value)||0)))+current.seconds!%60})}/></label>
            <label>Seconds<input type="number" min={0} max={59} step={1} value={current.seconds%60} onChange={event=>patch({seconds:current.seconds!-current.seconds!%60+Math.min(59,Math.max(0,Math.floor(Number(event.currentTarget.value)||0)))})}/></label>
          </div>}
          <label>OBS scene<select aria-label="OBS scene" value={current.scene??''} onChange={event=>patch({scene:event.currentTarget.value||null})}>
            <option value="">Keep the current scene</option>
            {current.scene&&!scenes.includes(current.scene)&&<option value={current.scene}>{current.scene} · unavailable</option>}
            {scenes.map(scene=><option key={scene} value={scene}>{scene}</option>)}
          </select></label>
          <p className="cue-field-note">{scenes.length?'Scene changes apply only when you turn them on for a show.':'Connect OBS in Streamer to choose a scene.'}</p>
        </section>}
      </div>
      <CueShowSetupFields value={setup} scenes={scenes} onChange={setSetup}/>
      {(problem||error)&&<p className="cue-error" role="alert">{problem||error}</p>}
      {changed&&<p className="cue-error" role="alert">This plan changed in another window. Save your draft as a new plan, or reopen the updated plan.</p>}
      {discard&&<div className="cue-confirm" role="status"><p>Discard these unsaved changes?</p><button className="button small" type="button" onClick={()=>setDiscard(false)}>Keep editing</button><button className="button small" type="button" onClick={onClose}>Discard changes</button></div>}
      <div className="cue-row cue-plan-actions">
        <button type="button" className="button" disabled={saving} onClick={close}>Cancel</button>
        {changed&&<button type="button" className="button" disabled={saving} onClick={event=>submit(event,true)}><Copy size={16} aria-hidden="true"/> Save as new plan</button>}
        <button type="submit" className="button primary" disabled={saving||changed}>{saving?'Saving…':'Save plan'}</button>
      </div>
    </form>
  </ChatDialog>;
}
