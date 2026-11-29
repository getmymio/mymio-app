import {overlayBlockDefaults} from './overlay-blocks';
import type { Appearance, LiveSettings } from './api';
import {headDefaults} from './overlay-options';

export const defaultAppearance: Required<Appearance> = {
  soundtrack: null,
  ...overlayBlockDefaults,
  ...headDefaults,text_reveal_ms:350,
  avatar: 'cat', visualizer: 'avatar', typography: 'kinetic', accent: '#ef957f', width: 720, height: 420,
  align: 'center', font_size: 28, custom_assets: [], position_x: 50, position_y: 50,
  background_color: '#141619', background_opacity: 0, background_style: 'solid', background_asset: null, background_fit: 'cover', background_image_opacity: 1, border_style: 'none', border_radius: 16, font_family: 'serif', motion: 'system',
  enter_animation: 'fade', exit_animation: 'fade', text_animation: 'words', enter_ms: 400, exit_ms: 400,
};
export const defaultLiveSettings: LiveSettings = {
  filtering_enabled: true,
  patterns: [], filter_mode: 'scrub', rules: [], default_profile_id: null,
  appearances: [], default_appearance_id: null,
  banned_words: [], special_char_mode: 'allow_all', special_characters: '',
};
