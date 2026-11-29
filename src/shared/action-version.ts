/**
 * The Action's own release version, for the lifecycle trace's `service.version` and `langfuse.release`.
 *
 * It is baked in at build time: the release job builds `dist/` with `FRO_BOT_ACTION_VERSION` set to the version being released,
 * and the bundler replaces `FRO_BOT_BAKED_ACTION_VERSION` with that string (see `tsdown.config.ts`). A build without the variable
 * (a developer's, the pre-push check's) replaces it with `undefined`, so such a bundle names no version rather than a wrong one.
 * The value is never read from the runner's environment at run time: a caller's workflow must not be able to set what the
 * Action reports about itself.
 */

declare const FRO_BOT_BAKED_ACTION_VERSION: string | undefined

/** A semantic version, prerelease and build metadata allowed, and nothing else: it ends up as an attribute value. */
const VERSION = /^\d+\.\d+\.\d+(?:-[\da-z.-]+)?(?:\+[\da-z.-]+)?$/i
const MAX_VERSION_CHARS = 64

/** `value` when it is a bounded semantic version, else `undefined`. */
export function parseActionVersion(value: unknown): string | undefined {
  return typeof value === 'string' && value.length <= MAX_VERSION_CHARS && VERSION.test(value) ? value : undefined
}

/**
 * The version baked into this bundle, or `undefined` when none was or the baked value is not a semantic version. Unbundled code
 * (tests, `tsx`) has no definition, and `typeof` is the one test that does not throw for it.
 */
export function bakedActionVersion(): string | undefined {
  return parseActionVersion(
    typeof FRO_BOT_BAKED_ACTION_VERSION === 'undefined' ? undefined : FRO_BOT_BAKED_ACTION_VERSION,
  )
}
