export function money(amount:number,currency:string){
  if(!Number.isFinite(amount))return '—';
  try{return new Intl.NumberFormat('en-GB',{style:'currency',currency}).format(amount);}
  catch{return `${amount.toFixed(2)} ${currency}`;}
}
export function when(value:string){
  const date=new Date(value);
  return Number.isNaN(date.getTime())?'Time unavailable':date.toLocaleString('en-GB',{month:'short',day:'numeric',hour:'2-digit',minute:'2-digit'});
}
