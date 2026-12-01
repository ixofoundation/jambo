import { createRequire } from 'node:module';
import { describe, expect, it } from 'vitest';

type Notice = {
  title: string;
  body: string;
  tag: string;
  href: string;
  support: boolean;
  silent: boolean;
  badge?: number;
};

// The worker's own file (plain script; the tests load it through its module.exports line).
const require = createRequire(import.meta.url);
const { pushNoticeOf } = require('../../../sw/pushNotice.js') as {
  pushNoticeOf: (message: unknown, known: unknown) => Notice;
};

const known = { supportRoomIds: ['!support:x'], adminIds: ['@agent:x'], dmRoomIds: ['!dm:x'] };

describe('pushNoticeOf', () => {
  it('shows a support DM with the agent name and the message', () => {
    const notice = pushNoticeOf(
      {
        room_id: '!dm:x',
        event_id: '$1',
        sender: '@agent:x',
        sender_display_name: 'Thandi',
        type: 'm.room.message',
        content: { body: '  Please send a clearer photo  ' },
        unread: 2,
      },
      known,
    );
    expect(notice).toMatchObject({
      title: 'Thandi',
      body: 'Please send a clearer photo',
      tag: '!dm:x',
      href: '/profile/support?dm=!dm%3Ax',
      support: true,
      badge: 2,
      silent: false,
    });
  });

  it('says nothing about the content of an encrypted DM', () => {
    const notice = pushNoticeOf({ room_id: '!dm:x', sender: '@agent:x', type: 'm.room.encrypted' }, known);
    expect(notice.body).toBe('New message from support');
    expect(notice.support).toBe(true);
  });

  it('treats a message from a support admin as support, even in a DM the page has not listed yet', () => {
    const notice = pushNoticeOf(
      { room_id: '!new:x', sender: '@agent:x', type: 'm.room.message', content: { body: 'Hi' } },
      known,
    );
    expect(notice).toMatchObject({ title: 'Support', body: 'Hi', support: true });
  });

  it('uses "Support" as the title for a known DM when the sender is not an admin', () => {
    const notice = pushNoticeOf(
      { room_id: '!dm:x', sender: '@youth:x', type: 'm.room.message', content: { body: 'ok' } },
      known,
    );
    expect(notice.title).toBe('Support');
  });

  it('words a DM invite from a support admin', () => {
    const notice = pushNoticeOf(
      {
        room_id: '!dm2:x',
        sender: '@agent:x',
        sender_display_name: 'Thandi',
        type: 'm.room.member',
        membership: 'invite',
      },
      known,
    );
    expect(notice).toMatchObject({ title: 'Support', body: 'Thandi wants to chat with you', href: '/profile/support' });
  });

  it('gives a plain notice for an invite from anyone else', () => {
    const notice = pushNoticeOf(
      { room_id: '!team:x', sender: '@lead:x', type: 'm.room.member', content: { membership: 'invite' } },
      known,
    );
    expect(notice).toMatchObject({ title: 'New message on ixo', href: '/', support: false, silent: true });
  });

  it('gives a plain notice, with no message text, for chats JAMBO cannot open', () => {
    const notice = pushNoticeOf(
      { room_id: '!team:x', sender: '@lead:x', type: 'm.room.message', content: { body: 'Budget is attached' } },
      known,
    );
    expect(notice.title).toBe('New message on ixo');
    expect(notice.body).not.toContain('Budget');
  });

  it('gives every chat JAMBO cannot open the same silent tag, so they replace each other', () => {
    const a = pushNoticeOf({ room_id: '!team:x', sender: '@lead:x', type: 'm.room.message' }, known);
    const b = pushNoticeOf({ room_id: '!other:x', sender: '@lead:x', type: 'm.room.message' }, known);
    expect(a.tag).toBe('jambo-other');
    expect(b.tag).toBe('jambo-other');
    expect(a.silent).toBe(true);
  });

  it('treats the shared support room as another chat, even an @room from a support admin', () => {
    const notice = pushNoticeOf(
      { room_id: '!support:x', sender: '@agent:x', type: 'm.room.message', content: { body: '@room office closed' } },
      known,
    );
    expect(notice).toMatchObject({ title: 'New message on ixo', tag: 'jambo-other', silent: true, support: false });
    expect(notice.body).not.toContain('office');
  });

  it('copes with no snapshot and an empty payload', () => {
    expect(pushNoticeOf({}, null)).toMatchObject({ title: 'New message on ixo', tag: 'jambo-other' });
  });

  it('shortens long messages to 140 characters', () => {
    const notice = pushNoticeOf(
      { room_id: '!dm:x', sender: '@agent:x', type: 'm.room.message', content: { body: 'a'.repeat(300) } },
      known,
    );
    expect(notice.body).toHaveLength(140);
    expect(notice.body.endsWith('…')).toBe(true);
  });
});
