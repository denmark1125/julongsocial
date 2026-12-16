import { describe, it, expect } from 'vitest';
import { mentionAll, plainMentions } from '../notify/flexCard';

describe('@All', () => {
  it('群組用標註；個人換成一般文字，卡片不動', () => {
    const card = { type: 'flex', altText: 'x' };
    expect(mentionAll('請確認').substitution.all.mentionee.type).toBe('all');
    expect(plainMentions([mentionAll('請確認'), card])).toEqual([{ type: 'text', text: '@All 請確認' }, card]);
  });
});
