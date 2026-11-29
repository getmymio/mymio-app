'use client';

import {useEffect,useRef,useState,type FormEvent} from 'react';
import {LoaderCircle,Plus,X} from 'lucide-react';
import {LaunchpadDialog} from './launchpad-device';
import {canStartPoll,choiceLimits,pollDestinationLabel,pollQuestionLimit,pollSetupHint} from './launchpad-quick-poll';
import {padError,type PadState,type PollPromptAnswers,type QuickPollDefaults} from './launchpad-types';

export function LaunchpadPollPrompt({settings,state,ready,outdated,compact,onClose,onSubmit}:{
  settings:QuickPollDefaults;state:PadState;ready:boolean;outdated:boolean;compact:boolean;
  onClose:()=>void;onSubmit:(answers:PollPromptAnswers)=>Promise<void>;
}){
  const [title,setTitle]=useState('');
  const [choices,setChoices]=useState(['','']);
  const [error,setError]=useState('');
  const [sending,setSending]=useState(false);
  const pending=useRef(false);
  const question=useRef<HTMLInputElement>(null);
  const answerInputs=useRef<(HTMLInputElement|null)[]>([]);
  const answerFocus=useRef<number|null>(null);
  const {count,length}=choiceLimits(settings.target);
  const activeChatVote=settings.target==='chat'&&state.chatbot?.poll?.open;
  const unavailable=outdated?'This button changed. Close this form and open the button again.':
    !ready?'Reconnect Launchpad to create this poll.':
    !canStartPoll(state,settings)?pollSetupHint(state,settings):
    activeChatVote?'End the current chat vote in Quick Controls before starting another.':'';

  useEffect(()=>{
    if(answerFocus.current===null)return;
    answerInputs.current[answerFocus.current]?.focus();
    answerFocus.current=null;
  },[choices.length]);

  function addAnswer(){
    if(choices.length>=count)return;
    answerFocus.current=choices.length;
    setChoices([...choices,'']);
    setError('');
  }

  function removeAnswer(index:number){
    answerFocus.current=Math.min(index,choices.length-2);
    setChoices(choices.filter((_,position)=>index!==position));
    setError('');
  }

  async function submit(event:FormEvent<HTMLFormElement>){
    event.preventDefault();
    if(unavailable||pending.current)return;
    const trimmedTitle=title.trim();
    const trimmedChoices=choices.map(choice=>choice.trim()).filter(Boolean);
    if(!trimmedTitle){setError('Enter a poll question.');question.current?.focus();return;}
    if(trimmedChoices.length<2){
      setError('Enter text for at least two answers.');
      answerInputs.current[choices.findIndex(choice=>!choice.trim())]?.focus();
      return;
    }
    if(new Set(trimmedChoices.map(choice=>choice.toLowerCase())).size!==trimmedChoices.length){
      setError('Enter different text for each answer.');return;
    }
    pending.current=true;
    setSending(true);
    setError('');
    try{await onSubmit({title:trimmedTitle,choices:trimmedChoices});}
    catch(reason){setError(padError(reason));}
    finally{pending.current=false;setSending(false);}
  }

  const destination=pollDestinationLabel(settings);
  return <LaunchpadDialog title="Create a poll" compact={compact} initialFocus={question} closeDisabled={sending} onClose={onClose}>
    <form className="lp-poll-prompt" onSubmit={submit} aria-busy={sending}>
      <p className="lp-poll-prompt-target">{destination}{settings.target!=='youtube'&&<> · {settings.duration}s</>}</p>
      {unavailable&&<p className="lp-notice" role="status">{unavailable}</p>}
      <label>Poll question<input ref={question} value={title} maxLength={pollQuestionLimit(settings.target)}
        aria-required="true" disabled={sending} onChange={event=>{setTitle(event.target.value);setError('');}}/></label>
      <fieldset disabled={sending}>
        <legend>Answers</legend>
        {choices.map((choice,index)=><div className="lp-poll-prompt-choice" key={index}>
          <label>Answer {index+1}<input ref={element=>{answerInputs.current[index]=element;}} maxLength={length} value={choice}
            onChange={event=>{setChoices(choices.map((value,position)=>position===index?event.target.value:value));setError('');}}/></label>
          {index>=2&&<button type="button" className="lp-icon" aria-label={`Remove answer ${index+1}`} onClick={()=>removeAnswer(index)}><X size={17}/></button>}
        </div>)}
        {choices.length<count?<button className="lp-button" type="button" onClick={addAnswer}><Plus size={16}/>Add answer</button>:
          <p className="lp-poll-prompt-limit">{destination} allows up to {count} answers.</p>}
      </fieldset>
      {error&&<p className="lp-error" role="alert">{error}</p>}
      <footer className="lp-actions">
        <button type="button" className="lp-button" disabled={sending} onClick={onClose}>Cancel</button>
        <button type="submit" className="lp-primary" disabled={sending||Boolean(unavailable)}>
          {sending?<><LoaderCircle size={16} className="lp-spin"/>Creating poll…</>:'Create poll'}
        </button>
      </footer>
    </form>
  </LaunchpadDialog>;
}
