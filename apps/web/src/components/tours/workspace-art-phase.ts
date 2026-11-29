export type WorkspaceArtPhase='input'|'action'|'result';

const phases=['input','action','result'] as const;

export function workspaceArtIndex(progress:number):number {
  return progress<.24?0:progress<.65?1:2;
}

export function workspaceArtPhase(index:number):WorkspaceArtPhase {
  return phases[index]??'input';
}
