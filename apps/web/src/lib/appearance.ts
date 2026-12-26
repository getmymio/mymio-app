export const schemes = [
  {id:'console', name:'Audio console', description:'Charcoal and mint'},
  {id:'warm', name:'Warm studio', description:'Espresso and coral'},
  {id:'light', name:'Light desk', description:'Paper and deep teal'},
] as const;
export type Scheme = typeof schemes[number]['id'];
export const schemeKey = 'yap:appearance:v1';

// Runs before the first paint, even on direct links to an editor.
export const appearanceScript = `try{const id=localStorage.getItem('${schemeKey}');if(${JSON.stringify(schemes.map(s=>s.id))}.includes(id))document.documentElement.dataset.yapTheme=id}catch{}`;
