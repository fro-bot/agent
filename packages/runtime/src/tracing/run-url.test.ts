import {describe, expect, it} from 'vitest'
import {pipelineRunUrl} from './run-url.js'

// The plugin's span tests (`genai-attributes.cicd.test.ts`) pin the same forms through the plugin's span mapping; both go
// through this one builder, so they cannot drift apart.
const IDENTITY = {repository: 'fro-bot/agent', runId: '4242', attempt: '2'}

describe('pipelineRunUrl', () => {
  it('builds a re-run’s URL with /attempts/<n>', () => {
    expect(pipelineRunUrl('https://github.com', IDENTITY)).toBe(
      'https://github.com/fro-bot/agent/actions/runs/4242/attempts/2',
    )
  })

  it('leaves /attempts/ out of the first attempt, as GitHub’s html_url has it, on a server with a port', () => {
    expect(pipelineRunUrl('https://ghe.example.com:8443', {...IDENTITY, attempt: '1'})).toBe(
      'https://ghe.example.com:8443/fro-bot/agent/actions/runs/4242',
    )
  })

  it('does not double the slash when the server URL ends in one', () => {
    expect(pipelineRunUrl('https://github.com/', IDENTITY)).toBe(
      'https://github.com/fro-bot/agent/actions/runs/4242/attempts/2',
    )
    expect(pipelineRunUrl('https://ghe.example.com:8443/', {...IDENTITY, attempt: '1'})).toBe(
      'https://ghe.example.com:8443/fro-bot/agent/actions/runs/4242',
    )
  })

  it.each([
    ['a repository with no owner', {repository: 'agent'}],
    ['a repository with a path', {repository: 'fro-bot/agent/extra'}],
    ['a dot-path owner', {repository: '../agent'}],
    ['a dot-path repository', {repository: 'fro-bot/..'}],
    ['a repository with a query', {repository: 'fro-bot/agent?x=1'}],
    ['a non-numeric run id', {runId: '42/../x'}],
    ['an empty run id', {runId: ''}],
    ['a run id over 20 digits', {runId: '1'.repeat(21)}],
    ['a non-numeric attempt', {attempt: 'latest'}],
    ['an empty attempt', {attempt: ''}],
  ])('gives no URL for %s, never a guessed one', (_name, override) => {
    expect(pipelineRunUrl('https://github.com', {...IDENTITY, ...override})).toBeUndefined()
  })
})
