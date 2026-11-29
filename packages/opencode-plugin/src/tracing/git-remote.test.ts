/** The local repository slug: a strict github.com remote parser, and a non-blocking reader of a checkout's `origin`. */

import {execFileSync} from 'node:child_process'
import {
  closeSync,
  constants,
  mkdirSync,
  mkdtempSync,
  openSync,
  realpathSync,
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
  createDiscoveryState,
  createRepositoryDiscovery,
  MAX_COOLDOWN_DIRECTORIES,
  readOriginRemote,
  readRegularFile,
  slugFromRemote,
  type ReadResult,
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

/** The url a read found, or `undefined` for every other ending: most of these cases are about what is, and is not, found. */
const urlOf = async (directory: string, deadline?: number): Promise<string | undefined> => {
  const result = await readOriginRemote(directory, deadline)
  return result.kind === 'found' ? result.url : undefined
}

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
    await expect(urlOf(checkout('repo', 'https://github.com/acme/widget.git'))).resolves.toBe(
      'https://github.com/acme/widget.git',
    )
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
    await expect(urlOf(directory)).resolves.toBe('https://github.com/acme/widget.git')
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
    await expect(urlOf(directory)).resolves.toBe('https://github.com/acme/widget.git')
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
      await expect(urlOf(directory)).resolves.toBeUndefined()
    })

    it('keeps section names case-insensitive, as git does', async () => {
      await expect(urlOf(withConfig(`[REMOTE "origin"]\n\tURL = ${ORIGIN}\n`))).resolves.toBe(ORIGIN)
    })

    it.each([
      ['another section that has an origin subsection', `[remotes "origin"]\n\turl = ${ORIGIN}\n`],
      ['a subsection that merely contains origin', `[remote "origin2"]\n\turl = ${ORIGIN}\n`],
      ['a subsection with a bracket in it', `[remote "o]rigin"]\n\turl = ${ORIGIN}\n`],
      ['text after the header that is not a comment', `[remote "origin"] url = ${ORIGIN}\n`],
      ['an unterminated subsection', `[remote "origin]\n\turl = ${ORIGIN}\n`],
      ['a header that is never closed', `[remote "origin"\n\turl = ${ORIGIN}\n`],
    ])('does not take %s for origin', async (_label, text) => {
      await expect(urlOf(withConfig(text))).resolves.toBeUndefined()
    })

    it.each([
      ['a hash', '[remote "origin"] # the main remote'],
      ['a semicolon', '[remote "origin"] ; the main remote'],
      ['a hash with no space', '[remote "origin"]#main'],
      ['spaces inside the header', '[remote   "origin"]'],
    ])('reads a section header with %s after it', async (_label, header) => {
      await expect(urlOf(withConfig(`${header}\n\turl = ${ORIGIN}\n`))).resolves.toBe(ORIGIN)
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
      await expect(urlOf(withConfig(`[remote "origin"]\n\t${line}\n`))).resolves.toBe(expected)
    })

    it.each([
      ['an unterminated quote', 'url = "https://github.com/acme/widget.git'],
      ['an escape other than a quote or a backslash', String.raw`url = "https://github.com/acme/wid\nget.git"`],
      ['an escape outside quotes', String.raw`url = https://github.com/acme/wid\nget.git`],
      ['a value that is only a comment', 'url = # nothing'],
      ['a value that ends in a backslash', 'url = https://github.com/acme/widget.git\\'],
    ])('finds no url for %s', async (_label, line) => {
      await expect(urlOf(withConfig(`[remote "origin"]\n\t${line}\n`))).resolves.toBeUndefined()
    })

    describe('a remote named origin that appears more than once, merged the way git merges sections', () => {
      const OTHER = 'https://github.com/other/thing.git'
      const FIRST = 'https://github.com/acme/first.git'

      it('finds the url in a later origin section when the first has none', async () => {
        // #given two origin sections, the first with only a fetch refspec
        const text = `[remote "origin"]\n\tfetch = +refs/heads/*:refs/remotes/origin/*\n[remote "origin"]\n\turl = ${ORIGIN}\n`

        // #then
        await expect(urlOf(withConfig(text))).resolves.toBe(ORIGIN)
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
        await expect(urlOf(withConfig(text))).resolves.toBe(ORIGIN)
      })

      it('takes the first url when several origin sections have one', async () => {
        // #given
        const text = `[remote "origin"]\n\turl = ${FIRST}\n[remote "origin"]\n\turl = ${ORIGIN}\n`

        // #then
        await expect(urlOf(withConfig(text))).resolves.toBe(FIRST)
      })

      it('finds no url when a continuation sits in an origin section reached before the url', async () => {
        // #given a continued value in the first origin section, and the url in the second
        const text = `[remote "origin"]\n\tfetch = +refs/heads/*:\\\nrefs/remotes/origin/*\n[remote "origin"]\n\turl = ${ORIGIN}\n`

        // #then the first section may hide a header, so nothing after it is trusted
        await expect(urlOf(withConfig(text))).resolves.toBeUndefined()
      })

      it('is not troubled by a later origin section once the url is found', async () => {
        // #given a url, a clean end of its section, and another origin section with a continued value
        const text = `[remote "origin"]\n\turl = ${ORIGIN}\n[remote "origin"]\n\tfetch = a\\\nb\n`

        // #then
        await expect(urlOf(withConfig(text))).resolves.toBe(ORIGIN)
      })
    })

    describe('continuation lines (a trailing backslash joins the next line, so they are not guessed at)', () => {
      it('finds no url for an origin url split across two lines', async () => {
        // #given a valid github.com url that git would join into one value
        const text = `[remote "origin"]\n\turl = https://github.com/acme/\\\nwidget.git\n`

        // #then
        await expect(urlOf(withConfig(text))).resolves.toBeUndefined()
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
        await expect(urlOf(withConfig(text))).resolves.toBeUndefined()
      })

      it('does not let a continued value fake a section header', async () => {
        // #given a value whose continuation line looks like the origin header, and a url below it
        const text = `[core]\n\tnote = look \\\n[remote "origin"]\n\turl = ${ORIGIN}\n`

        // #then the header is part of the value, so there is no origin
        await expect(urlOf(withConfig(text))).resolves.toBeUndefined()
      })

      it('gives up on any continued line before the origin header, comments included', async () => {
        // #given
        const text = `# a note \\\n[remote "origin"]\n\turl = ${ORIGIN}\n`

        // #then
        await expect(urlOf(withConfig(text))).resolves.toBeUndefined()
      })

      it('is not troubled by a continued value in a section after origin has ended', async () => {
        // #given a complete origin section, then something continued elsewhere
        const text = `[remote "origin"]\n\turl = ${ORIGIN}\n[core]\n\tnote = a \\\nb\n`

        // #then
        await expect(urlOf(withConfig(text))).resolves.toBe(ORIGIN)
      })
    })

    it('goes on to a url that is not preceded by a bare key or a comment line', async () => {
      // #given
      const text = `[remote "origin"]\n\tprune\n\t# url = https://github.com/other/thing.git\n\turl = ${ORIGIN}\n`

      // #then
      await expect(urlOf(withConfig(text))).resolves.toBe(ORIGIN)
    })
  })

  it('is undefined when there is no origin, or origin has no url', async () => {
    await expect(urlOf(checkout('none', undefined))).resolves.toBeUndefined()
    const bare = checkout('bare', undefined, '[remote "origin"]\n\tfetch = +refs/heads/*:refs/remotes/origin/*')
    await expect(urlOf(bare)).resolves.toBeUndefined()
  })

  it('is undefined for a directory that is not in a checkout, or does not exist', async () => {
    const plain = join(root, 'plain')
    mkdirSync(plain)
    await expect(urlOf(plain)).resolves.toBeUndefined()
    await expect(urlOf(join(root, 'missing'))).resolves.toBeUndefined()
  })

  it('finds the checkout from a directory inside it', async () => {
    // #given a session started in a subdirectory
    const directory = checkout('repo', 'https://github.com/acme/widget.git')
    const inside = join(directory, 'packages', 'a')
    mkdirSync(inside, {recursive: true})

    // #then
    await expect(urlOf(inside)).resolves.toBe('https://github.com/acme/widget.git')
  })

  it('follows a .git file that names a gitdir, relative to the file', async () => {
    // #given a checkout whose .git is a file pointing at a sibling directory (a submodule or a separate git dir)
    const directory = join(root, 'sub')
    mkdirSync(directory)
    mkdirSync(join(root, 'store'))
    writeFileSync(join(root, 'store', 'config'), config('git@github.com:acme/widget.git'))
    writeFileSync(join(directory, '.git'), 'gitdir: ../store\n')

    // #then
    await expect(urlOf(directory)).resolves.toBe('git@github.com:acme/widget.git')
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
    await expect(urlOf(worktree)).resolves.toBe('https://github.com/acme/widget.git')
  })

  it('is undefined for a .git file that is not a gitdir pointer, or points nowhere', async () => {
    const a = join(root, 'a')
    mkdirSync(a)
    writeFileSync(join(a, '.git'), 'not a pointer')
    const b = join(root, 'b')
    mkdirSync(b)
    writeFileSync(join(b, '.git'), 'gitdir: /no/such/place\n')

    await expect(urlOf(a)).resolves.toBeUndefined()
    await expect(urlOf(b)).resolves.toBeUndefined()
  })

  it('reads at most a bounded amount of a config, and is undefined rather than wrong when the url is past it', async () => {
    // #given a config padded far past the bound before its origin section
    const directory = checkout('big', undefined)
    writeFileSync(
      join(directory, '.git', 'config'),
      `${'# padding\n'.repeat(20_000)}[remote "origin"]\n\turl = https://github.com/acme/widget.git\n`,
    )

    // #then
    await expect(urlOf(directory)).resolves.toBeUndefined()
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
    await expect(urlOf(directory)).resolves.toBeUndefined()
    await expect(urlOf(linked)).resolves.toBeUndefined()
  })

  it('gives up once its deadline has passed, without reading anything', async () => {
    // #given a readable checkout and a deadline already behind us
    const directory = checkout('repo', 'https://github.com/acme/widget.git')

    // #then
    await expect(urlOf(directory, performance.now() - 1)).resolves.toBeUndefined()
  })

  describe('a config or pointer file that cannot be trusted whole leaves the label unset', () => {
    const ORIGIN = 'https://github.com/acme/widget.git'
    const withConfig = (text: string): string => {
      const directory = checkout(`cfg-${Math.random().toString(36).slice(2)}`, undefined)
      writeFileSync(join(directory, '.git', 'config'), text)
      return directory
    }
    const origin = `[remote "origin"]\n\turl = ${ORIGIN}\n`

    it('is undefined for a config cut at its bound, even when the url sits before the cut', async () => {
      // #given an origin url first, then padding past the bound
      const directory = withConfig(`${origin}${'# padding\n'.repeat(20_000)}`)

      // #then the cut config is not a config this can vouch for: the line it ends mid-way could be anything
      await expect(urlOf(directory)).resolves.toBeUndefined()
    })

    it.each([
      ['an include section', `${origin}[include]\n\tpath = ../other\n`],
      ['an include section before the origin', `[include]\n\tpath = ../other\n${origin}`],
      ['a conditional include', `${origin}[includeIf "gitdir:/work/"]\n\tpath = ../other\n`],
      ['a mixed-case include', `${origin}[INCLUDE]\n\tpath = ../other\n`],
      ['a url rewrite', `${origin}[url "git@github.com:other/"]\n\tinsteadOf = https://github.com/acme/\n`],
      ['a push-only url rewrite', `${origin}[url "ssh://x/"]\n\tpushInsteadOf = https://github.com/\n`],
      ['a per-worktree config', `${origin}[extensions]\n\tworktreeConfig = true\n`],
      ['a malformed header after the url', `${origin}[core\n\tbare = false\n`],
      ['a malformed header before the url', `[remote origin]\n\turl = x\n${origin}`],
    ])('is undefined with %s: syntax that can change the url git uses is not resolved', async (_name, text) => {
      await expect(urlOf(withConfig(text))).resolves.toBeUndefined()
    })

    it('still reads a config with ordinary sections around origin', async () => {
      // #given sections that do not touch the url
      const directory = withConfig(
        `[core]\n\tbare = false\n${origin}[branch "main"]\n\tremote = origin\n[url "x"]\n\tfoo = bar\n`,
      )

      // #then
      await expect(urlOf(directory)).resolves.toBe(ORIGIN)
    })

    it.each([
      ['two gitdir lines', 'gitdir: /a\ngitdir: /b\n'],
      ['a gitdir line and another line', 'gitdir: /a\nsomething else\n'],
      ['no gitdir line', 'worktree: /a\n'],
      ['an empty file', ''],
    ])('is undefined for a .git file with %s', async (_name, text) => {
      // #given a worktree-style checkout whose pointer is not one clear line
      const store = join(root, `store-${Math.random().toString(36).slice(2)}`)
      mkdirSync(store)
      writeFileSync(join(store, 'config'), config(ORIGIN))
      const directory = join(root, `wt-${Math.random().toString(36).slice(2)}`)
      mkdirSync(directory)
      writeFileSync(join(directory, '.git'), text.replaceAll('/a', store))

      // #then only the single-line form is followed (the one that names the store is the control below)
      await expect(urlOf(directory)).resolves.toBeUndefined()
    })

    it('follows a .git file that is exactly one gitdir line', async () => {
      const store = join(root, 'store-ok')
      mkdirSync(store)
      writeFileSync(join(store, 'config'), config(ORIGIN))
      const directory = join(root, 'wt-ok')
      mkdirSync(directory)
      writeFileSync(join(directory, '.git'), `gitdir: ${store}\n\n`)

      await expect(urlOf(directory)).resolves.toBe(ORIGIN)
    })

    it('is undefined for a pointer file cut at its bound', async () => {
      // #given a .git file whose gitdir line is followed by padding past 4 KiB
      const store = join(root, 'store-cut')
      mkdirSync(store)
      writeFileSync(join(store, 'config'), config(ORIGIN))
      const directory = join(root, 'wt-cut')
      mkdirSync(directory)
      writeFileSync(join(directory, '.git'), `gitdir: ${store}\n${' '.repeat(5_000)}\n`)

      await expect(urlOf(directory)).resolves.toBeUndefined()
    })

    it('is undefined for a commondir with two lines, or cut at its bound', async () => {
      const store = join(root, 'store-common')
      mkdirSync(store)
      writeFileSync(join(store, 'config'), config(ORIGIN))
      writeFileSync(join(store, 'commondir'), '.\n..\n')
      const directory = join(root, 'wt-common')
      mkdirSync(directory)
      writeFileSync(join(directory, '.git'), `gitdir: ${store}\n`)
      await expect(urlOf(directory)).resolves.toBeUndefined()

      writeFileSync(join(store, 'commondir'), `.\n${'x'.repeat(5_000)}`)
      await expect(urlOf(directory)).resolves.toBeUndefined()
    })
  })

  it('resolves the starting directory to its physical path before ascending, so a link cannot borrow its own parent’s checkout', async () => {
    // #given a checkout A holding a link to a directory inside a different checkout B
    const a = checkout('a', 'https://github.com/acme/from-a.git')
    const b = checkout('b', 'https://github.com/acme/from-b.git')
    mkdirSync(join(b, 'deep'))
    symlinkSync(join(b, 'deep'), join(a, 'link'))

    // #then the lexical parent of `a/link` is A, the physical parent of what it points at is B: git, and this, say B
    await expect(urlOf(join(a, 'link'))).resolves.toBe('https://github.com/acme/from-b.git')
    expect(realpathSync(join(a, 'link'))).toBe(realpathSync(join(b, 'deep')))
  })

  it('is absent, not an error, for a starting directory that does not exist', async () => {
    await expect(readOriginRemote(join(root, 'nowhere'))).resolves.toEqual({kind: 'absent'})
  })

  it('says timeout, not absent, for a deadline that has passed', async () => {
    const directory = checkout('late', undefined)
    await expect(readOriginRemote(directory, performance.now() - 1)).resolves.toEqual({kind: 'timeout'})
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
      await expect(settles(urlOf(directory))).resolves.toBeUndefined()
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
      await expect(settles(urlOf(worktree))).resolves.toBeUndefined()
    })

    it('does not wait on a FIFO .git', async () => {
      // #given
      const directory = join(root, 'pipe-git')
      mkdirSync(directory)
      fifo(join(directory, '.git'))

      // #then
      await expect(settles(urlOf(directory))).resolves.toBeUndefined()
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
        await expect(settles(urlOf(directory))).resolves.toBeUndefined()
        await expect(settles(readRegularFile(path, 1_024))).resolves.toBeUndefined()
      } finally {
        closeSync(writer)
      }
    })
  })
})

describe('createRepositoryDiscovery', () => {
  const REMOTE = 'https://github.com/acme/widget.git'
  const found = (url = REMOTE): ReadResult => ({kind: 'found', url})

  interface Deferred {
    readonly directory: string
    readonly deadline: number
    readonly resolve: (result: ReadResult) => void
    readonly reject: (error: unknown) => void
  }

  /** A discovery with its own slot, a clock the test moves, and a reader the test answers by hand. */
  const rig = (options: {budgetMs?: number; cooldownMs?: number} = {}) => {
    const clock = {now: 0}
    const state = createDiscoveryState()
    const reads: Deferred[] = []
    const discovery = createRepositoryDiscovery({
      state,
      now: () => clock.now,
      budgetMs: options.budgetMs ?? 250,
      cooldownMs: options.cooldownMs ?? 30_000,
      read: async (directory, deadline) =>
        new Promise<ReadResult>((resolve, reject) => {
          reads.push({directory, deadline, resolve, reject})
        }),
    })
    return {clock, state, reads, discovery}
  }
  const tick = async (): Promise<void> => {
    for (let index = 0; index < 5; index += 1) await Promise.resolve()
  }

  it('answers nothing on the spot, and the slug once the read has finished with one inside its budget', async () => {
    const {reads, discovery} = rig()
    const lookup = discovery.discover('/work/a')
    await tick()

    expect(lookup?.()).toBeUndefined()
    expect(reads).toHaveLength(1)
    reads[0]?.resolve(found())
    await tick()
    expect(lookup?.()).toBe('acme/widget')
  })

  it('reads a directory again every time it is asked for: nothing is cached, so a changed origin is seen by the next trace', async () => {
    const {reads, discovery} = rig()
    const first = discovery.discover('/work/a')
    await tick()
    reads[0]?.resolve(found('https://github.com/acme/one.git'))
    await tick()
    const second = discovery.discover('/work/a')
    await tick()
    reads[1]?.resolve(found('https://github.com/acme/two.git'))
    await tick()

    expect(reads).toHaveLength(2)
    expect([first?.(), second?.()]).toEqual(['acme/one', 'acme/two'])
  })

  it('has one read in flight, holds the slot until it settles, and starts no second one (no queue, no waiting)', async () => {
    const {reads, discovery} = rig()
    const first = discovery.discover('/work/a')
    // #when others ask while it is pending, for the same and for other directories
    const others = [discovery.discover('/work/a'), discovery.discover('/work/b'), discovery.discover('/work/c')]
    await tick()

    // #then they get nothing, and nothing was started for them, now or later
    expect(first).toBeDefined()
    expect(others).toEqual([undefined, undefined, undefined])
    reads[0]?.resolve(found())
    await tick()
    expect(reads).toHaveLength(1)
    // #and the slot is free again
    expect(discovery.discover('/work/b')).toBeDefined()
  })

  it('holds the slot past the budget until the read really settles, then discards its result and starts the cooldown', async () => {
    const {clock, reads, discovery} = rig({budgetMs: 250, cooldownMs: 30_000})
    const lookup = discovery.discover('/work/slow')
    await tick()

    // #when the budget runs out with the read still pending
    clock.now = 400
    // #then the slot is still taken: the read is still on a thread
    expect(discovery.discover('/work/other')).toBeUndefined()

    // #when it finally returns a url
    reads[0]?.resolve(found())
    await tick()

    // #then the late url is discarded, even though the read said "found"
    expect(lookup?.()).toBeUndefined()
    // #and the slot is open, and the cooldown ran from settlement (t=400), not from the start
    expect(discovery.discover('/work/other')).toBeDefined()
    clock.now = 400 + 29_999
    await tick()
    reads[1]?.resolve({kind: 'absent'})
    await tick()
    expect(discovery.discover('/work/slow')).toBeUndefined()
    clock.now = 400 + 30_000
    expect(discovery.discover('/work/slow')).toBeDefined()
  })

  it('treats an explicit timeout from the reader like a late result', async () => {
    const {reads, discovery} = rig()
    const lookup = discovery.discover('/work/a')
    await tick()
    reads[0]?.resolve({kind: 'timeout'})
    await tick()

    expect(lookup?.()).toBeUndefined()
    expect(discovery.discover('/work/a')).toBeUndefined()
    expect(discovery.discover('/work/b')).toBeDefined()
  })

  it('cools the directory down after a late failure too, but not after a prompt one', async () => {
    const {clock, reads, discovery} = rig()
    discovery.discover('/work/late')
    await tick()
    clock.now = 500
    reads[0]?.reject(new Error('late'))
    await tick()
    expect(discovery.discover('/work/late')).toBeUndefined()

    // #and a failure inside the budget leaves the directory free for a later trace
    clock.now = 600
    discovery.discover('/work/prompt')
    await tick()
    reads[1]?.reject(new Error('fast'))
    await tick()
    expect(discovery.discover('/work/prompt')).toBeDefined()
  })

  it('discards a "found" that arrives at the deadline plus one, and keeps one at the deadline', async () => {
    const {clock, reads, discovery} = rig({budgetMs: 250})
    const inTime = discovery.discover('/work/a')
    await tick()
    clock.now = 250
    reads[0]?.resolve(found())
    await tick()
    expect(inTime?.()).toBe('acme/widget')

    clock.now = 1_000
    const tooLate = discovery.discover('/work/b')
    await tick()
    clock.now = 1_251
    reads[1]?.resolve(found())
    await tick()
    expect(tooLate?.()).toBeUndefined()
  })

  it('does not cool down an absence or a non-GitHub origin, and never labels the latter', async () => {
    const {reads, discovery} = rig()
    const gitlab = discovery.discover('/work/a')
    await tick()
    reads[0]?.resolve(found('https://gitlab.com/acme/widget.git'))
    await tick()
    const none = discovery.discover('/work/a')
    await tick()
    reads[1]?.resolve({kind: 'absent'})
    await tick()

    expect([gitlab?.(), none?.()]).toEqual([undefined, undefined])
    expect(discovery.discover('/work/a')).toBeDefined()
  })

  it('frees the slot when the reader throws before returning a promise', async () => {
    const state = createDiscoveryState()
    const discovery = createRepositoryDiscovery({
      state,
      read: () => {
        throw new Error('sync')
      },
    })
    discovery.discover('/work/a')
    await tick()

    expect(state.busy).toBe(false)
  })

  it('remembers at most 256 timed-out directories, forgetting the oldest first', async () => {
    const {reads, discovery, state} = rig()
    for (let index = 0; index < MAX_COOLDOWN_DIRECTORIES + 20; index += 1) {
      discovery.discover(`/work/${index}`)
      await tick()
      reads[index]?.resolve({kind: 'timeout'})
      await tick()
    }

    expect(state.cooldown.size).toBe(MAX_COOLDOWN_DIRECTORIES)
    // #then the oldest were evicted (and can be retried); the newest are still cooling
    expect(discovery.discover('/work/0')).toBeDefined()
  })

  it('shares one slot and one cooldown between instances, as a plugin reload evaluates the module again', async () => {
    // #given two copies of the module, as a reload would make
    vi.resetModules()
    const key = Symbol.for('fro-bot.opencode-plugin.repository-discovery')
    Reflect.deleteProperty(globalThis, key)
    const first = await import('./git-remote.js')
    vi.resetModules()
    const second = await import('./git-remote.js')
    expect(second).not.toBe(first)

    try {
      const pending: ((result: ReadResult) => void)[] = []
      const read = async (): Promise<ReadResult> =>
        new Promise<ReadResult>(resolve => {
          pending.push(resolve)
        })
      const one = first.createRepositoryDiscovery({read})
      const two = second.createRepositoryDiscovery({read})

      // #when both ask
      expect(one.discover('/work/a')).toBeDefined()
      await tick()

      // #then the second finds the slot taken, and exactly one read is outstanding
      expect(two.discover('/work/b')).toBeUndefined()
      expect(pending).toHaveLength(1)
      pending[0]?.({kind: 'absent'})
      await tick()
      expect(two.discover('/work/b')).toBeDefined()
      pending[1]?.({kind: 'timeout'})
      await tick()
      // #and a timeout recorded by one cools the directory for the other
      expect(one.discover('/work/b')).toBeUndefined()
    } finally {
      Reflect.deleteProperty(globalThis, key)
    }
  })
})

describe('discovery against real files', () => {
  let root: string
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'git-remote-real-'))
  })
  afterEach(() => {
    rmSync(root, {recursive: true, force: true})
  })

  const settled = async (state: ReturnType<typeof createDiscoveryState>): Promise<void> => {
    for (let waited = 0; state.busy && waited < 2_000; waited += 5) await new Promise(resolve => setTimeout(resolve, 5))
  }

  it('reads a checkout, then sees a changed origin on the next ask', async () => {
    const state = createDiscoveryState()
    const discovery = createRepositoryDiscovery({state})
    mkdirSync(join(root, '.git'))
    writeFileSync(join(root, '.git', 'config'), '[remote "origin"]\n\turl = https://github.com/acme/one.git\n')
    const first = discovery.discover(root)
    await settled(state)
    writeFileSync(join(root, '.git', 'config'), '[remote "origin"]\n\turl = https://github.com/acme/two.git\n')
    const second = discovery.discover(root)
    await settled(state)

    expect([first?.(), second?.()]).toEqual(['acme/one', 'acme/two'])
  })

  it.skipIf(process.platform === 'win32')('finishes, with no label and a free slot, on a FIFO config', async () => {
    const state = createDiscoveryState()
    const discovery = createRepositoryDiscovery({state})
    mkdirSync(join(root, '.git'))
    execFileSync('mkfifo', [join(root, '.git', 'config')])
    const lookup = discovery.discover(root)
    await settled(state)

    expect(lookup?.()).toBeUndefined()
    expect(state.busy).toBe(false)
  })
})
