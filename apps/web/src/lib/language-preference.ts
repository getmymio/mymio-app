import type {ChatLanguage} from './live-chat';

export const LANGUAGE_PREFERENCE_PATH='/api/chat/language-preference';

export type LanguagePreference={
  language:string;
  configured:boolean;
  languages:ChatLanguage[];
  fast_model_id:string|null;
  fast_model_name:string|null;
  quality_model_id:string|null;
  quality_model_name:string|null;
};
