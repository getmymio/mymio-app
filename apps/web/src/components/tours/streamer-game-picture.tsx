import type {CSSProperties} from 'react';

// One fictional game scene makes scale and possible collisions comparable in every shot.
export function GamePicture({className='oi-game'}:{className?:string}) {
  return <svg className={className} width="100%" height="100%" viewBox="0 0 640 310" preserveAspectRatio="xMidYMid slice" aria-hidden="true">
    <rect width="640" height="310" fill="#b8ded9"/>
    <circle cx="493" cy="66" r="38" fill="#fff2c5"/>
    <path className="stream-shot-clouds" fill="#f5f9ee" d="M28 70h22V58h35V47h31v12h32v13h17v8H28zm185-36h18V22h38v6h25v15h-81zm295 46h21V65h27V54h41v12h28v14h15v9H508z"/>
    <path fill="#8ab6bb" d="M0 158l78-53 35 17L211 57l72 56 64-50 110 89L565 81l75 44v74H0z"/>
    <path fill="#5d8f9b" d="M0 171l85-36 60 12 73-46 72 48 80-48 58 43 63-33 68 43 81-30v87H0z"/>
    <path fill="#44777e" d="M0 170l63-18 73 16 93-27 96 20 65-13 84 13 89-27 77 17v55H0z"/>
    <g fill="#295c63">
      {[28,55,85,201,241,262,400,422,567,602,624].map((x,i)=><path key={x} transform={'translate('+x+' '+(156+(i%3)*9)+')'} d="M0-33l-10 20h5l-10 15h13v10h5V2h12L4-13h5z"/>)}
    </g>
    <path fill="#64918a" d="M0 183q98-8 202 7t207-7q124-17 231-2v129H0z"/>
    <path fill="#84b4b1" d="M0 217q112-24 243-6t222-4q89-10 175 0v103H0z"/>
    <path fill="#c6d4ac" d="M0 310v-34q100-16 197-4t181-1q138-22 262-6v45z"/>
    <g className="stream-shot-water" fill="none" stroke="#e7f5eb" strokeWidth="3">
      <path d="M46 224h36m3 8h42m363 9h67m-40 11h25M378 249h43"/>
    </g>
    <path fill="#764e36" d="M152 221h318v9H152zm12 9h9v18h-9zm290 0h9v18h-9zm-156 0h9v14h-9z"/>
    <path fill="none" stroke="#c88755" strokeWidth="5" strokeDasharray="22 2" d="M152 222h318"/>
    <g className="stream-shot-player">
      <path fill="#4c6474" d="M297 218h8v4h-13v-18h7zM312 209h8v13h-12v-5h5z"/>
      <path fill="#d98535" d="M295 179h12v6h9v18h-10v7h-11v-11h-8v-14h8z"/><path fill="#edb990" d="M300 166h16v13h-16z"/>
      <path fill="#463749" d="M295 162h18v4h6v4h-18v8h-6z"/><path fill="#f5cf55" d="M310 182h14v5h-10v6h-7v-9z"/>
    </g>
    <g fill="#ffcf62" stroke="#946b37" strokeWidth="2">
      {[267,337,403].map((x,i)=><g key={x} transform={'translate('+x+' '+(177-i*4)+')'}>
        <path className="stream-shot-coin" style={{'--contact':[.305,.562,.808][i]} as CSSProperties}
          d="M0-9l7 9-7 9-7-9z"/>
      </g>)}
    </g>
  </svg>;
}
