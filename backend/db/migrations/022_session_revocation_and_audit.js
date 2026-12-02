/**
 * Session revocation + audit log query support.
 *
 * JWTs are valid for 12 hours and every terminal stores one, so a reset
 * password alone could not end sessions that were already signed in. Every
 * token now carries the user's token_version; bumping the column (password
 * reset, PIN change, "sign out everywhere") invalidates all earlier tokens
 * on their next request. audit_logs already existed in 001 — this adds the
 * indexes the manager audit view needs to page by time and actor.
 */

exports.up = async function (knex) {
  await knex.raw(`
    ALTER TABLE users
      ADD COLUMN token_version INTEGER NOT NULL DEFAULT 0;
  `);
  await knex.raw(`
    CREATE INDEX IF NOT EXISTS audit_logs_created_at_idx
      ON audit_logs (created_at DESC);
  `);
  await knex.raw(`
    CREATE INDEX IF NOT EXISTS audit_logs_actor_created_at_idx
      ON audit_logs (actor_user_id, created_at DESC);
  `);
};

exports.down = async function (knex) {
  await knex.raw('DROP INDEX IF EXISTS audit_logs_actor_created_at_idx');
  await knex.raw('DROP INDEX IF EXISTS audit_logs_created_at_idx');
  await knex.raw(`
    ALTER TABLE users DROP COLUMN IF EXISTS token_version;
  `);
};
