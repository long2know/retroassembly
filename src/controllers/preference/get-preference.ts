import { and, eq, isNotNull } from 'drizzle-orm'
import { getContext } from 'hono/context-storage'
import { isMountedLibraryEnabled } from '#@/constants/env.ts'
import { isMountedFileId } from '#@/constants/mounted-library.ts'
import { isMountedOnlyPlatform, platformMap } from '#@/constants/platform.ts'
import { resolveUserPreference, type Preference } from '#@/constants/preference.ts'
import { romTable, statusEnum, userPreferenceTable } from '#@/databases/schema.ts'
import { getMountedLibrary } from '#@/utils/server/mounted-library-runtime.ts'
import { getMountedRomCondition } from '#@/utils/server/rom-access.ts'

export async function mergeMountedPreference(preference: Preference, explicitPlatforms: boolean) {
  if (!isMountedLibraryEnabled()) {
    preference.ui.platforms = preference.ui.platforms.filter((name) => !isMountedOnlyPlatform(name))
    return preference
  }
  const mounted = getMountedLibrary()
  const amigaBioses = preference.emulator.platform.amiga.bioses
  for (const platform of Object.values(platformMap)) {
    const mountedBioses = mounted?.getBioses(platform.name) || []
    const settings = preference.emulator.platform[platform.name]
    const personalBioses = isMountedOnlyPlatform(platform.name)
      ? amigaBioses.filter((bios) => platform.bioses?.some(({ name }) => name === bios.fileName))
      : settings.bioses
    const uploadedBioses = personalBioses.filter(
      (bios) => !isMountedFileId(bios.fileId) && !mountedBioses.some((mounted) => mounted.fileName === bios.fileName),
    )
    settings.bioses = [...mountedBioses, ...uploadedBioses]
  }
  // Honor the old combined selection until the user saves an explicit split selection.
  const combined = !preference.ui.separateAmigaPlatforms && preference.ui.platforms.includes('amiga')
  if (!explicitPlatforms || combined) {
    const { db } = getContext().var
    const sources = await db.library
      .selectDistinct({ platform: romTable.platform })
      .from(romTable)
      .where(and(getMountedRomCondition(), isNotNull(romTable.mountedSource), eq(romTable.status, statusEnum.normal)))
    const detected = sources
      .map((rom) => rom.platform)
      .filter((name) => !explicitPlatforms || isMountedOnlyPlatform(name))
    preference.ui.platforms = [...new Set([...preference.ui.platforms, ...detected])]
  }
  return preference
}

export async function getPreference() {
  const { currentUser, db } = getContext().var

  const results = await db.library
    .select({ emulator: userPreferenceTable.emulator, input: userPreferenceTable.input, ui: userPreferenceTable.ui })
    .from(userPreferenceTable)
    .where(and(eq(userPreferenceTable.userId, currentUser.id), eq(userPreferenceTable.status, 1)))

  const [userPreference] = results
  if (userPreference?.ui?.platforms) {
    userPreference.ui.platforms = userPreference.ui.platforms.filter((platform) => platform in platformMap)
  }

  return await mergeMountedPreference(resolveUserPreference(userPreference), Boolean(userPreference?.ui?.platforms))
}
