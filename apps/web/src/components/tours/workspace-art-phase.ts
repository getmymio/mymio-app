export type WorkspaceArtPhase='input'|'action'|'result';

const phases=['input','action','result'] as const;

export function workspaceArtPhase(index:number):WorkspaceArtPhase {
  return phases[index]??'input';
}
