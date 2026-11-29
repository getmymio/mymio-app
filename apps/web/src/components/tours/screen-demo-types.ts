export type ScreenDemo={
  surface:string;
  tabs:string[];
  activeTab:string;
  fields:{label:string;value:string}[];
  action:string;
  result:string;
  example:string;
  kind:'wave'|'timeline'|'overlay'|'list'|'form'|'meter';
  frames?:readonly [string,string,string];
};
