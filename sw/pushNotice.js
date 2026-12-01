/* What a push says (Phase 4, docs/pwa.md). No imports and no `export`, so
 * scripts/build-sw.js can paste it at the top of public/sw.js as plain script.
 * The tests load it through the module.exports line at the bottom.
 *
 * `message` is what Sygnal's WebPush pushkin sends: the homeserver's
 * notification fields that are set (room_id, event_id, type, sender,
 * sender_display_name, room_name, content, membership), with the counts
 * flattened (`unread`).
 *
 * `known` is the support snapshot the page keeps in IndexedDB
 * (lib/pwa/push/support.ts): which rooms are DMs with support, and who the
 * support admins are. The worker can't ask Matrix itself.
 *
 * Every push must show a notification (the subscription is userVisibleOnly),
 * so a push that isn't about support still gets a plain one. JAMBO doesn't
 * change the account's push rules (they're shared with every ixo app), so
 * the shared support room can push too, for @room or a name mention. Those
 * and every other chat JAMBO can't open share one silent notice that
 * replaces itself, so there's never more than one of them.
 */

var OTHER_TAG = 'jambo-other';

var PUSH_PREVIEW_MAX = 140;

function pushPreview(text) {
  return text.length > PUSH_PREVIEW_MAX ? text.slice(0, PUSH_PREVIEW_MAX - 1) + '…' : text;
}

function pushNoticeOf(message, known) {
  message = message || {};
  known = known || {};
  var roomId = typeof message.room_id === 'string' ? message.room_id : '';
  var sender = typeof message.sender === 'string' ? message.sender : '';
  var admins = Array.isArray(known.adminIds) ? known.adminIds : [];
  var dms = Array.isArray(known.dmRoomIds) ? known.dmRoomIds : [];
  var content = message.content && typeof message.content === 'object' ? message.content : {};
  var fromSupport = admins.indexOf(sender) !== -1;
  var name = message.sender_display_name || 'Support';
  var notice = {
    tag: roomId || message.event_id || 'jambo',
    badge: typeof message.unread === 'number' ? message.unread : undefined,
    silent: false,
  };
  var supportRooms = Array.isArray(known.supportRoomIds) ? known.supportRoomIds : [];

  var invite = message.type === 'm.room.member' && (message.membership === 'invite' || content.membership === 'invite');
  if (invite) {
    if (!fromSupport) return Object.assign(notice, otherNotice());
    return Object.assign(notice, {
      title: 'Support',
      body: name + ' wants to chat with you',
      href: '/profile/support',
      support: true,
    });
  }

  // The shared support room is for every youth of the entity: even a support
  // admin's @room there isn't a message to this youth.
  if (supportRooms.indexOf(roomId) !== -1) return Object.assign(notice, otherNotice());
  if (dms.indexOf(roomId) === -1 && !fromSupport) return Object.assign(notice, otherNotice());

  // An encrypted DM arrives as m.room.encrypted with no readable body: say
  // who it's from and nothing else.
  var text = message.type === 'm.room.message' && typeof content.body === 'string' ? content.body.trim() : '';
  return Object.assign(notice, {
    title: fromSupport ? name : 'Support',
    body: text ? pushPreview(text) : 'New message from support',
    href: roomId ? '/profile/support?dm=' + encodeURIComponent(roomId) : '/profile/support',
    support: true,
  });
}

// A chat JAMBO can't open, or the shared support room: one silent notice that
// replaces itself (docs/pwa.md, "Shared accounts").
function otherNotice() {
  return {
    title: 'New message on ixo',
    body: 'Open your ixo app to read it.',
    href: '/',
    tag: OTHER_TAG,
    silent: true,
    support: false,
  };
}

if (typeof module !== 'undefined')
  module.exports = { pushNoticeOf: pushNoticeOf, pushPreview: pushPreview, OTHER_TAG: OTHER_TAG };
