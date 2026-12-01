import { type AccountPusher, PUSH_APP_ID } from 'lib/pwa/push/push';
import styles from './Pwa.module.scss';

type Props = {
  pushers: AccountPusher[];
  ownKey: string | undefined;
  removing: string | null;
  onRemove: (pusher: AccountPusher) => void;
};

/** "Chrome on Android" for our own, "Portal Lite · Chrome on Mac" for another app's. */
export function pusherLabel(pusher: AccountPusher): string {
  const parts = [pusher.app_id === PUSH_APP_ID ? '' : pusher.app_display_name, pusher.device_display_name];
  return parts.filter(Boolean).join(' · ') || pusher.app_id;
}

/**
 * Where this ixo account's notifications go, across every ixo app. This
 * phone's row stays; any other can be removed. The same list as Portal Lite's
 * "Pushing to", so people who use both can choose.
 */
export default function Pushers({ pushers, ownKey, removing, onRemove }: Props) {
  if (!pushers.length) return null;
  return (
    <div className={styles.pushers}>
      <ul>
        {pushers.map((pusher) => {
          const own = !!ownKey && pusher.app_id === PUSH_APP_ID && pusher.pushkey === ownKey;
          return (
            <li key={`${pusher.app_id}:${pusher.pushkey}`}>
              <span className={styles.pusherName}>{pusherLabel(pusher)}</span>
              {own ? (
                <span className={styles.pusherOwn}>This phone</span>
              ) : (
                <button
                  type='button'
                  className={styles.pusherRemove}
                  disabled={removing !== null}
                  onClick={() => onRemove(pusher)}
                >
                  {removing === pusher.pushkey ? 'Removing…' : 'Remove'}
                </button>
              )}
            </li>
          );
        })}
      </ul>
      <p className={styles.pushersNote}>
        Another ixo app adds its own back the next time it&apos;s opened, so removing it there only pauses it.
      </p>
    </div>
  );
}
