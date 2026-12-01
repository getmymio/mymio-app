'use client';

import {useRef,useState} from 'react';
import {Pencil,Plus,Trash2} from 'lucide-react';
import {LaunchpadDialog} from './launchpad-device';
import {phoneButtonLimit,boardLimit,padError,type PadBoard,type PadCommand,type PadState} from './launchpad-types';

export function getBoards(state:PadState){
  if(state.boards?.length)return state.boards;
  const limit=phoneButtonLimit;
  return Array.from({length:Math.max(1,Math.ceil(state.board.tiles.length/limit))},(_,index)=>({
    id:index?`main-${index+1}`:'main',name:index?`Main ${index+1}`:'Main',
    revision:state.board.revision,tiles:state.board.tiles.slice(index*limit,(index+1)*limit),
  }));
}

type BoardManagerProps={
  board:PadBoard;count:number;available:boolean;online:boolean;compact:boolean;command:PadCommand;
  onClose:()=>void;onSaved:(board:PadBoard,message:string)=>void;
};

export function LaunchpadBoardManager({board,count,available,online,compact,command,onClose,onSaved}:BoardManagerProps){
  const [mode,setMode]=useState<'list'|'create'|'rename'|'delete'>('list');
  const [name,setName]=useState('');
  const [error,setError]=useState('');
  const [busy,setBusy]=useState(false);
  const sending=useRef(false);
  const target=useRef(board);
  const title=mode==='create'?'New board':mode==='rename'?'Rename board':mode==='delete'?'Delete board':'Manage boards';
  const privateButtons=target.current.tiles.filter(tile=>!tile.sticky).length;
  function choose(next:typeof mode){
    target.current=board;
    setError('');
    setName(next==='rename'?board.name:'');
    setMode(next);
  }
  async function save(){
    if(sending.current||!online||!available||mode==='list')return;
    sending.current=true;
    setBusy(true);
    setError('');
    const {id,revision}=target.current;
    try{
      const result=await command<{board:PadBoard;message:string}>(`${mode}_board`,
        mode==='create'?{name}:mode==='rename'?{board_id:id,revision,name}:{board_id:id,revision});
      onSaved(result.board,result.message);
    }catch(reason){
      setError(padError(reason));
    }finally{
      sending.current=false;
      setBusy(false);
    }
  }
  return <LaunchpadDialog title={title} compact={compact} closeDisabled={busy} onClose={()=>{if(!sending.current)onClose();}}>
    {!available?<p>Restart Mymio to create and manage named boards.</p>:mode==='list'?<div className="lp-compact-actions">
      <button type="button" className="lp-button" disabled={busy||!online||count>=boardLimit} onClick={()=>choose('create')}><Plus size={18}/>New board</button>
      <button type="button" className="lp-button" disabled={busy||!online} onClick={()=>choose('rename')}><Pencil size={18}/>Rename {board.name}</button>
      {count>1&&<button type="button" className="lp-button lp-danger" disabled={busy||!online} onClick={()=>choose('delete')}><Trash2 size={18}/>Delete {board.name}</button>}
      {count>=boardLimit&&<p>You have reached the {boardLimit}-board limit.</p>}
    </div>:<form className="lp-editor" onSubmit={event=>{event.preventDefault();void save();}}>
      {mode==='delete'?<div>
        <p>Delete <strong>{target.current.name}</strong>{privateButtons? ` and its ${privateButtons} ${privateButtons===1?'button':'buttons'}`:''}?</p>
        {target.current.tiles.some(tile=>tile.sticky)&&<p>Shared buttons stay on your other boards.</p>}
      </div>
        :<label>Board name<input value={name} onChange={event=>setName(event.target.value)} maxLength={48} required/></label>}
      {error&&<p role="alert" className="lp-error">{error}</p>}
      <footer className="lp-actions">
        <button type="button" className="lp-button" disabled={busy} onClick={()=>choose('list')}>Back</button>
        <button type="submit" className={mode==='delete'?'lp-button lp-danger':'lp-primary'} disabled={busy||!online||(mode!=='delete'&&!name.trim())}>
          {busy?'Saving…':mode==='delete'?'Delete board':mode==='create'?'Create board':'Save name'}
        </button>
      </footer>
    </form>}
  </LaunchpadDialog>;
}
