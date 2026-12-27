import { Check } from "typebox/value";
import {
  GATEWAY_OWNER_PROFILE_ID,
  UserChannelIdentitySchema,
} from "../../packages/gateway-protocol/src/schema/users.js";
import { executeSqliteQuerySync } from "../infra/kysely-sync.js";
import type { EngineConnection } from "../infra/sql-connection.js";
import { runSqliteReadSnapshotSync } from "../infra/sqlite-transaction.js";
import { tableExists } from "./openclaw-state-db-schema-helpers.js";
import { userChannelIdentitySubject } from "./user-channel-identities.js";
import {
  projectUserProfileDisplays,
  selectUserProfileDisplaysInDatabase,
} from "./user-profile-identity.read.js";
import { CHANNEL_IDENTITY_PROVIDER, userProfilesDb } from "./user-profiles-internal.js";
import type { UserChannelIdentityLink, UserProfileDisplay } from "./user-profiles.types.js";

// The display query binds each recorded and linked ID twice. Bound all four
// parameters per candidate even on engines with the smaller variable limit.
const DISPLAY_BATCH_SIZE = 200;

/** A presentation-only join. Neither login identities nor grants leave the state owner. */
export function readLinkedChannelDisplaysInDatabase(
  db: EngineConnection,
  candidates: readonly UserChannelIdentityLink[],
): Map<number, UserProfileDisplay> {
  const matches = new Map<number, UserProfileDisplay>();
  if (!candidates.length) {
    return matches;
  }
  return runSqliteReadSnapshotSync(db, () => {
    if (!tableExists(db, "user_profile_identities") || !tableExists(db, "user_profiles")) {
      return matches;
    }
    for (let offset = 0; offset < candidates.length; offset += DISPLAY_BATCH_SIZE) {
      const batch = candidates
        .slice(offset, offset + DISPLAY_BATCH_SIZE)
        .flatMap(({ profileId, identity }, index) =>
          profileId &&
          profileId !== GATEWAY_OWNER_PROFILE_ID &&
          Check(UserChannelIdentitySchema, identity)
            ? [{ index: offset + index, profileId, subject: userChannelIdentitySubject(identity) }]
            : [],
        );
      if (!batch.length) {
        continue;
      }
      const subjects = [...new Set(batch.map(({ subject }) => subject))];
      const rows = executeSqliteQuerySync(
        db,
        userProfilesDb(db)
          .selectFrom("user_profile_identities")
          .select(["subject", "profile_id"])
          .where("provider", "=", CHANNEL_IDENTITY_PROVIDER)
          .where("subject", "in", subjects),
      ).rows;
      const links = new Map(rows.map((row) => [row.subject, row.profile_id]));
      const pairs = batch.flatMap(({ index, subject, profileId }) => {
        const linked = links.get(subject);
        return linked ? [{ index, profileId, linked }] : [];
      });
      if (!pairs.length) {
        continue;
      }
      const ids = [...new Set(pairs.flatMap(({ profileId, linked }) => [profileId, linked]))];
      const records = selectUserProfileDisplaysInDatabase(db, ids);
      const profiles = projectUserProfileDisplays(ids, (id) => records.get(id));
      for (const { index, profileId, linked } of pairs) {
        const profile = profiles.get(profileId);
        if (
          profile &&
          profile.id !== GATEWAY_OWNER_PROFILE_ID &&
          profile.id === profiles.get(linked)?.id
        ) {
          matches.set(index, profile);
        }
      }
    }
    return matches;
  });
}
