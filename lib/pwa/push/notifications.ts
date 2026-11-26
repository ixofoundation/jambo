/** Closes the phone notifications for one support DM (each is tagged with its room id, sw/pushNotice.js). */
export async function clearDmNotifications(roomId: string): Promise<void> {
  if (typeof navigator === 'undefined' || !('serviceWorker' in navigator)) return;
  try {
    const registration = await navigator.serviceWorker.getRegistration('/');
    const shown = (await registration?.getNotifications({ tag: roomId })) ?? [];
    shown.forEach((n) => n.close());
  } catch {
    // Nothing to close, or the browser doesn't list notifications.
  }
}
