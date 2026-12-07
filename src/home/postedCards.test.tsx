import { describe, it, expect } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { WIDGETS, type HomeContext } from './registry';
import type { Message } from '../message';
import { msg } from '../../test/fixtures';

const home = (cards: Record<string, Message | null>) =>
  ({ cards, now: new Date('2026-12-07T08:30:00-08:00') }) as HomeContext;
const draw = (id: 'header' | 'todo', cards: Record<string, Message | null>) =>
  renderToStaticMarkup(<>{WIDGETS[id].render(home(cards))}</>);

describe('posted cards on Home', () => {
  it('shows the card 1 alert under the agent line', () => {
    const out = draw('header', {
      '1': msg({ card: '1', type: 'alert', text: 'Pick up from school at 3' }),
      '2': msg({ text: 'Soccer at 4pm' }),
    });
    expect(out).toContain('Soccer at 4pm');
    expect(out).toContain('Pick up from school at 3');
  });

  it.each([
    ['absent', {}],
    ['blank', { '1': msg({ card: '1', type: 'alert', text: '  ' }) }],
  ])('leaves the alert out when card 1 is %s', (_label, cards) => {
    expect(draw('header', cards)).not.toContain('hdr-alert');
  });

  it('draws the card 6 to-do list HTML in its own tile', () => {
    const list = '<div class="pr-list"><div class="pr-item">Book flights</div></div>';
    const out = draw('todo', { '6': msg({ card: '6', type: 'priorities', title: 'Our to-do list', text: list }) });
    expect(out).toContain('Our to-do list');
    expect(out).toContain(list);
  });
});
