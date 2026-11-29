/**
 * The run's page on its GitHub server. One builder for both senders of a run's traces (the Action's lifecycle trace and the
 * plugin's turn traces), so the two cannot disagree about the link. Pure and import-free: the plugin bundles this module inline
 * and its release import gate allows no import here.
 */

/** The parts of a run's identity the URL is built from. */
export interface PipelineRunIdentity {
  readonly repository: string
  readonly runId: string
  readonly attempt: string
}

const REPOSITORY_SLUG = /^[\w.-]+\/[\w.-]+$/
const RUN_NUMBER = /^\d{1,20}$/
const ONLY_DOTS = /^\.+$/

/**
 * The run's page on its GitHub server, in the form GitHub itself gives: `<server>/<owner>/<repo>/actions/runs/<run id>` for the
 * first attempt (the API's `html_url` for attempt 1 has no `/attempts/` part, though GitHub serves it) and
 * `<server>/<owner>/<repo>/actions/runs/<run id>/attempts/<attempt>` for a re-run. Built only from parts that cannot change its
 * shape (an `owner/repo` slug that is not a dot path, and run and attempt numbers that are digits); anything else gives no URL,
 * never a guessed one. The caller vouches for `serverUrl` (see `isUsableTracingServerUrl`); one trailing slash is dropped.
 */
export function pipelineRunUrl(serverUrl: string, identity: PipelineRunIdentity): string | undefined {
  const {repository, runId, attempt} = identity
  if (!REPOSITORY_SLUG.test(repository) || repository.split('/').some(part => ONLY_DOTS.test(part))) return undefined
  if (!RUN_NUMBER.test(runId) || !RUN_NUMBER.test(attempt)) return undefined
  // The server may end in one slash (`https://github.com/`, which the validator accepts): the URL gets exactly one separator.
  const run = `${serverUrl.replace(/\/$/, '')}/${repository}/actions/runs/${runId}`
  return attempt === '1' ? run : `${run}/attempts/${attempt}`
}
