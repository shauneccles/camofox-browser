// A profile keeps one egress for its life (patch 0037): a profile whose cookies and storage move between
// addresses is a signal. The egress a profile was made through is written beside its storage, and a session for it is
// refused while the mapping names another (or none). A profile with storage and no record was made from this host's own
// address. Deleting the profile's storage deletes the record with it, and the profile starts again.
import fs from 'node:fs/promises';
import path from 'node:path';
import { getUserPersistencePaths } from './persistence.js';
import { EgressError } from './profile-egress.js';

const RECORD = 'egress.json';
const describe = (egress) => (egress ? `egress "${egress}"` : "this host's own address");

export async function checkEgressBinding({ profileDir, userId, egress }) {
  const { userDir } = getUserPersistencePaths(profileDir, userId);
  const recordPath = path.join(userDir, RECORD);
  let made;
  try {
    made = JSON.parse(await fs.readFile(recordPath, 'utf8')).egress ?? null;
  } catch (err) {
    if (err.code !== 'ENOENT') throw new EgressError(`profile "${userId}": its egress record ${recordPath} is unreadable (${err.message})`, { code: 'egress_record_unreadable' });
    const stored = await fs.stat(userDir).then(() => true, (e) => { if (e.code === 'ENOENT') return false; throw e; });
    made = stored ? null : undefined;
  }
  const want = egress || null;
  if (made === undefined) {
    if (want) {
      await fs.mkdir(userDir, { recursive: true });
      await fs.writeFile(recordPath, JSON.stringify({ userId: String(userId), egress: want, boundAt: new Date().toISOString() }, null, 2) + '\n');
    }
    return;
  }
  if (made !== want) {
    throw new EgressError(
      `profile "${userId}" was made through ${describe(made)} and is now mapped to ${describe(want)}. A profile keeps one egress for its life; delete its storage (${userDir}) to start it again on the new one.`,
      { statusCode: 409, code: 'egress_changed' },
    );
  }
}
