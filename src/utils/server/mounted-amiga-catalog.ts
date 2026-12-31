import path from 'node:path'
import type { MountedIdentification, MountedPlaylist } from '#@/constants/mounted-library.ts'
import type { CatalogEntry, CatalogRecord } from './mounted-catalog.ts'

interface Edition {
  entry: CatalogEntry
  title: string
  titleKey: string
  tosec?: string[]
}

interface Match {
  editions: Edition[]
  titleOnly?: boolean
}

const tosecDetails = /\((?<year>(?:19|20)\d{2})(?:-\d{2}(?:-\d{2})?)?\)\s*\((?<publisher>[^()]+)\)/u
const releaseYear = /\((?<year>(?:19|20)\d{2})(?:-\d{2}(?:-\d{2})?)?\)/u

function key(text: string) {
  return text
    .normalize('NFKD')
    .toLowerCase()
    .replaceAll(/\p{Mark}/gu, '')
    .replaceAll('&', ' and ')
    .replaceAll(/[^\p{Letter}\p{Number}]+/gu, ' ')
    .trim()
}

function baseTitle(text: string) {
  return text
    .replace(/(?:\s*(?:\([^()]*\)|\[[^\][]*\]))+$/u, '')
    .replace(/[ _]v\d[\da-z.-]*(?:_[\da-z&-]+)*$/iu, '')
    .trim()
}

function index(map: Map<string, Edition[]>, keys: string[], edition: Edition) {
  for (const value of new Set(keys)) {
    if (value) {
      const group = map.get(value) ?? []
      group.push(edition)
      map.set(value, group)
    }
  }
}

function consensus<T>(values: (T | undefined)[]) {
  const known = new Set(values.filter((value) => value !== undefined))
  return known.size === 1 ? known.values().next().value : undefined
}

export function createAmigaCatalog(platform: 'amiga' | 'amigacd32') {
  const cd32 = platform === 'amigacd32'
  const hashes = new Map<string, Edition[]>()
  const names = new Map<string, Edition[]>()
  const titles = new Map<string, Edition[]>()

  function add(record: CatalogRecord, entry: CatalogEntry) {
    if (record.rom_name && /\.(?:jpe?g|pdf|png|xml)$/iu.test(record.rom_name)) {
      return
    }
    const stem = record.rom_name && path.posix.parse(record.rom_name).name
    const aliases = [record.name, record.description, stem].filter((alias): alias is string =>
      Boolean(alias && alias.length <= 300),
    )
    const tosec = aliases.filter((alias) => tosecDetails.test(alias))
    const details = tosecDetails.exec(tosec[0])?.groups
    if (details) {
      entry.candidate.year ??= Number(details.year)
      if (key(details.publisher)) {
        entry.publisher ||= details.publisher.trim()
      }
    }
    const title = baseTitle(cd32 && tosec[0] ? tosec[0] : record.name)
    const edition = { entry, title, titleKey: key(title), tosec: cd32 ? tosec : undefined }
    if (!edition.titleKey) {
      return
    }
    index(
      names,
      aliases.map((alias) => key(alias)),
      edition,
    )
    // A CD32 magazine can be catalogued under a game on the disc. Keep the exact
    // alias for the picker, but don't treat it as a release of that standalone game.
    const titleKeys = aliases.map((alias) => key(baseTitle(alias)))
    index(
      titles,
      titleKeys.filter(
        (alias) => !cd32 || !tosec.length || alias === edition.titleKey || edition.titleKey.startsWith(`${alias} `),
      ),
      edition,
    )
    if (
      !cd32 &&
      record.md5 &&
      /^[a-f\d]{32}$/iu.test(record.md5) &&
      (!record.rom_name || /\.adf$/iu.test(record.rom_name))
    ) {
      index(hashes, [record.md5.toLowerCase()], edition)
    }
  }

  function lookup(stem: string): Match | undefined {
    const editions = names.get(key(stem)) ?? titles.get(key(baseTitle(stem)))
    if (!editions) {
      return
    }
    const year = releaseYear.exec(stem)?.groups?.year
    if (!year) {
      return { editions }
    }
    const dated = editions.filter(({ entry }) => entry.candidate.year === Number(year))
    return dated.length ? { editions: dated } : { editions, titleOnly: true }
  }

  function summarize(result: Match | undefined, manual = false) {
    if (!result?.editions.length) {
      return
    }
    const [first] = result.editions
    if (!result.editions.every((edition) => edition.titleKey === first.titleKey)) {
      return
    }
    // A conflicting filename year is evidence against every edition, not against the title.
    const sameTitle =
      titles.get(first.titleKey)?.filter((edition) => edition.titleKey === first.titleKey) ?? result.editions
    const matches = result.titleOnly ? [] : result.editions
    const family = result.titleOnly ? [] : sameTitle
    const id = consensus(matches.map(({ entry }) => entry.candidate.id))
    const name = id ? first.entry.candidate.name : first.title
    const year =
      consensus(matches.map(({ entry }) => entry.candidate.year)) ??
      consensus(family.map(({ entry }) => entry.candidate.year))
    const publisher =
      consensus(matches.map(({ entry }) => entry.publisher)) ?? consensus(family.map(({ entry }) => entry.publisher))

    const regional = sameTitle
      .map(({ entry }) => entry.candidate.name)
      .filter(
        (alias) =>
          /\((?:Europe|USA|World|Germany)\)/u.test(alias) &&
          !releaseYear.test(alias) &&
          !/\((?:Demo|Beta|Proto|Alt|Disk|Disc)\b/iu.test(alias),
      )
      .toSorted((a, b) => a.length - b.length)
    const covers: string[] = []
    if (cd32) {
      const stems = id ? matches.flatMap(({ tosec }) => tosec ?? []) : []
      if (!stems.length) {
        if (id) {
          covers.push(name)
        }
        for (const release of family) {
          if (year && release.entry.candidate.year === year && release.entry.publisher === publisher) {
            stems.push(...(release.tosec ?? []))
          }
        }
      }
      const verified = stems.filter((alias) => alias.includes('[!]'))
      const discs = stems.map((alias) => alias.replace(/\(Track \d+ of \d+\)/iu, ''))
      covers.push(...verified, ...stems, ...discs, ...regional, name, first.title)
    } else {
      if (manual) {
        covers.push(name)
      }
      covers.push(first.title, ...regional, name)
    }
    return {
      coverNames: [...new Set(covers)].slice(0, 3),
      developer: consensus(matches.map(({ entry }) => entry.developer)),
      genres: consensus(matches.map(({ entry }) => entry.genres)),
      id,
      name,
      players: consensus(matches.map(({ entry }) => entry.players)),
      publisher,
      title: first.title,
      year,
    }
  }

  function match(identification: MountedIdentification, playlist?: MountedPlaylist) {
    const { md5, mode, name } = identification
    if (mode === 'file' && md5 && /\.adf$/iu.test(name)) {
      const content = hashes.get(md5.toLowerCase())
      if (content) {
        const result = summarize({ editions: content })
        return result && { ...result, confidence: 'content' as const }
      }
    }
    let matches = lookup(path.posix.parse(name).name)
    if (!matches && playlist) {
      const disks = playlist.discs.map((disc) => lookup(path.posix.parse(disc.path).name))
      if (disks.every((disk) => disk !== undefined)) {
        matches = { editions: disks.flatMap((disk) => disk.editions), titleOnly: disks.some((disk) => disk.titleOnly) }
      }
    }
    const result = summarize(matches)
    return result && { ...result, confidence: 'filename' as const }
  }

  function coverNames(name: string, id?: string) {
    if (id) {
      const editions = names.get(key(name))?.filter(({ entry }) => entry.candidate.id === id) ?? []
      return summarize({ editions }, true)?.coverNames
    }
    return summarize(lookup(name), true)?.coverNames
  }

  return { add, coverNames, match }
}
