import * as fs from 'node:fs/promises'
import * as os from 'node:os'
import * as path from 'node:path'
import {afterEach, beforeEach, describe, expect, it} from 'vitest'
import {createMockLogger} from '../../shared/test-helpers.js'
import {MAX_RECEIPT_ITEMS, parseReceiptUrl, readDeliveryReceipt, type ReceiptScope} from './delivery-receipt.js'

const scope: ReceiptScope = {serverUrl: 'https://github.com', owner: 'fro-bot', repo: 'agent'}
const BASE = 'https://github.com/fro-bot/agent'

describe('parseReceiptUrl', () => {
  it.each([
    [`${BASE}/issues/12`, {kind: 'issue', number: 12}],
    [`${BASE}/pull/7`, {kind: 'pull', number: 7}],
    [`${BASE}/issues/12#issuecomment-345`, {kind: 'issue-comment', number: 12, commentId: 345, parent: 'issue'}],
    [`${BASE}/pull/7#issuecomment-345`, {kind: 'issue-comment', number: 7, commentId: 345, parent: 'pull'}],
    [`${BASE}/pull/7#discussion_r987`, {kind: 'review-comment', number: 7, commentId: 987}],
    ['https://GitHub.com/FRO-BOT/Agent/issues/3', {kind: 'issue', number: 3}],
  ])('parses %s', (url, expected) => {
    expect(parseReceiptUrl(url, scope)).toEqual(expected)
  })

  it.each([
    ['another repository', 'https://github.com/fro-bot/other/issues/1'],
    ['another owner', 'https://github.com/someone/agent/issues/1'],
    ['another host', 'https://example.com/fro-bot/agent/issues/1'],
    ['a lookalike host', 'https://github.com.evil.test/fro-bot/agent/issues/1'],
    ['a different scheme', 'http://github.com/fro-bot/agent/issues/1'],
    ['credentials in the URL', 'https://user:pw@github.com/fro-bot/agent/issues/1'],
    ['a query string', `${BASE}/issues/1?x=1`],
    ['a bare question mark', `${BASE}/issues/1?`],
    ['another fragment', `${BASE}/issues/1#event-123`],
    ['a review fragment', `${BASE}/pull/1#pullrequestreview-5`],
    ['an empty fragment', `${BASE}/issues/1#`],
    ['a discussion fragment on an issue', `${BASE}/issues/1#discussion_r5`],
    ['a trailing slash', `${BASE}/issues/1/`],
    ['an extra path segment', `${BASE}/pull/1/files`],
    ['a zero number', `${BASE}/issues/0`],
    ['a leading-zero number', `${BASE}/issues/01`],
    ['a non-numeric id', `${BASE}/issues/1#issuecomment-abc`],
    ['a discussions URL', `${BASE}/discussions/1`],
    ['plain text', 'not a url'],
    ['an empty string', ''],
  ])('rejects %s', (_label, url) => {
    expect(parseReceiptUrl(url, scope)).toBeNull()
  })

  it('compares the host with the run server, port included', () => {
    const ghes: ReceiptScope = {serverUrl: 'https://ghes.example.com:8443', owner: 'fro-bot', repo: 'agent'}

    expect(parseReceiptUrl('https://ghes.example.com:8443/fro-bot/agent/issues/2', ghes)).toEqual({
      kind: 'issue',
      number: 2,
    })
    expect(parseReceiptUrl('https://ghes.example.com/fro-bot/agent/issues/2', ghes)).toBeNull()
  })

  it('rejects every URL when the run server is not a usable URL', () => {
    expect(parseReceiptUrl(`${BASE}/issues/1`, {...scope, serverUrl: 'nonsense'})).toBeNull()
  })
})

describe('readDeliveryReceipt', () => {
  let dir: string
  let receiptPath: string

  beforeEach(async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), 'fro-bot-receipt-test-'))
    receiptPath = path.join(dir, 'nonce.receipt.json')
  })

  afterEach(async () => {
    await fs.rm(dir, {recursive: true, force: true})
  })

  it('parses one comment, one review comment and one issue into three typed targets', async () => {
    // #given a receipt in a different letter case than the run's repository
    await fs.writeFile(
      receiptPath,
      JSON.stringify([
        `${BASE}/issues/12#issuecomment-345`,
        'https://github.com/Fro-Bot/AGENT/pull/7#discussion_r987',
        `${BASE}/issues/4`,
      ]),
    )

    // #when it is read
    const receipt = await readDeliveryReceipt(receiptPath, scope, createMockLogger())

    // #then each item is typed
    expect(receipt).toEqual({
      status: 'targets',
      targets: [
        {kind: 'issue-comment', number: 12, commentId: 345, parent: 'issue'},
        {kind: 'review-comment', number: 7, commentId: 987},
        {kind: 'issue', number: 4},
      ],
    })
  })

  it('accepts exactly the item cap', async () => {
    await fs.writeFile(
      receiptPath,
      JSON.stringify(Array.from({length: MAX_RECEIPT_ITEMS}, (_, index) => `${BASE}/issues/${index + 1}`)),
    )

    const receipt = await readDeliveryReceipt(receiptPath, scope, createMockLogger())

    expect(receipt.status).toBe('targets')
  })

  it('is not-delivered when the file is missing (AE2)', async () => {
    const receipt = await readDeliveryReceipt(receiptPath, scope, createMockLogger())

    expect(receipt).toEqual({status: 'rejected', reason: 'not-delivered'})
  })

  it('is not-delivered for an empty list', async () => {
    await fs.writeFile(receiptPath, '[]')

    expect(await readDeliveryReceipt(receiptPath, scope, createMockLogger())).toEqual({
      status: 'rejected',
      reason: 'not-delivered',
    })
  })

  it.each([
    ['invalid JSON', '{not json'],
    ['an object', '{"urls": []}'],
    ['a string', '"https://github.com/fro-bot/agent/issues/1"'],
    ['a non-string item', '[1]'],
    ['a null item', '[null]'],
    ['an item over the cap', JSON.stringify(Array.from({length: MAX_RECEIPT_ITEMS + 1}, () => `${BASE}/issues/1`))],
    ['an empty file', ''],
  ])('is not-delivered for %s', async (_label, content) => {
    await fs.writeFile(receiptPath, content)

    expect(await readDeliveryReceipt(receiptPath, scope, createMockLogger())).toEqual({
      status: 'rejected',
      reason: 'not-delivered',
    })
  })

  it('is not-delivered for an oversized file', async () => {
    await fs.writeFile(receiptPath, JSON.stringify([`${BASE}/issues/1`, 'x'.repeat(40_000)]))

    expect(await readDeliveryReceipt(receiptPath, scope, createMockLogger())).toEqual({
      status: 'rejected',
      reason: 'not-delivered',
    })
  })

  it('is not-delivered for a symlink, and never reads what it points to', async () => {
    const target = path.join(dir, 'elsewhere.json')
    await fs.writeFile(target, JSON.stringify([`${BASE}/issues/1`]))
    await fs.symlink(target, receiptPath)

    expect(await readDeliveryReceipt(receiptPath, scope, createMockLogger())).toEqual({
      status: 'rejected',
      reason: 'not-delivered',
    })
  })

  it('is not-delivered when the path is a directory', async () => {
    await fs.mkdir(receiptPath)

    expect(await readDeliveryReceipt(receiptPath, scope, createMockLogger())).toEqual({
      status: 'rejected',
      reason: 'not-delivered',
    })
  })

  it.each([
    ['another repository (AE3)', 'https://github.com/fro-bot/other/issues/1'],
    ['another host', 'https://example.com/fro-bot/agent/issues/1'],
    ['a query string', `${BASE}/issues/1?x=1`],
    ['another fragment', `${BASE}/issues/1#event-1`],
    ['text that is not a URL', 'trust me'],
  ])('is wrong-target for %s, even beside a valid item', async (_label, url) => {
    await fs.writeFile(receiptPath, JSON.stringify([`${BASE}/issues/2#issuecomment-9`, url]))

    expect(await readDeliveryReceipt(receiptPath, scope, createMockLogger())).toEqual({
      status: 'rejected',
      reason: 'wrong-target',
    })
  })

  it('logs no receipt content when it rejects', async () => {
    await fs.writeFile(receiptPath, JSON.stringify(['https://secret.example.test/leak?token=abc']))
    const logger = createMockLogger()

    await readDeliveryReceipt(receiptPath, scope, logger)

    const logged = JSON.stringify([
      ...(logger.debug as unknown as {mock: {calls: unknown[]}}).mock.calls,
      ...(logger.info as unknown as {mock: {calls: unknown[]}}).mock.calls,
      ...(logger.warning as unknown as {mock: {calls: unknown[]}}).mock.calls,
    ])
    expect(logged).not.toContain('secret.example.test')
    expect(logged).not.toContain('token=abc')
  })
})
