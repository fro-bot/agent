import {describe, expect, it, vi} from 'vitest'
import {detectArtifacts} from './streaming-v2.js'

describe('detectArtifacts', () => {
  it('detects PR creation from output', () => {
    const prsCreated: string[] = []
    const command = 'gh pr create --title "Test"'
    const output = 'https://github.com/owner/repo/pull/123'

    detectArtifacts(command, output, prsCreated, [], () => {})

    expect(prsCreated).toEqual(['https://github.com/owner/repo/pull/123'])
  })

  it('prevents spoofed PR URLs', () => {
    const prsCreated: string[] = []
    const command = 'gh pr create'
    const output = 'https://attacker-github.com/owner/repo/pull/123'

    detectArtifacts(command, output, prsCreated, [], () => {})

    expect(prsCreated).toEqual([])
  })

  it('detects commits from git output', () => {
    const commitsCreated: string[] = []
    const command = 'git commit -m "feat: test"'
    const output = '[main abc1234] feat: test'

    detectArtifacts(command, output, [], commitsCreated, () => {})

    expect(commitsCreated).toEqual(['abc1234'])
  })

  it('detects comment posting', () => {
    const onCommentPosted = vi.fn()
    const command = 'gh issue comment 1 --body "hello"'
    const output = 'https://github.com/owner/repo/issues/1#issuecomment-12345'

    detectArtifacts(command, output, [], [], onCommentPosted)

    expect(onCommentPosted).toHaveBeenCalled()
  })

  it('ignores spoofed comment URLs', () => {
    const onCommentPosted = vi.fn()
    const command = 'gh issue comment 1'
    const output = 'https://attacker-github.com/owner/repo/issues/1#issuecomment-12345'

    detectArtifacts(command, output, [], [], onCommentPosted)

    expect(onCommentPosted).not.toHaveBeenCalled()
  })

  it('ignores comments that do not have #issuecomment fragment', () => {
    const onCommentPosted = vi.fn()
    const command = 'gh issue comment 1'
    const output = 'https://github.com/owner/repo/issues/1' // Missing #issuecomment

    detectArtifacts(command, output, [], [], onCommentPosted)

    expect(onCommentPosted).not.toHaveBeenCalled()
  })

  it('increments the comment count when a gh self-post command is scraped from output', () => {
    const onCommentPosted = vi.fn()
    const commentsPostedUrls: string[] = []
    const command = 'gh pr comment 42 --body "review notes"'
    const output = 'https://github.com/owner/repo/pull/42#issuecomment-98765'

    detectArtifacts(command, output, [], [], onCommentPosted, commentsPostedUrls)

    expect(onCommentPosted).toHaveBeenCalledTimes(1)
    expect(commentsPostedUrls).toEqual(['https://github.com/owner/repo/pull/42#issuecomment-98765'])
  })

  it('does not report a posted comment when no gh comment command was run', () => {
    // Response-file-convention flows never run `gh issue comment`/`gh pr comment` —
    // the credential is withheld and the model writes a file instead. The
    // comment count for those runs comes from the finalize post, not this scan.
    const onCommentPosted = vi.fn()
    const commentsPostedUrls: string[] = []
    const command = 'cat response.md'
    const output = 'https://github.com/owner/repo/pull/42#issuecomment-98765'

    detectArtifacts(command, output, [], [], onCommentPosted, commentsPostedUrls)

    expect(onCommentPosted).not.toHaveBeenCalled()
    expect(commentsPostedUrls).toEqual([])
  })

  describe('discussion replies posted with the addDiscussionComment mutation', () => {
    const COMMAND =
      "gh api graphql -f query='mutation($id:ID!,$body:String!){addDiscussionComment(input:{discussionId:$id,body:$body}){comment{id url}}}' -f id=D_1 -F body=@- <<'EOF'\nhi\nEOF"
    const SUCCESS = JSON.stringify({
      data: {
        addDiscussionComment: {
          comment: {id: 'DC_1', url: 'https://github.com/owner/repo/discussions/9#discussioncomment-1'},
        },
      },
    })

    it('counts a successful mutation once, by the created comment', () => {
      const onCommentPosted = vi.fn()
      const commentsPostedUrls: string[] = []

      detectArtifacts(COMMAND, SUCCESS, [], [], onCommentPosted, commentsPostedUrls)
      detectArtifacts(COMMAND, SUCCESS, [], [], onCommentPosted, commentsPostedUrls)

      expect(onCommentPosted).toHaveBeenCalledTimes(1)
      expect(commentsPostedUrls).toEqual(['https://github.com/owner/repo/discussions/9#discussioncomment-1'])
    })

    it('counts a result that names only the comment id', () => {
      const onCommentPosted = vi.fn()

      detectArtifacts(
        COMMAND,
        JSON.stringify({data: {addDiscussionComment: {comment: {id: 'DC_2'}}}}),
        [],
        [],
        onCommentPosted,
      )

      expect(onCommentPosted).toHaveBeenCalledTimes(1)
    })

    it.each([
      ['a GraphQL error', JSON.stringify({data: null, errors: [{message: 'Could not resolve to a node'}]})],
      ['a null mutation', JSON.stringify({data: {addDiscussionComment: null}})],
      ['output that is not JSON', 'gh: Resource not accessible by personal access token (HTTP 403)'],
      ['an empty result', ''],
    ])('does not count %s', (_label, output) => {
      const onCommentPosted = vi.fn()

      detectArtifacts(COMMAND, output, [], [], onCommentPosted)

      expect(onCommentPosted).not.toHaveBeenCalled()
    })

    it.each([
      [
        'a query',
        'gh api graphql -f query=\'query{repository(owner:"o",name:"r"){discussion(number:9){id}}}\'',
        JSON.stringify({data: {repository: {discussion: {id: 'D_1'}}}}),
      ],
      [
        'another mutation',
        "gh api graphql -f query='mutation{addReaction(input:{}){reaction{id}}}'",
        JSON.stringify({data: {addReaction: {reaction: {id: 'R_1'}}}}),
      ],
      ['a mutation echoed without the command', 'echo addDiscussionComment', SUCCESS],
      ['a plain gh api call', 'gh api repos/o/r/issues/1', SUCCESS],
    ])('does not count %s', (_label, command, output) => {
      const onCommentPosted = vi.fn()

      detectArtifacts(command, output, [], [], onCommentPosted)

      expect(onCommentPosted).not.toHaveBeenCalled()
    })
  })
})
