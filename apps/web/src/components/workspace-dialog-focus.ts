let bodyLocks=0,originalOverflow='';

export function lockWorkspaceScroll(){
  if(bodyLocks++===0){originalOverflow=document.body.style.overflow;document.body.style.overflow='hidden';}
  let held=true;
  return()=>{
    if(!held)return;
    held=false;
    if(--bodyLocks===0)document.body.style.overflow=originalOverflow;
  };
}

function usable(element:HTMLElement|null){
  return Boolean(element?.isConnected&&element.getClientRects().length&&!element.matches(':disabled,[aria-disabled="true"]')&&!element.closest('[inert]'));
}

function dialogControls(dialog:HTMLDialogElement){
  return Array.from(dialog.querySelectorAll<HTMLElement>('button,a[href],input,select,textarea,summary,[tabindex],audio[controls],video[controls]'))
    .filter(element=>element.closest('dialog')===dialog&&element.tabIndex>=0&&usable(element)&&element.checkVisibility({visibilityProperty:true}));
}

export function keepDialogTabInside(dialog:HTMLDialogElement,reverse:boolean){
  const controls=dialogControls(dialog),first=controls[0],last=controls.at(-1),focused=document.activeElement;
  if(!first)return true;
  if(reverse&&(focused===first||focused instanceof HTMLElement&&focused.tabIndex<0)){
    last?.focus();return true;
  }
  if(!reverse&&focused===last){first.focus();return true;}
  return false;
}

/** Keep dialog focus inside the modal when a view change removes its link. */
export function keepWorkspaceDialogFocus(dialog:HTMLDialogElement|null){
  if(!dialog?.open)return;
  const focused=document.activeElement;
  if(focused instanceof HTMLElement&&dialog.contains(focused)&&usable(focused))return;
  dialogControls(dialog)[0]?.focus({preventScroll:true});
}

/** Return to the trigger, or the visible navigation after a responsive change. */
export function restoreWorkspaceDialogFocus(previous:HTMLElement|null,returnUrl:string){
  const restore=()=>{
    // Navigation owns focus after a link leaves the dialog's original screen.
    if(window.location.href!==returnUrl)return;
    const activeDialog=Array.from(document.querySelectorAll<HTMLDialogElement>('dialog[open]')).at(-1);
    if(activeDialog){
      if(previous?.closest('dialog')===activeDialog&&usable(previous))previous.focus({preventScroll:true});
      else keepWorkspaceDialogFocus(activeDialog);
      return;
    }
    const fallback=Array.from(document.querySelectorAll<HTMLElement>('.sidebar .nav-item[aria-current="page"],.mobile-primary-navigation [aria-current="page"],.mobile-primary-navigation button.active,.interface-mode-switch button[aria-pressed="true"],#lp-heading[tabindex],#main-content')).find(usable);
    const target=previous!==document.body&&usable(previous)?previous:fallback;
    target?.focus({preventScroll:true});
  };
  restore();
  // Native removal can restore the browser's earlier focus after our cleanup.
  // A newly opened dialog owns focus instead of the background navigation.
  requestAnimationFrame(()=>{if(document.activeElement===document.body||document.querySelector('dialog[open]'))restore();});
}
