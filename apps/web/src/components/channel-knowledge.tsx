'use client';

import {useEffect,useRef,useState} from 'react';
import {streamControlApi as api} from '@/lib/stream-control-api';

const endpoint='/api/chat/channel-knowledge';
const languages=[['all','Any reply language'],['en','English'],['pl','Polish'],['de','German'],['fr','French'],['it','Italian'],['sv','Swedish'],['es','Spanish']] as const;
type Language=(typeof languages)[number][0];
type Card={id:string|null;title:string;answer:string;language:Language;aliases:string[]};
type Library={revision:number;enabled:boolean;cards:(Card&{id:string})[];limit:number};
type DraftCard=Omit<Card,'aliases'>&{key:string;phrases:string};
type Draft={enabled:boolean;cards:DraftCard[]};

function toDraft(library:Library):Draft {
  return {enabled:library.enabled,cards:library.cards.map(({aliases,...card})=>({...card,key:card.id,phrases:aliases.join('\n')}))};
}

function toCard(card:DraftCard):Card {
  return {id:card.id,title:card.title.trim(),answer:card.answer.trim(),language:card.language,
    aliases:card.phrases.split(/\r?\n/).map(line=>line.trim()).filter(Boolean)};
}

function savedMatches(library:Library,draft:Draft) {
  return library.enabled===draft.enabled&&library.cards.length===draft.cards.length&&draft.cards.every((row,index)=>{
    const card=toCard(row),saved=library.cards[index];
    return (card.id===null||card.id===saved.id)&&card.title===saved.title&&card.answer===saved.answer&&
      card.language===saved.language&&JSON.stringify(card.aliases)===JSON.stringify(saved.aliases);
  });
}

function problem(reason:unknown,fallback:string) {
  return reason instanceof Error?reason.message:fallback;
}

export function ChannelKnowledge({active,selected,replyLanguage}:{active:boolean;selected:boolean;replyLanguage?:string}) {
  const [library,setLibrary]=useState<Library|null>(null),[draft,setDraft]=useState<Draft|null>(null);
  const [selectedKey,setSelectedKey]=useState(''),[attempt,setAttempt]=useState(0);
  const [loadError,setLoadError]=useState(''),[error,setError]=useState(''),[notice,setNotice]=useState('');
  const [operation,setOperation]=useState<'save'|'check'|null>(null),[needsCheck,setNeedsCheck]=useState(false);
  const [latest,setLatest]=useState<Library|null>(null);
  const nextKey=useRef(0),titleInput=useRef<HTMLInputElement>(null);

  useEffect(()=>{
    if(!active||library)return;
    const controller=new AbortController();
    setLoadError('');
    api<Library>(endpoint,{signal:controller.signal}).then(value=>{
      if(controller.signal.aborted)return;
      setLibrary(value);
      setDraft(toDraft(value));
    }).catch(reason=>{
      if(!controller.signal.aborted)setLoadError(problem(reason,'The saved channel library could not be loaded.'));
    });
    return ()=>controller.abort();
  },[active,attempt,library]);

  useEffect(()=>{if(selectedKey)titleInput.current?.focus();},[selectedKey]);

  const selectedCard=draft?.cards.find(card=>card.key===selectedKey);
  const invalidCard=draft?.cards.find(row=>{
    const card=toCard(row);
    return !card.title||!card.answer||card.aliases.length>8||card.aliases.some(phrase=>Array.from(phrase).length>64);
  });
  const blocked=Boolean(operation||needsCheck||latest);
  const dirty=Boolean(library&&draft&&!savedMatches(library,draft));

  function updateSelected(values:Partial<Pick<DraftCard,'title'|'answer'|'language'|'phrases'>>) {
    setDraft(current=>current&&{...current,cards:current.cards.map(card=>card.key===selectedKey?{...card,...values}:card)});
  }

  function acceptSaved(value:Library,confirmation:string) {
    setLibrary(value);setDraft(toDraft(value));setLatest(null);setNeedsCheck(false);
    setSelectedKey('');setError('');setNotice(confirmation);
  }

  async function save() {
    if(!library||!draft||!dirty||invalidCard||blocked)return;
    setOperation('save');setNotice('');setError('');
    try {
      const value=await api<Library>(endpoint,{method:'PUT',body:JSON.stringify({
        expected_revision:library.revision,enabled:draft.enabled,cards:draft.cards.map(toCard),
      })});
      acceptSaved(value,`Channel knowledge saved. ${value.enabled?'Matching facts can be used in persona replies.':'Channel knowledge is paused.'}`);
    } catch(reason) {
      const status=(reason as {status?:number})?.status;
      if(status===409){
        setNeedsCheck(true);
        setError('Channel knowledge changed in another window. Your draft is kept.');
      }else if(!status||(status>=500&&status!==503)){
        setNeedsCheck(true);
        setError('Mymio could not confirm the save. Your draft is kept.');
      }else setError(`${problem(reason,'Mymio could not save channel knowledge.')} Your draft is kept.`);
    } finally {setOperation(null);}
  }

  async function checkSaved() {
    if(!library||!draft||operation)return;
    setOperation('check');setError('');
    try {
      const value=await api<Library>(endpoint);
      if(savedMatches(value,draft))acceptSaved(value,'Your draft matches the saved channel knowledge.');
      else if(value.revision===library.revision){
        setNeedsCheck(false);
        setNotice('The saved library is unchanged. You can try saving again.');
      }else setLatest(value);
    } catch(reason) {setError(problem(reason,'The latest library could not be loaded. Your draft is kept.'));}
    finally {setOperation(null);}
  }

  return <section hidden={!selected} role="tabpanel" id="background-panel-knowledge" aria-labelledby="background-tab-knowledge" className="stream-context-editor channel-knowledge">
    <p>Save facts your persona can share on stream, such as your schedule, community rules or stream setup. Matching facts stay on this computer and can be used in live and private persona replies.</p>
    {loadError&&<><p className="field-error" role="alert">{loadError}</p><button type="button" className="button" onClick={()=>{setLoadError('');setAttempt(value=>value+1);}}>Retry loading channel knowledge</button></>}
    {!library&&!loadError&&<p role="status">Loading channel knowledge…</p>}
    {library&&draft&&<>
      <fieldset className="stream-context-form channel-knowledge-controls" disabled={blocked}>
        <label className="check-label"><input type="checkbox" checked={draft.enabled} onChange={event=>setDraft({...draft,enabled:event.target.checked})}/>Use channel knowledge in persona replies</label>
        <div className="channel-knowledge-list-heading">
          <h3>Channel facts</h3><span className="muted">{draft.cards.length} of {library.limit}</span>
          <button type="button" className="button" disabled={draft.cards.length>=library.limit} onClick={()=>{
            const key=`draft-${++nextKey.current}`;
            const language=languages.find(([code])=>code===replyLanguage)?.[0]??'all';
            setDraft({...draft,cards:[...draft.cards,{key,id:null,title:'',answer:'',language,phrases:''}]});
            setSelectedKey(key);setNotice('');
          }}>Add a fact</button>
        </div>
        {draft.cards.length===0&&<p className="muted">Add a fact viewers often ask about.</p>}
        {draft.cards.length>0&&<ul className="channel-knowledge-list" aria-label="Channel facts">
          {draft.cards.map(card=><li key={card.key}>
            <div><strong>{card.title.trim()||'Untitled fact'}</strong><small>{languages.find(([code])=>code===card.language)?.[1]}</small></div>
            <button type="button" className="button" aria-expanded={selectedKey===card.key} aria-controls="channel-knowledge-editor"
              aria-label={`Edit ${card.title.trim()||'untitled fact'}`} onClick={()=>setSelectedKey(selectedKey===card.key?'':card.key)}>Edit</button>
          </li>)}
        </ul>}
        <fieldset className="stream-context-item" id="channel-knowledge-editor" hidden={!selectedCard}>
          <legend>{selectedCard?.id?'Edit channel fact':'New channel fact'}</legend>
          {selectedCard&&<>
            <label>Fact title<input ref={titleInput} value={selectedCard.title} maxLength={80} onChange={event=>updateSelected({title:event.target.value})} placeholder="e.g. Raid night" required/></label>
            <label>Public answer<textarea value={selectedCard.answer} maxLength={600} onChange={event=>updateSelected({answer:event.target.value})} placeholder="e.g. We raid on Fridays at 8 p.m. UK time." aria-describedby="channel-knowledge-answer" required/></label>
            <small className="muted" id="channel-knowledge-answer">Write this as you would say it on stream. Mymio can use your exact wording when the reply misses the fact.</small>
            <label>Match phrases<textarea value={selectedCard.phrases} maxLength={2000} rows={3} onChange={event=>updateSelected({phrases:event.target.value})} aria-describedby="channel-knowledge-phrases" placeholder={'when do you raid\nraid schedule'}/></label>
            <small className="muted" id="channel-knowledge-phrases">Enter up to 8 phrases viewers use, one per line. Each can be up to 64 characters. A title with multiple words can also match.</small>
            <label>Reply language<select value={selectedCard.language} onChange={event=>updateSelected({language:event.target.value as Language})}>
              {languages.map(([code,name])=><option key={code} value={code}>{name}</option>)}
            </select></label>
            <div className="stream-context-actions">
              <button type="button" className="button" onClick={()=>setSelectedKey('')}>Done editing</button>
              <button type="button" className="button" onClick={()=>{
                setDraft({...draft,cards:draft.cards.filter(card=>card.key!==selectedKey)});setSelectedKey('');
                setNotice('Fact removed from your draft. Save to remove it from persona replies.');
              }}>Remove fact</button>
            </div>
          </>}
        </fieldset>
        {invalidCard&&<p className="muted">{invalidCard.title.trim()||'An untitled fact'} needs a title, a public answer and match phrases within the limits.</p>}
        <div className="stream-context-actions">
          <button type="button" className="button primary" disabled={!dirty||Boolean(invalidCard)} onClick={()=>void save()}>Save channel knowledge</button>
          {dirty&&<span className="muted">Unsaved changes</span>}
        </div>
      </fieldset>
      {error&&<p className="field-error" role="alert">{error}</p>}
      {(operation||notice)&&<p role="status">{operation==='save'?'Saving channel knowledge…':operation==='check'?'Checking the saved library…':notice}</p>}
      {needsCheck&&!latest&&<button type="button" className="button" disabled={Boolean(operation)} onClick={()=>void checkSaved()}>Check saved library</button>}
      {latest&&<section className="stream-context-item" aria-label="Resolve channel knowledge conflict">
        <p>The saved library changed. Use the saved version or keep editing your draft. Saving your draft will replace the saved library.</p>
        <details><summary>See the saved library ({latest.cards.length} facts)</summary>
          {latest.cards.map(card=><div key={card.id}><strong>{card.title}</strong><p>{card.answer}</p></div>)}
        </details>
        <div className="stream-context-actions">
          <button type="button" className="button" onClick={()=>acceptSaved(latest,'Loaded the saved channel knowledge.')}>Use saved library</button>
          <button type="button" className="button" onClick={()=>{
            const ids=new Set(latest.cards.map(card=>card.id));
            setDraft({...draft,cards:draft.cards.map(card=>card.id&&!ids.has(card.id)?{...card,id:null}:card)});
            setLibrary(latest);setLatest(null);setNeedsCheck(false);
            setNotice('Draft kept. Save to replace the current library with this draft.');
          }}>Keep my draft</button>
        </div>
      </section>}
    </>}
  </section>;
}
