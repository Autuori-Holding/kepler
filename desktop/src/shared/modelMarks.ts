// The marks of the companies that make the models Kepler lists: the picker's groups and rows, and a plain chat's face. Keyed
// by model id prefix (capyModels providerOf), naming files in src/shared/brands, so the Mac's ProviderMark and the phone's
// ModelMark draw the same mark for the same model. Only model makers' marks live here, never an agent's. Where a company's models carry their own mark, that's the one shown:
// Claude for Anthropic, Gemini for Google, Grok for xAI, Kimi for Moonshot AI, Hunyuan for Tencent and LongCat for Meituan. Thinking Machines
// publishes no vector mark, so it has none here. Claude is Anthropic's Claude spark in Clay, OpenAI's blossom is black on the
// light theme and white on the dark one, and Gemini is Google's own sparkle, which it publishes only as an image.

export type ModelBrand = 'claude-clay' | 'openai-light' | 'openai-dark' | 'gemini' | 'grok' | 'kimi-light' | 'kimi-dark' | 'zai' | 'deepseek' | 'qwen-light' | 'qwen-dark' | 'minimax' | 'xiaomi' | 'hunyuan' | 'longcat' | 'meta' | 'nvidia' | 'mistral' | 'particle';

/**
 * How a mark is drawn: `mono` is a one-colour mark in the current text colour, so it follows the theme (and shows white
 * on a coloured tile); `light` and `dark` are two files the theme picks between; `color` keeps its own colours. `scale`
 * sizes a mark optically, without moving the row: the marks next to each other carry the same visual weight (the colour
 * difference from the tile, summed over the mark, measured at 32px on both themes) rather than the same box.
 */
export type MarkOf<B extends string> = ({ mono: B } | { light: B; dark: B } | { color: B }) & { scale?: number };

export const MODEL_MARKS: Record<string, MarkOf<ModelBrand>> = {
  anthropic: { color: 'claude-clay', scale: 1.05 },
  openai: { light: 'openai-light', dark: 'openai-dark', scale: 0.91 },
  google: { color: 'gemini', scale: 1.15 },
  xai: { mono: 'grok' },
  moonshotai: { light: 'kimi-light', dark: 'kimi-dark' },
  zai: { color: 'zai' },
  deepseek: { color: 'deepseek' },
  qwen: { light: 'qwen-light', dark: 'qwen-dark' },
  minimax: { color: 'minimax' },
  xiaomi: { color: 'xiaomi' },
  tencent: { color: 'hunyuan' },
  meituan: { color: 'longcat' },
  meta: { color: 'meta' },
  nvidia: { color: 'nvidia' },
  mistral: { color: 'mistral' },
  particle: { mono: 'particle' },
};

