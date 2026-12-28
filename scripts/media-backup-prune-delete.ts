/**
 * The one R2 call that removes an object: the delete behind
 * `node scripts/media-backup.ts prune --apply` (#642).
 *
 * @remarks Its own file on purpose. `scripts/media-backup.ts`, which the
 * scheduled backup runs, holds no deleting call at all, and a test pins that
 * (`scripts/media-backup-workflow.test.ts`). Only the prune's apply step
 * loads this module, by hand, under the prune's own credential.
 */

import { execFile } from 'node:child_process'

/**
 * A function that deletes one key from `bucket`, run under `env`.
 *
 * @param bucket - The backup bucket.
 * @param env - The child's whole environment, with the prune's own R2 key
 *   pair in the AWS variables (`pruneDeleteEnv`).
 *
 * @remarks A failure rejects with fixed text: the CLI's own error repeats the
 * command line, which holds the key and so the pathname.
 */
export function r2Delete(
  bucket: string,
  env: NodeJS.ProcessEnv,
): (key: string) => Promise<void> {
  return (key) =>
    new Promise((resolve, reject) => {
      execFile(
        'aws',
        ['s3api', 'delete-object', '--bucket', bucket, '--key', key],
        { env, maxBuffer: 1024 * 1024 },
        (error) => {
          if (error) reject(new Error('aws s3api delete-object failed'))
          else resolve()
        },
      )
    })
}
