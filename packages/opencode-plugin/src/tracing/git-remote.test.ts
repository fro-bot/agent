/** The local repository slug: a strict github.com remote parser, and a `node:fs`-only reader of a checkout's `origin`. */

import {mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'

import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest'

import {createRepositoryResolver, readOriginRemote, slugFromRemote} from './git-remote.js'

describe('slugFromRemote', () => {
  it.each([
    ['https://github.com/acme/widget.git', 'acme/widget'],
    ['https://github.com/acme/widget', 'acme/widget'],
    ['https://github.com/acme/widget/', 'acme/widget'],
    ['https://github.com/acme/widget.git/', 'acme/widget'],
    ['https://GitHub.com/acme/widget.git', 'acme/widget'],
    ['git@github.com:acme/widget.git', 'acme/widget'],
    ['git@github.com:acme/widget', 'acme/widget'],
    ['ssh://git@github.com/acme/widget.git', 'acme/widget'],
    ['ssh://git@github.com/acme/widget', 'acme/widget'],
    ['https://github.com/fro-bot/agent.git', 'fro-bot/agent'],
    ['https://github.com/a/.github', 'a/.github'],
    ['https://github.com/a/my_repo.v2-final', 'a/my_repo.v2-final'],
    ['https://github.com/a/repo.git.git', 'a/repo.git'],
  ])('accepts %s', (remote, slug) => {
    expect(slugFromRemote(remote)).toBe(slug)
  })

  it('drops credentials from an https remote and never returns them', () => {
    // #given a remote that carries a user and a token
    const slug = slugFromRemote('https://x-access-token:ghp_secret@github.com/acme/widget.git')

    // #then only the slug comes out
    expect(slug).toBe('acme/widget')
  })

  it.each([
    ['another host', 'https://gitlab.com/acme/widget.git'],
    ['a look-alike host', 'https://github.com.evil.example/acme/widget.git'],
    ['a look-alike prefix', 'https://notgithub.com/acme/widget.git'],
    ['github.com in the path', 'https://evil.example/github.com/acme/widget.git'],
    ['github.com as the user', 'https://github.com@evil.example/acme/widget.git'],
    ['an enterprise host', 'https://github.example.com/acme/widget.git'],
    ['plain http', 'http://github.com/acme/widget.git'],
    ['the git protocol', 'git://github.com/acme/widget.git'],
    ['a file url', 'file:///home/me/widget'],
    ['a local path', '/home/me/widget'],
    ['a relative path', '../widget'],
    ['an https port', 'https://github.com:8443/acme/widget.git'],
    ['an ssh port', 'ssh://git@github.com:2222/acme/widget.git'],
    ['an scp remote of another user', 'evil@github.com:acme/widget.git'],
    ['an scp remote of another host', 'git@gitlab.com:acme/widget.git'],
    ['an ssh url of another user', 'ssh://evil@github.com/acme/widget.git'],
    ['an ssh url with no user', 'ssh://github.com/acme/widget.git'],
    ['an empty string', ''],
    ['a query', 'https://github.com/acme/widget.git?x=1'],
    ['a fragment', 'https://github.com/acme/widget.git#frag'],
    ['a newline', 'https://github.com/acme/widget.git\nhttps://evil.example/x'],
    ['a space', 'https://github.com/acme/wid get.git'],
  ])('rejects %s', (_label, remote) => {
    expect(slugFromRemote(remote)).toBeUndefined()
  })

  it.each([
    ['no repo', 'https://github.com/acme'],
    ['an extra path segment', 'https://github.com/acme/widget/tree/main'],
    ['an empty owner', 'https://github.com//widget.git'],
    ['an empty repo', 'https://github.com/acme/.git'],
    ['an owner that starts with a hyphen', 'https://github.com/-acme/widget.git'],
    ['an owner that ends with a hyphen', 'https://github.com/acme-/widget.git'],
    ['an owner with a dot', 'https://github.com/ac.me/widget.git'],
    ['an owner with an underscore', 'https://github.com/ac_me/widget.git'],
    ['an owner over 39 characters', `https://github.com/${'a'.repeat(40)}/widget.git`],
    ['a repo over 100 characters', `https://github.com/acme/${'r'.repeat(101)}.git`],
    ['a repo that is ..', 'https://github.com/acme/...git'],
    ['a repo that is .', 'https://github.com/acme/..git'],
    ['a repo with a percent escape', 'https://github.com/acme/wid%20get.git'],
    ['a repo with a colon', 'https://github.com/acme/wid:get.git'],
    ['an scp path with an extra segment', 'git@github.com:acme/widget/extra.git'],
    ['a url over the length bound', `https://github.com/acme/${'r'.repeat(600)}.git`],
  ])('rejects a malformed slug: %s', (_label, remote) => {
    expect(slugFromRemote(remote)).toBeUndefined()
  })

  it('accepts the longest owner and repo the rules allow', () => {
    // #given an owner of 39 characters and a repo of 100
    const owner = `a${'b'.repeat(37)}c`
    const repo = 'r'.repeat(100)

    // #then
    expect(slugFromRemote(`https://github.com/${owner}/${repo}.git`)).toBe(`${owner}/${repo}`)
  })
})

describe('readOriginRemote', () => {
  let root: string

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'git-remote-'))
  })
  afterEach(() => {
    rmSync(root, {recursive: true, force: true})
  })

  const config = (origin: string | undefined, extra = ''): string =>
    [
      '[core]',
      '\trepositoryformatversion = 0',
      ...(origin === undefined
        ? []
        : ['[remote "origin"]', `\turl = ${origin}`, '\tfetch = +refs/heads/*:refs/remotes/origin/*']),
      extra,
    ].join('\n')

  const checkout = (name: string, origin: string | undefined, extra?: string): string => {
    const directory = join(root, name)
    mkdirSync(join(directory, '.git'), {recursive: true})
    writeFileSync(join(directory, '.git', 'config'), config(origin, extra))
    return directory
  }

  it('reads origin from a .git directory', () => {
    expect(readOriginRemote(checkout('repo', 'https://github.com/acme/widget.git'))).toBe(
      'https://github.com/acme/widget.git',
    )
  })

  it('reads origin and not another remote', () => {
    // #given a checkout whose upstream is listed before its origin
    const directory = checkout('repo', 'https://github.com/acme/widget.git')
    writeFileSync(
      join(directory, '.git', 'config'),
      [
        '[remote "upstream"]',
        '\turl = https://github.com/other/thing.git',
        '[remote "origin"]',
        '\turl = https://github.com/acme/widget.git',
        '[branch "main"]',
        '\tremote = origin',
      ].join('\n'),
    )

    // #then
    expect(readOriginRemote(directory)).toBe('https://github.com/acme/widget.git')
  })

  it('reads the first url of origin, ignoring comments and a url outside the section', () => {
    // #given
    const directory = checkout('repo', undefined)
    writeFileSync(
      join(directory, '.git', 'config'),
      [
        '[remote "upstream"]',
        '  url = https://github.com/other/thing.git',
        '# a comment',
        '[remote "origin"]',
        '; another comment',
        '  URL=https://github.com/acme/widget.git  ',
        '  url = https://github.com/acme/second.git',
        '[remote "mirror"]',
        '  url = https://github.com/acme/mirror.git',
      ].join('\n'),
    )

    // #then
    expect(readOriginRemote(directory)).toBe('https://github.com/acme/widget.git')
  })

  it('is undefined when there is no origin, or origin has no url', () => {
    expect(readOriginRemote(checkout('none', undefined))).toBeUndefined()
    const bare = checkout('bare', undefined, '[remote "origin"]\n\tfetch = +refs/heads/*:refs/remotes/origin/*')
    expect(readOriginRemote(bare)).toBeUndefined()
  })

  it('is undefined for a directory that is not in a checkout, or does not exist', () => {
    const plain = join(root, 'plain')
    mkdirSync(plain)
    expect(readOriginRemote(plain)).toBeUndefined()
    expect(readOriginRemote(join(root, 'missing'))).toBeUndefined()
  })

  it('finds the checkout from a directory inside it', () => {
    // #given a session started in a subdirectory
    const directory = checkout('repo', 'https://github.com/acme/widget.git')
    const inside = join(directory, 'packages', 'a')
    mkdirSync(inside, {recursive: true})

    // #then
    expect(readOriginRemote(inside)).toBe('https://github.com/acme/widget.git')
  })

  it('follows a .git file that names a gitdir, relative to the file', () => {
    // #given a checkout whose .git is a file pointing at a sibling directory (a submodule or a separate git dir)
    const directory = join(root, 'sub')
    mkdirSync(directory)
    mkdirSync(join(root, 'store'))
    writeFileSync(join(root, 'store', 'config'), config('git@github.com:acme/widget.git'))
    writeFileSync(join(directory, '.git'), 'gitdir: ../store\n')

    // #then
    expect(readOriginRemote(directory)).toBe('git@github.com:acme/widget.git')
  })

  it('follows a worktree to the common directory for the config', () => {
    // #given a main checkout and a linked worktree: .git file -> .git/worktrees/wt, whose commondir is ../..
    const main = checkout('main', 'https://github.com/acme/widget.git')
    const gitdir = join(main, '.git', 'worktrees', 'wt')
    mkdirSync(gitdir, {recursive: true})
    writeFileSync(join(gitdir, 'commondir'), '../..\n')
    writeFileSync(join(gitdir, 'config.worktree'), '[core]\n\tbare = false\n')
    const worktree = join(root, 'wt')
    mkdirSync(worktree)
    writeFileSync(join(worktree, '.git'), `gitdir: ${gitdir}\n`)

    // #then the origin is the main checkout's
    expect(readOriginRemote(worktree)).toBe('https://github.com/acme/widget.git')
  })

  it('is undefined for a .git file that is not a gitdir pointer, or points nowhere', () => {
    const a = join(root, 'a')
    mkdirSync(a)
    writeFileSync(join(a, '.git'), 'not a pointer')
    const b = join(root, 'b')
    mkdirSync(b)
    writeFileSync(join(b, '.git'), 'gitdir: /no/such/place\n')

    expect(readOriginRemote(a)).toBeUndefined()
    expect(readOriginRemote(b)).toBeUndefined()
  })

  it('reads at most a bounded amount of a config, and is undefined rather than wrong when the url is past it', () => {
    // #given a config padded far past the bound before its origin section
    const directory = checkout('big', undefined)
    writeFileSync(
      join(directory, '.git', 'config'),
      `${'# padding\n'.repeat(20_000)}[remote "origin"]\n\turl = https://github.com/acme/widget.git\n`,
    )

    // #then
    expect(readOriginRemote(directory)).toBeUndefined()
  })

  it('does not throw on a symlink loop', () => {
    // #given a .git that is a link to itself
    const directory = join(root, 'loop')
    mkdirSync(directory)
    symlinkSync(join(directory, '.git'), join(directory, '.git'))

    // #then
    expect(readOriginRemote(directory)).toBeUndefined()
  })
})

describe('createRepositoryResolver', () => {
  it('resolves a directory to the slug of its origin', () => {
    // #given
    const resolve = createRepositoryResolver(() => 'https://github.com/acme/widget.git')

    // #then
    expect(resolve('/work/widget')).toBe('acme/widget')
  })

  it('is undefined for a remote that is not a github.com slug', () => {
    expect(createRepositoryResolver(() => 'https://gitlab.com/acme/widget.git')('/work/x')).toBeUndefined()
    expect(createRepositoryResolver(() => undefined)('/work/x')).toBeUndefined()
  })

  it('reads each directory once, whatever the answer', () => {
    // #given a reader that finds a slug for one directory and none for the other
    const read = vi.fn((directory: string) => (directory === '/a' ? 'https://github.com/acme/widget.git' : undefined))
    const resolve = createRepositoryResolver(read)

    // #when each is asked twice
    resolve('/a')
    resolve('/a')
    resolve('/b')
    resolve('/b')

    // #then
    expect(read).toHaveBeenCalledTimes(2)
  })

  it('leaves the value unset when the reader throws, and does not read again', () => {
    // #given a reader that always fails
    const read = vi.fn(() => {
      throw new Error('EACCES')
    })
    const resolve = createRepositoryResolver(read)

    // #then
    expect(resolve('/a')).toBeUndefined()
    expect(resolve('/a')).toBeUndefined()
    expect(read).toHaveBeenCalledTimes(1)
  })

  it('keeps a bounded number of directories', () => {
    // #given a resolver that holds two
    const read = vi.fn(() => 'https://github.com/acme/widget.git')
    const resolve = createRepositoryResolver(read, 2)

    // #when three directories are read, then the first again
    resolve('/a')
    resolve('/b')
    resolve('/c')
    resolve('/a')

    // #then the oldest was forgotten
    expect(read).toHaveBeenCalledTimes(4)
  })
})
