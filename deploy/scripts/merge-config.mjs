// merge-config.mjs — OpenCode config merger for the workspace executor.
// Pure ESM, no build step. Used by workspace-entrypoint.sh.

import {fileURLToPath} from 'node:url'
import process from 'node:process'

/**
 * Merge an overlay and optional model into a base OpenCode config object.
 *
 * @param {object} baseObj - Parsed base config object.
 * @param {string} overlayRaw - Raw WORKSPACE_OPENCODE_CONFIG env string (may be empty).
 * @param {string} modelRaw - Raw WORKSPACE_OPENCODE_MODEL env string (may be empty).
 * @returns {{ ok: true, config: object, warnings: string[] } | { ok: false, error: string }} Merge result.
 */
export function mergeConfig(baseObj, overlayRaw, modelRaw) {
  const model = (modelRaw ?? '').trim()

  // Model validation — mirrors src/harness/config/inputs.ts parseModelInput semantics.
  let normalizedModel = ''
  if (model !== '') {
    const formError = {
      ok: false,
      error:
        'WORKSPACE_OPENCODE_MODEL must be in provider/model form, optionally with #variant (e.g. anthropic/claude-sonnet-4-6)',
    }
    const slashIdx = model.indexOf('/')
    if (slashIdx === -1) return formError
    const providerID = model.slice(0, slashIdx).trim()
    const [modelID, variant, ...extra] = model
      .slice(slashIdx + 1)
      .split('#')
      .map(part => part.trim())
    if (providerID === '' || providerID.includes('#') || modelID === '' || variant === '' || extra.length > 0) {
      return formError
    }
    if ([providerID, modelID, variant ?? ''].some(part => /\p{Cc}/u.test(part))) {
      return {ok: false, error: 'WORKSPACE_OPENCODE_MODEL must not contain control characters'}
    }
    normalizedModel = `${providerID}/${modelID}${variant === undefined ? '' : `#${variant}`}`
  }

  let overlay = {}
  if ((overlayRaw ?? '').trim() !== '') {
    try {
      overlay = JSON.parse(overlayRaw)
    } catch {
      return {ok: false, error: 'WORKSPACE_OPENCODE_CONFIG is not valid JSON'}
    }
    if (typeof overlay !== 'object' || overlay === null || Array.isArray(overlay)) {
      return {ok: false, error: 'WORKSPACE_OPENCODE_CONFIG must be a JSON object'}
    }
  }

  const merged = {...baseObj, ...overlay}

  // Keep the plugin entries of the base and the overlay: union, dedup, strings only.
  const basePlugins = Array.isArray(baseObj.plugin) ? baseObj.plugin : []
  const overlayPlugins = Array.isArray(overlay.plugin) ? overlay.plugin.filter(p => typeof p === 'string') : []
  merged.plugin = Array.from(new Set([...basePlugins, ...overlayPlugins]))

  // Never allow autoupdate; version is pinned.
  merged.autoupdate = false

  // Pin subagent_depth to 1, unconditionally, after the overlay spread — so no
  // overlay value can survive. Upstream cancellation walks RUNNING jobs only,
  // so a completed child that links the root session to a still-running
  // grandchild is never walked at depth > 1, letting that grandchild outlive a
  // cancellation meant to stop it. Depth one makes that path structurally
  // unreachable (the server's own config content pins it the same way).
  const warnings = []
  const hasSuppliedDepth = Object.prototype.hasOwnProperty.call(merged, 'subagent_depth')
  const suppliedDepth = merged.subagent_depth
  merged.subagent_depth = 1
  if (hasSuppliedDepth && suppliedDepth !== 1) {
    warnings.push(
      `subagent_depth overridden to 1 (supplied ${JSON.stringify(suppliedDepth)}). Nested subagent depth is pinned to avoid an unreachable grandchild-cancellation gap.`,
    )
  }

  // Model wins if non-empty.
  if (normalizedModel !== '') merged.model = normalizedModel

  pinDefaultAgentModel(merged)

  return {ok: true, config: merged, warnings}
}

/**
 * Name the configured model on the default agent, unless the operator already named one there. A thread's session
 * outlives a model change, and without a model on the agent OpenCode keeps a session on the model its last step ran on.
 * An agent is taken whole from `agents`, else `mode`, else `agent`, so the model goes where the agent is configured.
 */
function pinDefaultAgentModel(config) {
  if (typeof config.model !== 'string' || config.model === '') return
  const id = typeof config.default_agent === 'string' ? config.default_agent : 'build'
  const section = ['agents', 'mode', 'agent'].find(key => isObject(config[key]?.[id])) ?? 'agents'
  const agent = config[section]?.[id] ?? {}
  if (agent.model !== undefined) return
  config[section] = {...config[section], [id]: {...agent, model: config.model}}
}

function isObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

// CLI main guard: node merge-config.mjs <config-file-path>
if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const fs = await import('node:fs')

  const cfgPath = process.argv[2]
  let base
  try {
    base = JSON.parse(fs.readFileSync(cfgPath, 'utf8'))
  } catch (error) {
    process.stderr.write(`cannot read base opencode config: ${error.message}\n`)
    process.exit(2)
  }

  const overlayRaw = process.env.WORKSPACE_OPENCODE_CONFIG ?? ''
  const modelRaw = process.env.WORKSPACE_OPENCODE_MODEL ?? ''

  const result = mergeConfig(base, overlayRaw, modelRaw)
  if (result.ok === false) {
    process.stderr.write(`${result.error}\n`)
    process.exit(2)
  }

  for (const warning of result.warnings) {
    process.stderr.write(`warning: ${warning}\n`)
  }

  const output = `${JSON.stringify(result.config, null, 2)}\n`
  const tmpPath = `${cfgPath}.tmp-${process.pid}`
  try {
    fs.writeFileSync(tmpPath, output, {encoding: 'utf8', flag: 'wx'})
    fs.renameSync(tmpPath, cfgPath)
  } catch (error) {
    process.stderr.write(`cannot write opencode config: ${error.message}\n`)
    // Clean up temp file if it exists
    try {
      fs.unlinkSync(tmpPath)
    } catch {
      /* ignore */
    }
    process.exit(2)
  }

  process.exit(0)
}
