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

import {createRepositoryDiscovery, readOriginRemote, readRegularFile, slugFromRemote} from './git-remote.js'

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
const urlOf = (directory: string): string | undefined => readOriginRemote(directory)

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
    expect(urlOf(checkout('repo', 'https://github.com/acme/widget.git'))).toBe('https://github.com/acme/widget.git')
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
    expect(urlOf(directory)).toBe('https://github.com/acme/widget.git')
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
    expect(urlOf(directory)).toBe('https://github.com/acme/widget.git')
  })

  describe('the config syntax', () => {
    /** A checkout whose whole config is `text`. */
    const withConfig = (text: string): string => {
      const directory = checkout('syntax', undefined)
      writeFileSync(join(directory, '.git', 'config'), text)
      return directory
    }
    const ORIGIN = 'https://github.com/acme/widget.git'

    it('matches the remote’s name exactly, because git’s subsection names are case-sensitive', () => {
      // #given a remote named Origin, which is not origin
      const directory = withConfig(`[remote "Origin"]\n\turl = ${ORIGIN}\n`)

      // #then
      expect(urlOf(directory)).toBeUndefined()
    })

    it('keeps section names case-insensitive, as git does', () => {
      expect(urlOf(withConfig(`[REMOTE "origin"]\n\tURL = ${ORIGIN}\n`))).toBe(ORIGIN)
    })

    it.each([
      ['another section that has an origin subsection', `[remotes "origin"]\n\turl = ${ORIGIN}\n`],
      ['a subsection that merely contains origin', `[remote "origin2"]\n\turl = ${ORIGIN}\n`],
      ['a subsection with a bracket in it', `[remote "o]rigin"]\n\turl = ${ORIGIN}\n`],
      ['text after the header that is not a comment', `[remote "origin"] url = ${ORIGIN}\n`],
      ['an unterminated subsection', `[remote "origin]\n\turl = ${ORIGIN}\n`],
      ['a header that is never closed', `[remote "origin"\n\turl = ${ORIGIN}\n`],
    ])('does not take %s for origin', (_label, text) => {
      expect(urlOf(withConfig(text))).toBeUndefined()
    })

    it.each([
      ['a hash', '[remote "origin"] # the main remote'],
      ['a semicolon', '[remote "origin"] ; the main remote'],
      ['a hash with no space', '[remote "origin"]#main'],
      ['spaces inside the header', '[remote   "origin"]'],
    ])('reads a section header with %s after it', (_label, header) => {
      expect(urlOf(withConfig(`${header}\n\turl = ${ORIGIN}\n`))).toBe(ORIGIN)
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
    ])('reads %s', (_label, line, expected) => {
      expect(urlOf(withConfig(`[remote "origin"]\n\t${line}\n`))).toBe(expected)
    })

    it.each([
      ['an unterminated quote', 'url = "https://github.com/acme/widget.git'],
      ['an escape other than a quote or a backslash', String.raw`url = "https://github.com/acme/wid\nget.git"`],
      ['an escape outside quotes', String.raw`url = https://github.com/acme/wid\nget.git`],
      ['a value that is only a comment', 'url = # nothing'],
      ['a value that ends in a backslash', 'url = https://github.com/acme/widget.git\\'],
    ])('finds no url for %s', (_label, line) => {
      expect(urlOf(withConfig(`[remote "origin"]\n\t${line}\n`))).toBeUndefined()
    })

    describe('a remote named origin that appears more than once, merged the way git merges sections', () => {
      const OTHER = 'https://github.com/other/thing.git'
      const FIRST = 'https://github.com/acme/first.git'

      it('finds the url in a later origin section when the first has none', () => {
        // #given two origin sections, the first with only a fetch refspec
        const text = `[remote "origin"]\n\tfetch = +refs/heads/*:refs/remotes/origin/*\n[remote "origin"]\n\turl = ${ORIGIN}\n`

        // #then
        expect(urlOf(withConfig(text))).toBe(ORIGIN)
      })

      it('goes past another remote to the origin section that has the url', () => {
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
        expect(urlOf(withConfig(text))).toBe(ORIGIN)
      })

      it('takes the first url when several origin sections have one', () => {
        // #given
        const text = `[remote "origin"]\n\turl = ${FIRST}\n[remote "origin"]\n\turl = ${ORIGIN}\n`

        // #then
        expect(urlOf(withConfig(text))).toBe(FIRST)
      })

      it('finds no url when a continuation sits in an origin section reached before the url', () => {
        // #given a continued value in the first origin section, and the url in the second
        const text = `[remote "origin"]\n\tfetch = +refs/heads/*:\\\nrefs/remotes/origin/*\n[remote "origin"]\n\turl = ${ORIGIN}\n`

        // #then the first section may hide a header, so nothing after it is trusted
        expect(urlOf(withConfig(text))).toBeUndefined()
      })

      it('is not troubled by a later origin section once the url is found', () => {
        // #given a url, a clean end of its section, and another origin section with a continued value
        const text = `[remote "origin"]\n\turl = ${ORIGIN}\n[remote "origin"]\n\tfetch = a\\\nb\n`

        // #then
        expect(urlOf(withConfig(text))).toBe(ORIGIN)
      })
    })

    describe('continuation lines (a trailing backslash joins the next line, so they are not guessed at)', () => {
      it('finds no url for an origin url split across two lines', () => {
        // #given a valid github.com url that git would join into one value
        const text = `[remote "origin"]\n\turl = https://github.com/acme/\\\nwidget.git\n`

        // #then
        expect(urlOf(withConfig(text))).toBeUndefined()
      })

      it.each([
        ['before the url', '\tfetch = +refs/heads/*:\\\nrefs/remotes/origin/*\n\turl = '],
        ['after the url', '\turl = '],
      ])('finds no url when another value of the origin section is continued, %s', (_label, shape) => {
        // #given a clean url and a continued fetch refspec in the same section
        const text = shape.startsWith('\turl')
          ? `[remote "origin"]\n\turl = ${ORIGIN}\n\tfetch = +refs/heads/*:\\\nrefs/remotes/origin/*\n`
          : `[remote "origin"]\n${shape}${ORIGIN}\n`

        // #then the section is not trusted
        expect(urlOf(withConfig(text))).toBeUndefined()
      })

      it('does not let a continued value fake a section header', () => {
        // #given a value whose continuation line looks like the origin header, and a url below it
        const text = `[core]\n\tnote = look \\\n[remote "origin"]\n\turl = ${ORIGIN}\n`

        // #then the header is part of the value, so there is no origin
        expect(urlOf(withConfig(text))).toBeUndefined()
      })

      it('gives up on any continued line before the origin header, comments included', () => {
        // #given
        const text = `# a note \\\n[remote "origin"]\n\turl = ${ORIGIN}\n`

        // #then
        expect(urlOf(withConfig(text))).toBeUndefined()
      })

      it('is not troubled by a continued value in a section after origin has ended', () => {
        // #given a complete origin section, then something continued elsewhere
        const text = `[remote "origin"]\n\turl = ${ORIGIN}\n[core]\n\tnote = a \\\nb\n`

        // #then
        expect(urlOf(withConfig(text))).toBe(ORIGIN)
      })
    })

    it('goes on to a url that is not preceded by a bare key or a comment line', () => {
      // #given
      const text = `[remote "origin"]\n\tprune\n\t# url = https://github.com/other/thing.git\n\turl = ${ORIGIN}\n`

      // #then
      expect(urlOf(withConfig(text))).toBe(ORIGIN)
    })
  })

  it('is undefined when there is no origin, or origin has no url', () => {
    expect(urlOf(checkout('none', undefined))).toBeUndefined()
    const bare = checkout('bare', undefined, '[remote "origin"]\n\tfetch = +refs/heads/*:refs/remotes/origin/*')
    expect(urlOf(bare)).toBeUndefined()
  })

  it('is undefined for a directory that is not in a checkout, or does not exist', () => {
    const plain = join(root, 'plain')
    mkdirSync(plain)
    expect(urlOf(plain)).toBeUndefined()
    expect(urlOf(join(root, 'missing'))).toBeUndefined()
  })

  it('finds the checkout from a directory inside it', () => {
    // #given a session started in a subdirectory
    const directory = checkout('repo', 'https://github.com/acme/widget.git')
    const inside = join(directory, 'packages', 'a')
    mkdirSync(inside, {recursive: true})

    // #then
    expect(urlOf(inside)).toBe('https://github.com/acme/widget.git')
  })

  it('follows a .git file that names a gitdir, relative to the file', () => {
    // #given a checkout whose .git is a file pointing at a sibling directory (a submodule or a separate git dir)
    const directory = join(root, 'sub')
    mkdirSync(directory)
    mkdirSync(join(root, 'store'))
    writeFileSync(join(root, 'store', 'config'), config('git@github.com:acme/widget.git'))
    writeFileSync(join(directory, '.git'), 'gitdir: ../store\n')

    // #then
    expect(urlOf(directory)).toBe('git@github.com:acme/widget.git')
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
    expect(urlOf(worktree)).toBe('https://github.com/acme/widget.git')
  })

  it('is undefined for a .git file that is not a gitdir pointer, or points nowhere', () => {
    const a = join(root, 'a')
    mkdirSync(a)
    writeFileSync(join(a, '.git'), 'not a pointer')
    const b = join(root, 'b')
    mkdirSync(b)
    writeFileSync(join(b, '.git'), 'gitdir: /no/such/place\n')

    expect(urlOf(a)).toBeUndefined()
    expect(urlOf(b)).toBeUndefined()
  })

  it('reads at most a bounded amount of a config, and is undefined rather than wrong when the url is past it', () => {
    // #given a config padded far past the bound before its origin section
    const directory = checkout('big', undefined)
    writeFileSync(
      join(directory, '.git', 'config'),
      `${'# padding\n'.repeat(20_000)}[remote "origin"]\n\turl = https://github.com/acme/widget.git\n`,
    )

    // #then
    expect(urlOf(directory)).toBeUndefined()
  })

  it('does not throw on a symlink loop, and does not follow a symlinked .git or config', () => {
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
    expect(urlOf(directory)).toBeUndefined()
    expect(urlOf(linked)).toBeUndefined()
  })

  describe('a config or pointer file that cannot be trusted whole leaves the label unset', () => {
    const ORIGIN = 'https://github.com/acme/widget.git'
    const withConfig = (text: string): string => {
      const directory = checkout(`cfg-${Math.random().toString(36).slice(2)}`, undefined)
      writeFileSync(join(directory, '.git', 'config'), text)
      return directory
    }
    const origin = `[remote "origin"]\n\turl = ${ORIGIN}\n`

    it('is undefined for a config cut at its bound, even when the url sits before the cut', () => {
      // #given an origin url first, then padding past the bound
      const directory = withConfig(`${origin}${'# padding\n'.repeat(20_000)}`)

      // #then the cut config is not a config this can vouch for: the line it ends mid-way could be anything
      expect(urlOf(directory)).toBeUndefined()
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
    ])('is undefined with %s: syntax that can change the url git uses is not resolved', (_name, text) => {
      expect(urlOf(withConfig(text))).toBeUndefined()
    })

    it('still reads a config with ordinary sections around origin', () => {
      // #given sections that do not touch the url
      const directory = withConfig(
        `[core]\n\tbare = false\n${origin}[branch "main"]\n\tremote = origin\n[url "x"]\n\tfoo = bar\n`,
      )

      // #then
      expect(urlOf(directory)).toBe(ORIGIN)
    })

    it.each([
      ['two gitdir lines', 'gitdir: /a\ngitdir: /b\n'],
      ['a gitdir line and another line', 'gitdir: /a\nsomething else\n'],
      ['no gitdir line', 'worktree: /a\n'],
      ['an empty file', ''],
    ])('is undefined for a .git file with %s', (_name, text) => {
      // #given a worktree-style checkout whose pointer is not one clear line
      const store = join(root, `store-${Math.random().toString(36).slice(2)}`)
      mkdirSync(store)
      writeFileSync(join(store, 'config'), config(ORIGIN))
      const directory = join(root, `wt-${Math.random().toString(36).slice(2)}`)
      mkdirSync(directory)
      writeFileSync(join(directory, '.git'), text.replaceAll('/a', store))

      // #then only the single-line form is followed (the one that names the store is the control below)
      expect(urlOf(directory)).toBeUndefined()
    })

    it('follows a .git file that is exactly one gitdir line', () => {
      const store = join(root, 'store-ok')
      mkdirSync(store)
      writeFileSync(join(store, 'config'), config(ORIGIN))
      const directory = join(root, 'wt-ok')
      mkdirSync(directory)
      writeFileSync(join(directory, '.git'), `gitdir: ${store}\n\n`)

      expect(urlOf(directory)).toBe(ORIGIN)
    })

    it('is undefined for a pointer file cut at its bound', () => {
      // #given a .git file whose gitdir line is followed by padding past 4 KiB
      const store = join(root, 'store-cut')
      mkdirSync(store)
      writeFileSync(join(store, 'config'), config(ORIGIN))
      const directory = join(root, 'wt-cut')
      mkdirSync(directory)
      writeFileSync(join(directory, '.git'), `gitdir: ${store}\n${' '.repeat(5_000)}\n`)

      expect(urlOf(directory)).toBeUndefined()
    })

    it('is undefined for a commondir with two lines, or cut at its bound', () => {
      const store = join(root, 'store-common')
      mkdirSync(store)
      writeFileSync(join(store, 'config'), config(ORIGIN))
      writeFileSync(join(store, 'commondir'), '.\n..\n')
      const directory = join(root, 'wt-common')
      mkdirSync(directory)
      writeFileSync(join(directory, '.git'), `gitdir: ${store}\n`)
      expect(urlOf(directory)).toBeUndefined()

      writeFileSync(join(store, 'commondir'), `.\n${'x'.repeat(5_000)}`)
      expect(urlOf(directory)).toBeUndefined()
    })
  })

  it('resolves the starting directory to its physical path before ascending, so a link cannot borrow its own parent’s checkout', () => {
    // #given a checkout A holding a link to a directory inside a different checkout B
    const a = checkout('a', 'https://github.com/acme/from-a.git')
    const b = checkout('b', 'https://github.com/acme/from-b.git')
    mkdirSync(join(b, 'deep'))
    symlinkSync(join(b, 'deep'), join(a, 'link'))

    // #then the lexical parent of `a/link` is A, the physical parent of what it points at is B: git, and this, say B
    expect(urlOf(join(a, 'link'))).toBe('https://github.com/acme/from-b.git')
    expect(realpathSync(join(a, 'link'))).toBe(realpathSync(join(b, 'deep')))
  })

  it('is absent, not an error, for a starting directory that does not exist', () => {
    expect(readOriginRemote(join(root, 'nowhere'))).toBeUndefined()
  })

  describe.skipIf(process.platform === 'win32')('a named pipe where a file is expected', () => {
    // A blocking open of a pipe with no writer would hang the whole test, so a pass is itself the proof that none blocks.
    const fifo = (path: string): void => {
      execFileSync('mkfifo', [path])
    }
    it('does not wait on a FIFO config: the origin is simply not found', () => {
      // #given a checkout whose .git/config is a named pipe with no writer
      const directory = join(root, 'pipe')
      mkdirSync(join(directory, '.git'), {recursive: true})
      fifo(join(directory, '.git', 'config'))

      // #then discovery answers at once with nothing, and does not hang
      expect(urlOf(directory)).toBeUndefined()
    })

    it('does not wait on a FIFO commondir', () => {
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
      expect(urlOf(worktree)).toBeUndefined()
    })

    it('does not wait on a FIFO .git', () => {
      // #given
      const directory = join(root, 'pipe-git')
      mkdirSync(directory)
      fifo(join(directory, '.git'))

      // #then
      expect(urlOf(directory)).toBeUndefined()
    })

    it('refuses a pipe at once, whatever the path is read as', () => {
      // #given a FIFO with no writer
      const path = join(root, 'pipe')
      fifo(path)

      // #then a non-blocking open and the handle's own stat turn it away: no wait
      expect(readRegularFile(path, 1_024)).toBeUndefined()
    })

    it('does not read what a pipe holds', () => {
      // #given a checkout whose config is a pipe with a complete config already written into it, and a writer holding it open
      const directory = join(root, 'full-pipe')
      mkdirSync(join(directory, '.git'), {recursive: true})
      const path = join(directory, '.git', 'config')
      fifo(path)
      const writer = openSync(path, constants.O_RDWR | constants.O_NONBLOCK)
      try {
        writeSync(writer, config('https://github.com/acme/widget.git'))

        // #then the data is there to be read and is not: a pipe is not a config
        expect(urlOf(directory)).toBeUndefined()
        expect(readRegularFile(path, 1_024)).toBeUndefined()
      } finally {
        closeSync(writer)
      }
    })
  })
})

describe('createRepositoryDiscovery', () => {
  const REMOTE = 'https://github.com/acme/widget.git'

  it('answers with the slug on the spot, as a plain value: there is nothing to wait for', () => {
    const discovery = createRepositoryDiscovery({read: () => REMOTE})

    expect(discovery.discover('/work/a')).toBe('acme/widget')
  })

  it('answers every directory it is asked about, however many ask in a row: there is no slot to find taken', () => {
    // #given a reader that is asked for many directories without any of them settling in between
    const read = vi.fn((directory: string) => `https://github.com/acme/${directory.slice(1)}.git`)
    const discovery = createRepositoryDiscovery({read})
    const directories = Array.from({length: 50}, (_unused, index) => `/r${index}`)

    // #then each one is answered at once, with its own slug
    expect(directories.map(directory => discovery.discover(directory))).toEqual(
      directories.map(directory => `acme/${directory.slice(1)}`),
    )
    expect(read).toHaveBeenCalledTimes(50)
  })

  it('reads a directory again every time it is asked for: nothing is cached, so a changed origin is seen by the next ask', () => {
    const remotes = ['https://github.com/acme/one.git', 'https://github.com/acme/two.git']
    const discovery = createRepositoryDiscovery({read: () => remotes.shift()})

    expect([discovery.discover('/work/a'), discovery.discover('/work/a')]).toEqual(['acme/one', 'acme/two'])
  })

  it('never labels a non-GitHub origin, a malformed one, or none', () => {
    const answers = ['https://gitlab.com/acme/widget.git', 'https://github.com/acme/wid get.git', undefined]
    const discovery = createRepositoryDiscovery({read: () => answers.shift()})

    expect([discovery.discover('/a'), discovery.discover('/b'), discovery.discover('/c')]).toEqual([
      undefined,
      undefined,
      undefined,
    ])
  })

  it('is no repository, not an error, when the reader throws', () => {
    const discovery = createRepositoryDiscovery({
      read: () => {
        throw new Error('sync')
      },
    })

    expect(discovery.discover('/work/a')).toBeUndefined()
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

  it('reads a checkout, then sees a changed origin on the next ask', () => {
    const discovery = createRepositoryDiscovery()
    mkdirSync(join(root, '.git'))
    writeFileSync(join(root, '.git', 'config'), '[remote "origin"]\n\turl = https://github.com/acme/one.git\n')
    const first = discovery.discover(root)
    writeFileSync(join(root, '.git', 'config'), '[remote "origin"]\n\turl = https://github.com/acme/two.git\n')
    const second = discovery.discover(root)

    expect([first, second]).toEqual(['acme/one', 'acme/two'])
  })

  it('answers the slug of a linked worktree at once, from a directory inside it', () => {
    // #given a main checkout and a linked worktree whose .git file names its gitdir, which names the common directory
    const main = join(root, 'main')
    mkdirSync(join(main, '.git', 'worktrees', 'wt'), {recursive: true})
    writeFileSync(join(main, '.git', 'config'), '[remote "origin"]\n\turl = git@github.com:acme/widget.git\n')
    writeFileSync(join(main, '.git', 'worktrees', 'wt', 'commondir'), '../..\n')
    const worktree = join(root, 'wt')
    mkdirSync(join(worktree, 'src'), {recursive: true})
    writeFileSync(join(worktree, '.git'), `gitdir: ${join(main, '.git', 'worktrees', 'wt')}\n`)

    // #then
    expect(createRepositoryDiscovery().discover(join(worktree, 'src'))).toBe('acme/widget')
  })

  it.skipIf(process.platform === 'win32')('answers none, and returns, on a FIFO config', () => {
    const discovery = createRepositoryDiscovery()
    mkdirSync(join(root, '.git'))
    execFileSync('mkfifo', [join(root, '.git', 'config')])

    expect(discovery.discover(root)).toBeUndefined()
  })
})
