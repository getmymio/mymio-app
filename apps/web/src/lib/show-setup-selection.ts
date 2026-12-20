import {api} from './api';

export const showSetupChanged = 'mymio:show-setup-changed';
type ShowSelection = Record<'cue_plan' | 'board' | 'output_plan', string | null>;

export function activeShowSelection(signal: AbortSignal) {
  return api<ShowSelection>('/api/production/setups/selection', {cache: 'no-store', signal});
}
