import { Mastra } from '@mastra/core';
import { taraAgent } from './agents/tara.js';

export const mastra = new Mastra({
  agents: { taraAgent },
});
