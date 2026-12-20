'use client';

import {useEffect, useState, type FormEvent} from 'react';
import {Check, MessageSquare, Plus, RefreshCw, RotateCcw} from 'lucide-react';
import {api} from '@/lib/api';
import Link from './app-link';
import {ChatDialog} from './chat-dialog';
import {FeaturedQuestionControls} from './featured-question-controls';
import type {FeaturedSelection} from './featured-question-graphic';
import {endpoint, type ChatQuestion, type PinnedQuestion} from './cue-cards-model';

type QuestionChange = (action:'pin'|'add'|'answer'|'reopen'|'remove', value:string)=>Promise<boolean>;

const speaker = (question: ChatQuestion) => question.user || 'Producer';
const platformNames: Record<string,string> = {twitch:'Twitch',kick:'Kick',youtube:'YouTube'};

function Speaker({question}:{question:ChatQuestion}){
  const platform = question.platform && platformNames[question.platform];
  return <small className="cue-question-speaker">{speaker(question)}{platform&&<span>{platform}</span>}</small>;
}

function RecentQuestions({onClose,change,questions,busy,problem}: {
  onClose:()=>void; change:QuestionChange; questions:PinnedQuestion[]; busy:boolean; problem:string;
}){
  const [messages,setMessages]=useState<ChatQuestion[]|null>(null);
  const [retry,setRetry]=useState(0);
  const [error,setError]=useState('');
  const [matching,setMatching]=useState('');
  const [pinned,setPinned]=useState<string[]>([]);
  const query=matching.trim().toLocaleLowerCase();
  const rows=(messages??[]).filter(message=>!query||`${message.user} ${message.text}`.toLocaleLowerCase().includes(query));
  const attached=new Set([...pinned,...questions.map(question=>question.origin_id).filter(Boolean)]);

  useEffect(()=>{
    const request=new AbortController();
    setError('');
    void api<{messages:ChatQuestion[]}>(`${endpoint}/chat`,{signal:AbortSignal.any([request.signal,AbortSignal.timeout(6000)]),cache:'no-store'}).then(value=>{
      if(!request.signal.aborted)setMessages(value.messages);
    }).catch(error=>{
      if(!request.signal.aborted)setError(error instanceof Error&&error.name!=='TimeoutError'?error.message:'Could not load recent chat. Try refreshing.');
    });
    return ()=>request.abort();
  },[retry]);

  return <ChatDialog id="cue-cards-recent-chat" title="Pin from chat" eyebrow="Cue Cards" onClose={onClose}>
    <div className="cue-recent-chat">
      <div className="cue-inline-head"><label>Find a message<input type="search" value={matching} onChange={event=>setMatching(event.currentTarget.value)} placeholder="Search by message or viewer"/></label>
        <button type="button" className="button small" onClick={()=>setRetry(retry+1)}><RefreshCw size={14} aria-hidden="true"/> Refresh</button></div>
      {error&&<p className="cue-error" role="alert">{error}</p>}
      {problem&&<p className="cue-error" role="alert">{problem}</p>}
      {!messages&&!error&&<p className="cue-field-note" role="status">Loading recent chat…</p>}
      {messages?.length===0&&<p>No recent messages. Connect Twitch, Kick or YouTube in <Link href="/streamer/?tab=connections">Streamer</Link>, or close this window and select Add question.</p>}
      {!!messages?.length&&!rows.length&&<p>No messages match your search.</p>}
      {rows.length>0&&<ul className="cue-question-list">{rows.map(message=><li key={message.id}>
        <div><Speaker question={message}/><p>{message.text}</p></div>
        <button className="button small" type="button" disabled={busy||attached.has(message.id)} onClick={async()=>{
          if(await change('pin',message.id))setPinned(ids=>[...ids,message.id]);
        }}>{attached.has(message.id)?'Pinned':'Pin question'}</button>
      </li>)}</ul>}
    </div>
  </ChatDialog>;
}

export function CueQuestions({questions,busy,canChange,popup,moderatorPins,onPreference,change,problem}: {
  questions:PinnedQuestion[]; busy:boolean; canChange:boolean; popup:boolean; moderatorPins:boolean;
  onPreference:(enabled:boolean)=>Promise<boolean>; change:QuestionChange; problem:string;
}){
  const [recent,setRecent]=useState(false);
  const [add,setAdd]=useState(false);
  const [text,setText]=useState('');
  const [remove,setRemove]=useState('');
  const [savingPreference,setSavingPreference]=useState<boolean|null>(null);
  const [featured,setFeatured]=useState<FeaturedSelection|'setup'|null>(null);
  const openQuestions=questions.filter(question=>!question.answered);
  const answered=questions.filter(question=>question.answered);
  const disabled=!canChange||busy;

  async function addQuestion(event:FormEvent){
    event.preventDefault();
    if(!text.trim()||disabled)return;
    if(await change('add',text.trim())){setText('');setAdd(false);}
  }

  function row(question:PinnedQuestion) {
    return <li key={question.id}><div><Speaker question={question}/><p>{question.text}</p></div>
      <div className="cue-row cue-question-actions">
        <button type="button" className="button small" disabled={disabled} onClick={()=>setFeatured({...question,source:'pin'})}>Preview for stream</button>
        <button type="button" className="button small" disabled={disabled} onClick={()=>void change(question.answered?'reopen':'answer',question.id)} aria-label={question.answered?`Reopen question from ${speaker(question)}`:`Mark question from ${speaker(question)} answered`}>
          {question.answered?<RotateCcw size={14} aria-hidden="true"/>:<Check size={14} aria-hidden="true"/>}{question.answered?'Reopen':'Mark answered'}
        </button>
        {!popup&&(remove===question.id?<><button type="button" className="text-button" disabled={disabled} onClick={async()=>{if(await change('remove',question.id))setRemove('');}}>Remove question</button><button type="button" className="text-button" onClick={()=>setRemove('')}>Keep</button></>:<button type="button" className="text-button" disabled={disabled} onClick={()=>setRemove(question.id)} aria-label={`Remove question from ${speaker(question)}`}>Remove</button>)}
      </div></li>;
  }

  return <section className="cue-panel cue-questions" aria-labelledby="cue-questions-heading">
    <div className="cue-inline-head"><div className="cue-row"><MessageSquare size={19} aria-hidden="true"/><h2 id="cue-questions-heading">Pinned questions</h2>{openQuestions.length>0&&<span className="cue-count">{openQuestions.length}</span>}</div>
      <div className="cue-row"><button className="button small" type="button" disabled={disabled} onClick={()=>setFeatured('setup')}>Featured question</button>
        {!popup&&<><button className="button small" type="button" disabled={disabled} onClick={()=>setRecent(true)}>Pin from chat</button><button className="button small" type="button" disabled={disabled} aria-expanded={add} onClick={()=>setAdd(!add)}><Plus size={15} aria-hidden="true"/> Add question</button></>}
      </div>
    </div>
    {add&&!popup&&<form className="cue-add-question" onSubmit={event=>void addQuestion(event)}><label>Question<textarea value={text} maxLength={500} rows={2} required onChange={event=>setText(event.currentTarget.value)}/></label><div className="cue-row"><button className="button small" type="button" onClick={()=>setAdd(false)}>Cancel</button><button className="button small primary" disabled={disabled||!text.trim()} type="submit">Save question</button></div></form>}
    {openQuestions.length?<ul className="cue-question-list">{openQuestions.map(row)}</ul>:<p className="cue-field-note">{popup?'Questions pinned by you or your moderators appear here.':'Choose a message from chat or add a question to read later.'}</p>}
    {!popup&&answered.length>0&&<details className="cue-details"><summary>Answered questions ({answered.length})</summary><ul className="cue-question-list">{answered.map(row)}</ul></details>}
    {!popup&&<details className="cue-details"><summary>Let moderators pin questions</summary><label className="cue-check"><input type="checkbox" checked={savingPreference??moderatorPins} disabled={disabled||savingPreference!==null} onChange={async event=>{
      const enabled=event.currentTarget.checked;
      setSavingPreference(enabled);
      try{await onPreference(enabled);}finally{setSavingPreference(null);}
    }}/> Allow pins from channel moderators</label><p>Ask your mods to type <code>!cue Question text</code> in connected chat. Their message appears here for you to read on your own time.</p></details>}
    {recent&&<RecentQuestions onClose={()=>setRecent(false)} change={change} questions={questions} busy={disabled} problem={problem}/>}
    {featured&&<FeaturedQuestionControls selection={featured==='setup'?undefined:featured} onClose={()=>setFeatured(null)}/>}
  </section>;
}
