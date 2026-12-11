import {describe, expect, it} from 'vitest'
import {
  ROOT_CHAIN_MOUNTS_CHARS,
  ROOT_CHAIN_TAIL_CHARS,
  rootChainMounts,
  rootChainReport,
  rootChainTail,
} from './sandbox-namespace.js'

/** A builder report as long as the builder lets one be: a 160-character operation and a 240-character detail. */
function longReport(stage: string): string {
  return `${JSON.stringify({view: 'failed', stage, op: `mount ${'x'.repeat(150)}`, detail: `exited non-zero: ${'e'.repeat(220)}`})}\n`
}

describe('rootChainReport', () => {
  it('reads the stage of a report that is longer than the tail, from the whole text', () => {
    // #given a report whose stage is in its first characters, and more text before it than the tail holds
    const text = `${'noise '.repeat(100)}\n${longReport('seal')}`

    // #when the tail is cut and the report is read
    const tail = rootChainTail(text)
    const report = rootChainReport(text)

    // #then the tail lost the stage and the report did not
    expect(tail).not.toContain('"stage"')
    expect(tail.length).toBeLessThanOrEqual(ROOT_CHAIN_TAIL_CHARS + 3)
    expect(report).toEqual({stage: 'seal'})
  })

  it('takes the last report when there are several, and ignores lines that are not a report', () => {
    // #given two reports and junk between and after
    const first = `${JSON.stringify({view: 'failed', stage: 'bind'})}\n`
    const second = `${JSON.stringify({view: 'failed', stage: 'verify'})}\n`

    // #then the last one wins
    expect(rootChainReport(`${first}junk {not json\n${second}trailing text\n`)).toEqual({stage: 'verify'})
  })

  it.each([
    ['no report', 'pivot_root: failed to change root\n'],
    ['a stage that is not a plain word', `${JSON.stringify({view: 'failed', stage: 'Seal Now!'})}\n`],
    ['a stage that is too long', `${JSON.stringify({view: 'failed', stage: 'abcdefghijklmnopq'})}\n`],
    ['a report that did not fail', `${JSON.stringify({view: 'ok', stage: 'seal'})}\n`],
    ['null', null],
  ])('finds no stage in %s', (_label, text) => {
    // #given text that is not a usable report
    // #then there is no stage
    expect(rootChainReport(text)).toEqual({stage: null})
  })
})

describe('rootChainMounts', () => {
  it('reads the mount lines of the last failure report as one printable fragment', () => {
    // #given a failure report with mount lines, after an unrelated line
    const report = JSON.stringify({
      view: 'failed',
      stage: 'verify',
      mounts: ['50<104 /r/dev/shm rw tmpfs'],
      table: ['101<1 /r/proc ro proc'],
      detail: 'x',
    })

    // #when read
    const mounts = rootChainMounts(`noise\n${report}\n`)

    // #then both lists are in the fragment
    expect(mounts).toBe('mounts: 50<104 /r/dev/shm rw tmpfs | table: 101<1 /r/proc ro proc')
  })

  it('puts the failing mounts first, so the cut at the end never takes them', () => {
    // #given a report whose other mounts fill far more than the bound
    const other = Array.from({length: 400}, (_, index) => `${index}<1 /r/path/${index} ro ext4`)
    const text = `${JSON.stringify({view: 'failed', stage: 'verify', failing: ['9<1 /r/srv/alone rw ext4'], mounts: other})}\n`

    // #when read
    const mounts = rootChainMounts(text)

    // #then the failing mount leads the fragment and the fragment is bounded
    expect(mounts.startsWith('failing: 9<1 /r/srv/alone rw ext4 | mounts: ')).toBe(true)
    expect(mounts.length).toBeLessThanOrEqual(ROOT_CHAIN_MOUNTS_CHARS + 3)
  })

  it('is empty without a report, without mount lines or for text that is not a report', () => {
    // #given reports with no mount lines, and junk
    // #when read
    // #then nothing is returned
    expect(rootChainMounts(null)).toBe('')
    expect(rootChainMounts('{"view":"failed","stage":"seal"}\n')).toBe('')
    expect(rootChainMounts('{not json\n')).toBe('')
  })

  it('is bounded', () => {
    // #given a report with far too many mount lines
    const mounts = Array.from({length: 2000}, (_, index) => `${index}<1 /r/path/${index} ro ext4`)
    const text = `${JSON.stringify({view: 'failed', stage: 'verify', mounts})}\n`

    // #when read
    // #then the fragment is cut to the bound
    expect(rootChainMounts(text).length).toBeLessThanOrEqual(ROOT_CHAIN_MOUNTS_CHARS + 3)
  })
})
