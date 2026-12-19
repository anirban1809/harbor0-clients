import {
  createHash,
  createPrivateKey,
  createPublicKey,
  generateKeyPairSync,
  sign,
  type KeyObject,
} from 'node:crypto';
import { deviceProofMessage, type DeviceProof } from '@harbor/contracts';
import type { Journal } from './journal';

/** Encrypts the private key at rest (Electron safeStorage in the app). */
export type Sealer = { seal(value: string): string; open(sealed: string): string };

/**
 * The saved key is there but the keychain can't open it. The key is left as it is, so this
 * computer keeps its identity, and the backups it owns, once the right keychain is back.
 */
export class DeviceKeyUnreadable extends Error {}

/**
 * Each account journal holds its own ECDSA P-256 key, so installations are
 * not linkable across accounts. New journals use the key's fingerprint as
 * their devicePublicId; older ones keep their ID and the server pins the key
 * to it on the first signed registration.
 */
export class DeviceKey {
  private constructor(
    private journal: Journal,
    private key: KeyObject,
    readonly publicKey: string,
    readonly fingerprint: string,
  ) {}

  /**
   * This computer's key for the account. When the saved key can't be opened, it throws
   * DeviceKeyUnreadable and changes nothing, unless `replace` is set: the person chose to set
   * this computer up as new, so a new key and identity take the old one's place.
   */
  static load(journal: Journal, sealer: Sealer, { replace = false } = {}) {
    const sealed = journal.get<string>('deviceKey');
    if (sealed) {
      let opened: string | undefined;
      try {
        opened = sealer.open(sealed);
      } catch {
        // The keychain can't open the key, for example because it was reset.
      }
      if (opened !== undefined) {
        return DeviceKey.from(journal, createPrivateKey(opened));
      }
      if (!replace) {
        throw new DeviceKeyUnreadable('This computer’s saved key can’t be opened.');
      }
      journal.set('publicId', null);
    }
    const { privateKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
    const key = DeviceKey.from(journal, privateKey);
    journal.set(
      'deviceKey',
      sealer.seal(privateKey.export({ format: 'pem', type: 'pkcs8' }).toString()),
    );
    if (!journal.get('publicId')) journal.set('publicId', key.fingerprint);
    return key;
  }

  private static from(journal: Journal, privateKey: KeyObject) {
    const spki = createPublicKey(privateKey).export({ format: 'der', type: 'spki' });
    const fingerprint = createHash('sha256').update(spki).digest('base64url');
    return new DeviceKey(journal, privateKey, spki.toString('base64url'), fingerprint);
  }

  get devicePublicId() {
    return this.journal.devicePublicId();
  }

  prove(challenge: string, userId: string): DeviceProof {
    const message = deviceProofMessage(challenge, userId, this.devicePublicId);
    return {
      publicKey: this.publicKey,
      challenge,
      signature: sign('sha256', Buffer.from(message), this.key).toString('base64url'),
    };
  }
}
