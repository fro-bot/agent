/** The local repository slug: a strict github.com remote parser, and a non-blocking reader of a checkout's `origin`. */

import {execFileSync} from 'node:child_process'
import {
  closeSync,
  constants,
  mkdirSync,
  mkdtempSync,
  openSync,
  rmSync,
  symlinkSync,
  writeFileSync,
  writeSync,
} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import process from 'node:process'

import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest'

import {
  createRepositoryResolver,
  lookupOriginRemote,
  readOriginRemote,
  readRegularFile,
  slugFromRemote,
  TIMEOUT_COOLDOWN_MS,
  type OriginLookup,
} from './git-remote.js'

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

  it('reads origin from a .git directory', async () => {
    await expect(readOriginRemote(checkout('repo', 'https://github.com/acme/widget.git'))).resolves.toBe(
      'https://github.com/acme/widget.git',
    )
  })

  it('says how a lookup ended: found with the url, absent for a checkout with no origin, timeout past its deadline', async () => {
    // #given a checkout with an origin and one without
    const withOrigin = checkout('with', 'https://github.com/acme/widget.git')
    const withoutOrigin = checkout('without', undefined)

    // #then the url, a confirmed absence, and (for a deadline already behind us) no answer at all
    await expect(lookupOriginRemote(withOrigin)).resolves.toEqual({
      status: 'found',
      remote: 'https://github.com/acme/widget.git',
    })
    await expect(lookupOriginRemote(withoutOrigin)).resolves.toEqual({status: 'absent'})
    await expect(lookupOriginRemote(withOrigin, performance.now() - 1)).resolves.toEqual({status: 'timeout'})
  })

  it('reads origin and not another remote', async () => {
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
    await expect(readOriginRemote(directory)).resolves.toBe('https://github.com/acme/widget.git')
  })

  it('reads the first url of origin, ignoring comments and a url outside the section', async () => {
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
    await expect(readOriginRemote(directory)).resolves.toBe('https://github.com/acme/widget.git')
  })

  describe('the config syntax', () => {
    /** A checkout whose whole config is `text`. */
    const withConfig = (text: string): string => {
      const directory = checkout('syntax', undefined)
      writeFileSync(join(directory, '.git', 'config'), text)
      return directory
    }
    const ORIGIN = 'https://github.com/acme/widget.git'

    it('matches the remote’s name exactly, because git’s subsection names are case-sensitive', async () => {
      // #given a remote named Origin, which is not origin
      const directory = withConfig(`[remote "Origin"]\n\turl = ${ORIGIN}\n`)

      // #then
      await expect(readOriginRemote(directory)).resolves.toBeUndefined()
    })

    it('keeps section names case-insensitive, as git does', async () => {
      await expect(readOriginRemote(withConfig(`[REMOTE "origin"]\n\tURL = ${ORIGIN}\n`))).resolves.toBe(ORIGIN)
    })

    it.each([
      ['another section that has an origin subsection', `[remotes "origin"]\n\turl = ${ORIGIN}\n`],
      ['a subsection that merely contains origin', `[remote "origin2"]\n\turl = ${ORIGIN}\n`],
      ['a subsection with a bracket in it', `[remote "o]rigin"]\n\turl = ${ORIGIN}\n`],
      ['text after the header that is not a comment', `[remote "origin"] url = ${ORIGIN}\n`],
      ['an unterminated subsection', `[remote "origin]\n\turl = ${ORIGIN}\n`],
      ['a header that is never closed', `[remote "origin"\n\turl = ${ORIGIN}\n`],
    ])('does not take %s for origin', async (_label, text) => {
      await expect(readOriginRemote(withConfig(text))).resolves.toBeUndefined()
    })

    it.each([
      ['a hash', '[remote "origin"] # the main remote'],
      ['a semicolon', '[remote "origin"] ; the main remote'],
      ['a hash with no space', '[remote "origin"]#main'],
      ['spaces inside the header', '[remote   "origin"]'],
    ])('reads a section header with %s after it', async (_label, header) => {
      await expect(readOriginRemote(withConfig(`${header}\n\turl = ${ORIGIN}\n`))).resolves.toBe(ORIGIN)
    })

    it.each([
      ['a quoted value', `url = "${ORIGIN}"`, ORIGIN],
      ['a quoted value with a comment after it', `url = "${ORIGIN}" # main`, ORIGIN],
      ['a hash comment after the value', `url = ${ORIGIN} # main`, ORIGIN],
      ['a semicolon comment after the value', `url = ${ORIGIN} ; main`, ORIGIN],
      ['a comment with no space before it', `url = ${ORIGIN}#main`, ORIGIN],
      [
        'a hash kept inside quotes',
        'url = "https://github.com/acme/widget.git#x"',
        'https://github.com/acme/widget.git#x',
      ],
      [
        'a semicolon kept inside quotes',
        'url = "https://github.com/acme/widget.git;x"',
        'https://github.com/acme/widget.git;x',
      ],
      [
        'a value quoted in two parts',
        'url = "https://github.com/"acme/widget.git',
        'https://github.com/acme/widget.git',
      ],
      [
        'an escaped quote',
        String.raw`url = "https://github.com/acme/wid\"get.git"`,
        'https://github.com/acme/wid"get.git',
      ],
      [
        'an escaped backslash',
        String.raw`url = "https://github.com/acme\\widget.git"`,
        String.raw`https://github.com/acme\widget.git`,
      ],
      ['spaces around the equals sign', `url   =   ${ORIGIN}   `, ORIGIN],
    ])('reads %s', async (_label, line, expected) => {
      await expect(readOriginRemote(withConfig(`[remote "origin"]\n\t${line}\n`))).resolves.toBe(expected)
    })

    it.each([
      ['an unterminated quote', 'url = "https://github.com/acme/widget.git'],
      ['an escape other than a quote or a backslash', String.raw`url = "https://github.com/acme/wid\nget.git"`],
      ['an escape outside quotes', String.raw`url = https://github.com/acme/wid\nget.git`],
      ['a value that is only a comment', 'url = # nothing'],
      ['a value that ends in a backslash', 'url = https://github.com/acme/widget.git\\'],
    ])('finds no url for %s', async (_label, line) => {
      await expect(readOriginRemote(withConfig(`[remote "origin"]\n\t${line}\n`))).resolves.toBeUndefined()
    })

    describe('a remote named origin that appears more than once, merged the way git merges sections', () => {
      const OTHER = 'https://github.com/other/thing.git'
      const FIRST = 'https://github.com/acme/first.git'

      it('finds the url in a later origin section when the first has none', async () => {
        // #given two origin sections, the first with only a fetch refspec
        const text = `[remote "origin"]\n\tfetch = +refs/heads/*:refs/remotes/origin/*\n[remote "origin"]\n\turl = ${ORIGIN}\n`

        // #then
        await expect(readOriginRemote(withConfig(text))).resolves.toBe(ORIGIN)
      })

      it('goes past another remote to the origin section that has the url', async () => {
        // #given origin without a url, a different remote with one, then origin again
        const text = [
          '[remote "origin"]',
          '\tfetch = +refs/heads/*:refs/remotes/origin/*',
          '[remote "upstream"]',
          `\turl = ${OTHER}`,
          '[remote "origin"]',
          `\turl = ${ORIGIN}`,
        ].join('\n')

        // #then the other remote's url is never taken for origin's
        await expect(readOriginRemote(withConfig(text))).resolves.toBe(ORIGIN)
      })

      it('takes the first url when several origin sections have one', async () => {
        // #given
        const text = `[remote "origin"]\n\turl = ${FIRST}\n[remote "origin"]\n\turl = ${ORIGIN}\n`

        // #then
        await expect(readOriginRemote(withConfig(text))).resolves.toBe(FIRST)
      })

      it('finds no url when a continuation sits in an origin section reached before the url', async () => {
        // #given a continued value in the first origin section, and the url in the second
        const text = `[remote "origin"]\n\tfetch = +refs/heads/*:\\\nrefs/remotes/origin/*\n[remote "origin"]\n\turl = ${ORIGIN}\n`

        // #then the first section may hide a header, so nothing after it is trusted
        await expect(readOriginRemote(withConfig(text))).resolves.toBeUndefined()
      })

      it('is not troubled by a later origin section once the url is found', async () => {
        // #given a url, a clean end of its section, and another origin section with a continued value
        const text = `[remote "origin"]\n\turl = ${ORIGIN}\n[remote "origin"]\n\tfetch = a\\\nb\n`

        // #then
        await expect(readOriginRemote(withConfig(text))).resolves.toBe(ORIGIN)
      })
    })

    describe('continuation lines (a trailing backslash joins the next line, so they are not guessed at)', () => {
      it('finds no url for an origin url split across two lines', async () => {
        // #given a valid github.com url that git would join into one value
        const text = `[remote "origin"]\n\turl = https://github.com/acme/\\\nwidget.git\n`

        // #then
        await expect(readOriginRemote(withConfig(text))).resolves.toBeUndefined()
      })

      it.each([
        ['before the url', '\tfetch = +refs/heads/*:\\\nrefs/remotes/origin/*\n\turl = '],
        ['after the url', '\turl = '],
      ])('finds no url when another value of the origin section is continued, %s', async (_label, shape) => {
        // #given a clean url and a continued fetch refspec in the same section
        const text = shape.startsWith('\turl')
          ? `[remote "origin"]\n\turl = ${ORIGIN}\n\tfetch = +refs/heads/*:\\\nrefs/remotes/origin/*\n`
          : `[remote "origin"]\n${shape}${ORIGIN}\n`

        // #then the section is not trusted
        await expect(readOriginRemote(withConfig(text))).resolves.toBeUndefined()
      })

      it('does not let a continued value fake a section header', async () => {
        // #given a value whose continuation line looks like the origin header, and a url below it
        const text = `[core]\n\tnote = look \\\n[remote "origin"]\n\turl = ${ORIGIN}\n`

        // #then the header is part of the value, so there is no origin
        await expect(readOriginRemote(withConfig(text))).resolves.toBeUndefined()
      })

      it('gives up on any continued line before the origin header, comments included', async () => {
        // #given
        const text = `# a note \\\n[remote "origin"]\n\turl = ${ORIGIN}\n`

        // #then
        await expect(readOriginRemote(withConfig(text))).resolves.toBeUndefined()
      })

      it('is not troubled by a continued value in a section after origin has ended', async () => {
        // #given a complete origin section, then something continued elsewhere
        const text = `[remote "origin"]\n\turl = ${ORIGIN}\n[core]\n\tnote = a \\\nb\n`

        // #then
        await expect(readOriginRemote(withConfig(text))).resolves.toBe(ORIGIN)
      })
    })

    it('goes on to a url that is not preceded by a bare key or a comment line', async () => {
      // #given
      const text = `[remote "origin"]\n\tprune\n\t# url = https://github.com/other/thing.git\n\turl = ${ORIGIN}\n`

      // #then
      await expect(readOriginRemote(withConfig(text))).resolves.toBe(ORIGIN)
    })
  })

  it('is undefined when there is no origin, or origin has no url', async () => {
    await expect(readOriginRemote(checkout('none', undefined))).resolves.toBeUndefined()
    const bare = checkout('bare', undefined, '[remote "origin"]\n\tfetch = +refs/heads/*:refs/remotes/origin/*')
    await expect(readOriginRemote(bare)).resolves.toBeUndefined()
  })

  it('is undefined for a directory that is not in a checkout, or does not exist', async () => {
    const plain = join(root, 'plain')
    mkdirSync(plain)
    await expect(readOriginRemote(plain)).resolves.toBeUndefined()
    await expect(readOriginRemote(join(root, 'missing'))).resolves.toBeUndefined()
  })

  it('finds the checkout from a directory inside it', async () => {
    // #given a session started in a subdirectory
    const directory = checkout('repo', 'https://github.com/acme/widget.git')
    const inside = join(directory, 'packages', 'a')
    mkdirSync(inside, {recursive: true})

    // #then
    await expect(readOriginRemote(inside)).resolves.toBe('https://github.com/acme/widget.git')
  })

  it('follows a .git file that names a gitdir, relative to the file', async () => {
    // #given a checkout whose .git is a file pointing at a sibling directory (a submodule or a separate git dir)
    const directory = join(root, 'sub')
    mkdirSync(directory)
    mkdirSync(join(root, 'store'))
    writeFileSync(join(root, 'store', 'config'), config('git@github.com:acme/widget.git'))
    writeFileSync(join(directory, '.git'), 'gitdir: ../store\n')

    // #then
    await expect(readOriginRemote(directory)).resolves.toBe('git@github.com:acme/widget.git')
  })

  it('follows a worktree to the common directory for the config', async () => {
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
    await expect(readOriginRemote(worktree)).resolves.toBe('https://github.com/acme/widget.git')
  })

  it('is undefined for a .git file that is not a gitdir pointer, or points nowhere', async () => {
    const a = join(root, 'a')
    mkdirSync(a)
    writeFileSync(join(a, '.git'), 'not a pointer')
    const b = join(root, 'b')
    mkdirSync(b)
    writeFileSync(join(b, '.git'), 'gitdir: /no/such/place\n')

    await expect(readOriginRemote(a)).resolves.toBeUndefined()
    await expect(readOriginRemote(b)).resolves.toBeUndefined()
  })

  it('reads at most a bounded amount of a config, and is undefined rather than wrong when the url is past it', async () => {
    // #given a config padded far past the bound before its origin section
    const directory = checkout('big', undefined)
    writeFileSync(
      join(directory, '.git', 'config'),
      `${'# padding\n'.repeat(20_000)}[remote "origin"]\n\turl = https://github.com/acme/widget.git\n`,
    )

    // #then
    await expect(readOriginRemote(directory)).resolves.toBeUndefined()
  })

  it('does not throw on a symlink loop, and does not follow a symlinked .git or config', async () => {
    // #given a .git that is a link to itself
    const directory = join(root, 'loop')
    mkdirSync(directory)
    symlinkSync(join(directory, '.git'), join(directory, '.git'))

    // #and a checkout whose config is a link to a real file
    const linked = checkout('linked', undefined)
    writeFileSync(join(root, 'real-config'), config('https://github.com/acme/widget.git'))
    rmSync(join(linked, '.git', 'config'))
    symlinkSync(join(root, 'real-config'), join(linked, '.git', 'config'))

    // #then neither is read
    await expect(readOriginRemote(directory)).resolves.toBeUndefined()
    await expect(readOriginRemote(linked)).resolves.toBeUndefined()
  })

  it('gives up once its deadline has passed, without reading anything', async () => {
    // #given a readable checkout and a deadline already behind us
    const directory = checkout('repo', 'https://github.com/acme/widget.git')

    // #then
    await expect(readOriginRemote(directory, performance.now() - 1)).resolves.toBeUndefined()
  })

  describe.skipIf(process.platform === 'win32')('a named pipe where a file is expected', () => {
    const pipes: string[] = []
    const fifo = (path: string): void => {
      execFileSync('mkfifo', [path])
      pipes.push(path)
    }
    // A test that fails by hanging leaves a read open waiting for a writer: holding the pipe open for writing lets it finish.
    afterEach(() => {
      for (const path of pipes.splice(0)) {
        try {
          closeSync(openSync(path, constants.O_RDWR | constants.O_NONBLOCK))
        } catch {
          // Nothing was waiting on it.
        }
      }
    })
    /** Resolves to `'hung'` when `work` has not settled in `ms`: a blocked open never does. */
    const settles = async <T>(work: Promise<T>, ms = 2_000): Promise<T | 'hung'> =>
      Promise.race([work, new Promise<'hung'>(resolve => setTimeout(() => resolve('hung'), ms))])

    it('does not wait on a FIFO config: the origin is simply not found', async () => {
      // #given a checkout whose .git/config is a named pipe with no writer
      const directory = join(root, 'pipe')
      mkdirSync(join(directory, '.git'), {recursive: true})
      fifo(join(directory, '.git', 'config'))

      // #then discovery answers at once with nothing, and does not hang
      await expect(settles(readOriginRemote(directory))).resolves.toBeUndefined()
    })

    it('does not wait on a FIFO commondir', async () => {
      // #given a linked worktree whose commondir is a named pipe
      const gitdir = join(root, 'store')
      mkdirSync(gitdir)
      writeFileSync(join(gitdir, 'config'), config('https://github.com/acme/widget.git'))
      fifo(join(gitdir, 'commondir'))
      const worktree = join(root, 'wt')
      mkdirSync(worktree)
      writeFileSync(join(worktree, '.git'), `gitdir: ${gitdir}\n`)

      // #then
      // #then the config's place is unknown, so nothing is read: not the git directory's own config either
      await expect(settles(readOriginRemote(worktree))).resolves.toBeUndefined()
    })

    it('does not wait on a FIFO .git', async () => {
      // #given
      const directory = join(root, 'pipe-git')
      mkdirSync(directory)
      fifo(join(directory, '.git'))

      // #then
      await expect(settles(readOriginRemote(directory))).resolves.toBeUndefined()
    })

    it('refuses a pipe at once, whatever the path is read as', async () => {
      // #given a FIFO with no writer
      const path = join(root, 'pipe')
      fifo(path)

      // #then a non-blocking open and the handle's own stat turn it away: no wait
      await expect(settles(readRegularFile(path, 1_024))).resolves.toBeUndefined()
    })

    it('does not read what a pipe holds', async () => {
      // #given a checkout whose config is a pipe with a complete config already written into it, and a writer holding it open
      const directory = join(root, 'full-pipe')
      mkdirSync(join(directory, '.git'), {recursive: true})
      const path = join(directory, '.git', 'config')
      fifo(path)
      const writer = openSync(path, constants.O_RDWR | constants.O_NONBLOCK)
      try {
        writeSync(writer, config('https://github.com/acme/widget.git'))

        // #then the data is there to be read and is not: a pipe is not a config
        await expect(settles(readOriginRemote(directory))).resolves.toBeUndefined()
        await expect(settles(readRegularFile(path, 1_024))).resolves.toBeUndefined()
      } finally {
        closeSync(writer)
      }
    })
  })
})

describe('createRepositoryResolver', () => {
  const REMOTE = 'https://github.com/acme/widget.git'
  const found = (remote: string = REMOTE): OriginLookup => ({status: 'found', remote})
  const absent: OriginLookup = {status: 'absent'}
  const timeout: OriginLookup = {status: 'timeout'}
  const settled = async (resolver: ReturnType<typeof createRepositoryResolver>, directory: string): Promise<void> => {
    await vi.waitFor(() => {
      expect(resolver.peek(directory)).toBeDefined()
    })
  }
  /** Lets every queued microtask run, so a read a call has queued has started before the test counts reads. */
  const microtasks = async (): Promise<void> => {
    for (let turn = 0; turn < 20; turn += 1) await Promise.resolve()
  }

  it('never answers on the spot: a first look starts discovery and finds nothing yet', async () => {
    // #given
    const read = vi.fn(async () => found())
    const resolver = createRepositoryResolver({read})

    // #then the caller is not made to wait, and a later look has the slug
    expect(resolver.peek('/work/widget')).toBeUndefined()
    await settled(resolver, '/work/widget')
    expect(resolver.peek('/work/widget')).toBe('acme/widget')
    expect(read).toHaveBeenCalledTimes(1)
  })

  it('hands the reader one deadline, the same one its own timer is set to', async () => {
    // #given a clock the test drives
    const read = vi.fn(async () => found())
    const resolver = createRepositoryResolver({read, budgetMs: 250, now: () => 1_000})

    // #when
    resolver.prefetch('/work/widget')
    await microtasks()

    // #then the reader was told the deadline: now plus the budget
    expect(read).toHaveBeenCalledWith('/work/widget', 1_250)
  })

  it('starts discovery early with prefetch, and once per directory, whatever the answer', async () => {
    // #given a reader that finds a slug for one directory and none for the other
    const read = vi.fn(async (directory: string) => (directory === '/a' ? found() : absent))
    const resolver = createRepositoryResolver({read})

    // #when each is prefetched (one lookup runs at a time, so the second starts once the first has returned) and looked at twice
    resolver.prefetch('/a')
    await vi.waitFor(() => {
      expect(resolver.peek('/a')).toBe('acme/widget')
    })
    resolver.prefetch('/b')
    await vi.waitFor(() => {
      expect(read).toHaveBeenCalledTimes(2)
    })
    resolver.peek('/a')
    resolver.peek('/b')
    resolver.prefetch('/b')

    // #then
    expect(resolver.peek('/b')).toBeUndefined()
    expect(read).toHaveBeenCalledTimes(2)
  })

  it('is undefined for a remote that is not a github.com slug', async () => {
    const resolver = createRepositoryResolver({read: async () => found('https://gitlab.com/acme/widget.git')})
    resolver.prefetch('/x')
    await new Promise(resolve => setTimeout(resolve, 20))
    expect(resolver.peek('/x')).toBeUndefined()
  })

  it('leaves the value unset when the reader rejects or throws, and does not read again', async () => {
    // #given readers that fail both ways
    const rejecting = vi.fn(async (): Promise<OriginLookup> => {
      throw new Error('EACCES')
    })
    const throwing = vi.fn(async (): Promise<OriginLookup> => {
      throw new Error('EACCES')
    })
    const a = createRepositoryResolver({read: rejecting})
    const b = createRepositoryResolver({read: throwing})

    // #then
    for (const resolver of [a, b]) {
      resolver.prefetch('/a')
      await new Promise(resolve => setTimeout(resolve, 20))
      expect(resolver.peek('/a')).toBeUndefined()
    }
    expect(rejecting).toHaveBeenCalledTimes(1)
    expect(throwing).toHaveBeenCalledTimes(1)
  })

  it('gives up on a reader that never answers, once its budget is spent, and leaves the value unset', async () => {
    // #given a reader whose promise never settles
    const read = vi.fn(async () => new Promise<OriginLookup>(() => {}))
    const resolver = createRepositoryResolver({read, budgetMs: 20})

    // #when
    resolver.prefetch('/hung')
    expect(resolver.peek('/hung')).toBeUndefined()
    await new Promise(resolve => setTimeout(resolve, 80))

    // #then there is no label, and the read is not started again while it is still running
    expect(resolver.peek('/hung')).toBeUndefined()
    expect(read).toHaveBeenCalledTimes(1)
  })

  it('does not use an answer that arrives after the budget', async () => {
    // #given a reader slower than its budget
    const read = vi.fn(
      async () =>
        new Promise<OriginLookup>(resolve => {
          setTimeout(() => resolve(found()), 60)
        }),
    )
    const resolver = createRepositoryResolver({read, budgetMs: 10})

    // #when
    resolver.prefetch('/slow')
    await new Promise(resolve => setTimeout(resolve, 120))

    // #then the late answer is not taken: the budget decided
    expect(resolver.peek('/slow')).toBeUndefined()
  })

  describe('an answer that settles right at the deadline, before the timer callback runs', () => {
    // A clock the test drives, and fake timers: the reader's promise settles while the resolver's own timer has not fired yet,
    // which is the order a busy event loop can produce.
    beforeEach(() => {
      vi.useFakeTimers()
    })
    afterEach(() => {
      vi.useRealTimers()
    })

    const clocked = (read: (directory: string, deadline: number) => Promise<OriginLookup>) => {
      const clock = {at: 0}
      const resolver = createRepositoryResolver({read, budgetMs: 250, cooldownMs: 1_000, now: () => clock.at})
      return {resolver, clock}
    }

    it('retries a reader that reports it ran out of time, and caches the slug the retry finds', async () => {
      // #given a reader that reports a timeout past its deadline, and then answers
      const read = vi.fn<(directory: string, deadline: number) => Promise<OriginLookup>>()
      let release: (() => void) | undefined
      read.mockImplementationOnce(
        async () =>
          new Promise<OriginLookup>(resolve => {
            release = () => resolve(timeout)
          }),
      )
      read.mockResolvedValue(found())
      const {resolver, clock} = clocked(read)

      // #when the deadline passes and the reader answers `timeout` before the timer callback has run
      resolver.prefetch('/slow')
      await microtasks()
      clock.at = 251
      release?.()
      await microtasks()
      // and the directory is asked for again once its cooldown is over
      clock.at = 1_300
      resolver.prefetch('/slow')
      await microtasks()
      await vi.advanceTimersByTimeAsync(0)

      // #then it was read again, and the slug is kept
      expect(read).toHaveBeenCalledTimes(2)
      expect(resolver.peek('/slow')).toBe('acme/widget')
      expect(read).toHaveBeenCalledTimes(2)
    })

    it('keeps a confirmed absence that settles after the deadline: it is an answer, not a timeout', async () => {
      // #given a reader that confirms there is no origin, only after the deadline
      let release: (() => void) | undefined
      const read = vi.fn(
        async () =>
          new Promise<OriginLookup>(resolve => {
            release = () => resolve(absent)
          }),
      )
      const {resolver, clock} = clocked(read)
      resolver.prefetch('/none')
      await microtasks()

      // #when the answer comes in after the deadline but before the timer callback, and the directory is asked for again later
      clock.at = 251
      release?.()
      await microtasks()
      clock.at = 5_000
      resolver.prefetch('/none')
      resolver.peek('/none')
      await microtasks()

      // #then no second read: the absence was kept
      expect(read).toHaveBeenCalledTimes(1)
      expect(resolver.peek('/none')).toBeUndefined()
    })

    it('keeps a url that settles after the deadline but before the timer callback', async () => {
      // #given a reader that finds the url only after the deadline
      let release: (() => void) | undefined
      const read = vi.fn(
        async () =>
          new Promise<OriginLookup>(resolve => {
            release = () => resolve(found())
          }),
      )
      const {resolver, clock} = clocked(read)
      resolver.prefetch('/late')
      await microtasks()

      // #when
      clock.at = 251
      release?.()
      await microtasks()

      // #then the resolved answer is kept, and never read for again
      expect(resolver.peek('/late')).toBe('acme/widget')
      expect(read).toHaveBeenCalledTimes(1)
    })
  })

  describe('a directory whose read ran out of time', () => {
    const clocked = (read: (directory: string, deadline: number) => Promise<OriginLookup>) => {
      const clock = {at: 0}
      const resolver = createRepositoryResolver({read, budgetMs: 250, now: () => clock.at})
      return {resolver, clock}
    }

    it('is left alone for the cooldown, lets another directory have the slot, and is read again after it', async () => {
      // #given a reader that times out for /stalls (at once, so the slot is free) and answers for everything else
      const read = vi.fn(async (directory: string) => (directory === '/stalls' ? timeout : found()))
      const {resolver, clock} = clocked(read)

      // #when /stalls times out, and is asked for again at once and another directory is asked for meanwhile
      resolver.prefetch('/stalls')
      await microtasks()
      resolver.prefetch('/stalls')
      resolver.peek('/stalls')
      await microtasks()

      // #then /stalls was not read again, and the other directory got the slot
      expect(read).toHaveBeenCalledTimes(1)
      resolver.prefetch('/other')
      await microtasks()
      expect(read).toHaveBeenCalledTimes(2)
      expect(resolver.peek('/other')).toBe('acme/widget')

      // #and once the cooldown is over, /stalls is read again
      clock.at = TIMEOUT_COOLDOWN_MS - 1
      resolver.prefetch('/stalls')
      await microtasks()
      expect(read).toHaveBeenCalledTimes(2)
      clock.at = TIMEOUT_COOLDOWN_MS + 1
      resolver.prefetch('/stalls')
      await microtasks()
      expect(read).toHaveBeenCalledTimes(3)
      expect(read).toHaveBeenLastCalledWith('/stalls', TIMEOUT_COOLDOWN_MS + 1 + 250)
    })

    it('does not start a cooldown for a confirmed answer', async () => {
      // #given a reader that confirms an absence
      const read = vi.fn(async () => absent)
      const {resolver} = clocked(read)

      // #when the directory is asked for again
      resolver.prefetch('/none')
      await microtasks()
      resolver.prefetch('/none')
      await microtasks()

      // #then it is cached as absent, not retried
      expect(read).toHaveBeenCalledTimes(1)
    })
  })

  describe('the cap on discovery that is actually running', () => {
    /** A reader whose reads stay open until the test lets each one go, and which counts what is outstanding. */
    const stalled = () => {
      const open: (() => void)[] = []
      const state = {started: 0, outstanding: 0}
      const read = vi.fn(async (): Promise<OriginLookup> => {
        state.started += 1
        state.outstanding += 1
        await new Promise<void>(resolve => {
          open.push(resolve)
        })
        state.outstanding -= 1
        return found()
      })
      return {read, state, release: () => open.splice(0).forEach(resolve => resolve())}
    }
    const pause = async (ms = 60): Promise<void> => new Promise(resolve => setTimeout(resolve, ms))

    it('runs one lookup at a time, and holds the slot until the read really settles, not until the budget ends', async () => {
      // #given reads that outlive their budget
      const {read, state, release} = stalled()
      const resolver = createRepositoryResolver({read, budgetMs: 20, limit: 2})

      // #when the first is started, its budget passes, and many more directories are asked for, with the cache churning
      resolver.prefetch('/a')
      await pause()
      for (const directory of ['/b', '/c', '/d', '/e', '/f']) {
        resolver.prefetch(directory)
        resolver.peek(directory)
      }
      // and the evicted first directory is asked for again while its read is still running
      resolver.prefetch('/a')
      resolver.peek('/a')
      await pause()

      // #then only the one read was ever started, and it is still outstanding
      expect(read).toHaveBeenCalledTimes(1)
      expect(state.outstanding).toBe(1)
      for (const directory of ['/a', '/b', '/c', '/d', '/e', '/f']) expect(resolver.peek(directory)).toBeUndefined()

      // #and once it settles, nothing is left outstanding
      release()
      await vi.waitFor(() => {
        expect(state.outstanding).toBe(0)
      })
    })

    it('lets a later lookup proceed once the slow read has settled, and does not remember the skipped directory as "none"', async () => {
      // #given a slow read holding the only slot, and a second directory asked for meanwhile (so skipped)
      const {read, state, release} = stalled()
      const resolver = createRepositoryResolver({read, budgetMs: 150})
      resolver.prefetch('/slow')
      await pause(200)
      expect(resolver.peek('/later')).toBeUndefined()
      expect(read).toHaveBeenCalledTimes(1)

      // #when the slow read settles
      release()
      await vi.waitFor(() => {
        expect(state.outstanding).toBe(0)
      })

      // #then the skipped directory is looked up on a later ask, and finds its repository
      resolver.prefetch('/later')
      await vi.waitFor(() => {
        expect(read).toHaveBeenCalledTimes(2)
      })
      release()
      await vi.waitFor(() => {
        expect(resolver.peek('/later')).toBe('acme/widget')
      })
    })

    it('retries a directory whose read ran out of time, once that read has settled and its cooldown is over', async () => {
      // #given a first read that outlives its budget, and later reads that answer at once
      const open: (() => void)[] = []
      const read = vi
        .fn<(directory: string, deadline: number) => Promise<OriginLookup>>()
        .mockImplementationOnce(
          async () =>
            new Promise<OriginLookup>(resolve => {
              open.push(() => resolve(found()))
            }),
        )
        .mockResolvedValue(found())
      const clock = {at: 0}
      const resolver = createRepositoryResolver({read, budgetMs: 20, now: () => clock.at})
      resolver.prefetch('/slow')
      await pause()
      expect(resolver.peek('/slow')).toBeUndefined()

      // #when the first read settles (its answer is too late to be used), and the directory is looked up again after the cooldown
      open.forEach(resolve => resolve())
      await pause(20)
      clock.at = TIMEOUT_COOLDOWN_MS + 1
      resolver.prefetch('/slow')

      // #then the retry reads again and resolves the slug
      await vi.waitFor(() => {
        expect(resolver.peek('/slow')).toBe('acme/widget')
      })
      expect(read).toHaveBeenCalledTimes(2)
    })

    it('starts no second read for a directory whose first read is still running, even after its budget ended', async () => {
      // #given a read that outlives its budget
      const {read, state, release} = stalled()
      const resolver = createRepositoryResolver({read, budgetMs: 20})
      resolver.prefetch('/slow')
      await pause()

      // #when the same directory is asked for again and again while that read is pending
      for (let ask = 0; ask < 5; ask += 1) {
        resolver.prefetch('/slow')
        expect(resolver.peek('/slow')).toBeUndefined()
      }
      await pause(20)

      // #then still one read, never more than one outstanding
      expect(read).toHaveBeenCalledTimes(1)
      expect(state.outstanding).toBe(1)
      release()
      await vi.waitFor(() => {
        expect(state.outstanding).toBe(0)
      })
    })

    it('keeps a confirmed answer, including a confirmed absence of a github origin, and does not read again', async () => {
      // #given reads that finish within budget: one with a slug, one with no remote
      const read = vi.fn(async (directory: string) => (directory === '/has' ? found() : absent))
      const resolver = createRepositoryResolver({read, budgetMs: 1_000})
      resolver.prefetch('/has')
      await settled(resolver, '/has')
      resolver.prefetch('/none')
      await vi.waitFor(() => {
        expect(read).toHaveBeenCalledTimes(2)
      })
      await pause(20)

      // #when both are asked for again
      resolver.prefetch('/has')
      resolver.prefetch('/none')
      resolver.peek('/none')
      // the reads a call queues start on a microtask: let them, so a second read would be counted
      await microtasks()

      // #then nothing is read again
      expect(read).toHaveBeenCalledTimes(2)
      expect(resolver.peek('/has')).toBe('acme/widget')
    })

    it('frees the slot when a read fails, so one failure does not end discovery', async () => {
      // #given a first read that rejects and a second that finds a remote
      const read = vi.fn(async (directory: string): Promise<OriginLookup> => {
        if (directory === '/bad') throw new Error('EIO')
        return found()
      })
      const resolver = createRepositoryResolver({read})
      resolver.prefetch('/bad')
      await vi.waitFor(() => {
        expect(read).toHaveBeenCalledTimes(1)
      })
      await pause(20)

      // #then
      resolver.prefetch('/good')
      await settled(resolver, '/good')
      expect(resolver.peek('/good')).toBe('acme/widget')
    })
  })

  it('keeps a bounded number of directories', async () => {
    // #given a resolver that holds two
    const read = vi.fn(async () => found())
    const resolver = createRepositoryResolver({read, limit: 2})

    // #when three directories are read, then the first again
    for (const directory of ['/a', '/b', '/c']) {
      resolver.prefetch(directory)
      await settled(resolver, directory)
    }
    resolver.prefetch('/a')

    // #then the oldest was forgotten and is read again
    await vi.waitFor(() => {
      expect(read).toHaveBeenCalledTimes(4)
    })
  })
})
