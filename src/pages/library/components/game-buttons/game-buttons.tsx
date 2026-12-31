import { Button, Callout, HoverCard } from '@radix-ui/themes'
import { clsx } from 'clsx'
import { attemptAsync } from 'es-toolkit'
import { type MouseEvent, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { useRevalidator } from 'react-router'
import { getMountedCatalogPlatform, mountedPlaylistFormats } from '#@/constants/mounted-library.ts'
import { isAmigaPlatform, platformMap } from '#@/constants/platform.ts'
import type { GameCorePreference } from '#@/controllers/preference/rom-core-preference.ts'
import { useLaunchButton } from '#@/pages/library/atoms.ts'
import { useEmulator } from '#@/pages/library/components/emulator-portal/hooks/use-emulator.ts'
import { useFocusIndicator } from '#@/pages/library/hooks/use-focus-indicator.ts'
import { usePreference } from '#@/pages/library/hooks/use-preference.ts'
import { useRom } from '#@/pages/library/hooks/use-rom.ts'
import { getFileUrl } from '#@/pages/library/utils/file.ts'
import { PuaeBootError } from '#@/pages/library/utils/puae-media.ts'
import { LaunchButton } from '../../platform/rom/components/launch-button.tsx'
import { EmulatorPortal } from '../emulator-portal/emulator-portal.tsx'
import { EmulatorSessionProvider } from '../emulator-portal/emulator-session-provider.tsx'
import { BioseMissingMessage } from './biose-missing-message.tsx'
import { GameCoreSelect } from './game-core-select.tsx'

const isAppleMobile = /iphone|ipad|ipod/iu.test(navigator.userAgent)
const isChromeLike = /chrome/iu.test(navigator.userAgent)
const isMacLike = /macintosh/iu.test(navigator.userAgent)
const isAppleMobileDesktopMode =
  !isChromeLike && isMacLike && /safari/iu.test(navigator.userAgent) && screen.height <= 1366
const mayNeedsUserInteraction = isAppleMobile || isAppleMobileDesktopMode

export function GameButtons({ gameCorePreference }: Readonly<{ gameCorePreference?: GameCorePreference | null }>) {
  const rom = useRom()
  const { t } = useTranslation()
  const [isChangingCore, setIsChangingCore] = useState(false)

  const platformName = t(platformMap[rom.platform].displayNameI18nKey)

  if (rom.mountedSource?.unsupportedReason) {
    const { playlistIssue, unsupportedReason } = rom.mountedSource
    const playlist = mountedPlaylistFormats[rom.platform]
    const formats = playlist?.extensions.map((extension) => extension.slice(1).toUpperCase()).join(' / ')
    const amiga = isAmigaPlatform(rom.platform)
    const format = amiga ? t('mountedLibrary.amigaPlaylistFormats', { formats }) : formats
    let reason = unsupportedReason
    if (rom.platform === 'cdtv') {
      reason = t('error.amigaCDTV')
    } else if (amiga && /\.ipf$/iu.test(rom.fileName)) {
      reason = t('error.amigaIPF')
    } else if (amiga && /\.(?:iso|chd|ccd|cue|gdi)$/iu.test(rom.fileName)) {
      reason = t('error.amigaCD32')
    }
    return (
      <Callout.Root>
        <Callout.Icon>
          <span className='icon-[mdi--warning]' />
        </Callout.Icon>
        <Callout.Text>
          {playlistIssue
            ? t(`mountedLibrary.playlist${playlistIssue.code}`, {
                extension: amiga ? format : playlist?.extension,
                format,
                line: playlistIssue.line,
                maxDiscs: playlist?.maxDiscs,
              })
            : reason}
        </Callout.Text>
      </Callout.Root>
    )
  }

  return (
    <EmulatorSessionProvider>
      <div>
        <GameButtonsContent isChangingCore={isChangingCore} />
        {gameCorePreference ? (
          <div className='mt-3'>
            <GameCoreSelect
              gameCorePreference={gameCorePreference}
              isPending={isChangingCore}
              key={rom.id}
              rom={rom}
              setIsPending={setIsChangingCore}
            />
          </div>
        ) : null}
        {isAmigaPlatform(rom.platform) || ['psx', 'n64'].includes(rom.platform) ? (
          <div className='mt-1 text-sm opacity-60'>
            {t('platform.emulationExperimental', { platform: platformName })}
            {getMountedCatalogPlatform(rom.platform, rom.mountedSource?.path) === 'amigacd32' ? (
              <p>{t('platform.amigaCD32Note')}</p>
            ) : null}
            {rom.platform === 'cdtv' ? <p>{t('platform.cdtvNote')}</p> : null}
          </div>
        ) : null}
      </div>
    </EmulatorSessionProvider>
  )
}

function GameButtonsContent({ isChangingCore }: Readonly<{ isChangingCore: boolean }>) {
  const rom = useRom()
  const { t } = useTranslation()
  const { state: revalidationState } = useRevalidator()
  const {
    error,
    isPreparing,
    launch,
    playlist,
    playlistStartFailed,
    prepare,
    resumeState: state,
    setPlaylistStartFailed,
  } = useEmulator()
  const [, setLaunchButton] = useLaunchButton()
  const { syncStyle } = useFocusIndicator()
  const { preference } = usePreference()
  const isPending = isPreparing || isChangingCore || revalidationState !== 'idle'

  const { bioses } = preference.emulator.platform[rom.platform]

  const expectedBioses = platformMap[rom.platform].bioses
  const missingBioses = expectedBioses?.filter(
    (bios) => bios.required && !bioses?.some((b) => b.fileName === bios.name),
  )

  function handleClickCommon(event: MouseEvent<HTMLButtonElement>) {
    const button = event.currentTarget
    if (button) {
      setLaunchButton(button)
      button.blur()
      syncStyle()
    }
  }

  async function handleClickContinue(event: MouseEvent<HTMLButtonElement>) {
    if (isPending || (mayNeedsUserInteraction && !event?.clientX && !event?.clientY)) {
      event.preventDefault()
      event.stopPropagation()
      return
    }

    handleClickCommon(event)
    await launch({ withState: true })
  }

  async function handleClickStart(event: MouseEvent<HTMLButtonElement>) {
    if (isPending || (mayNeedsUserInteraction && !event?.clientX && !event?.clientY)) {
      event.preventDefault()
      event.stopPropagation()
      return
    }
    handleClickCommon(event)
    await launch()
  }

  async function handleClickRetry() {
    if (!isPending) {
      setPlaylistStartFailed(false)
      await attemptAsync(prepare)
    }
  }

  if (missingBioses?.length) {
    return <BioseMissingMessage bioses={missingBioses} />
  }

  if (!isPending && (error || playlistStartFailed)) {
    const preparationError = playlist ? 'error.failedToChangeDisc' : 'error.failedToLoadEmulator'
    const startError = isAmigaPlatform(rom.platform)
      ? 'error.failedToStartAmigaPlaylist'
      : 'error.failedToStartPlaylist'
    return (
      <div
        className='flex min-h-16 w-full items-center justify-center gap-2 rounded bg-(--accent-3) p-2 lg:w-80'
        role='alert'
      >
        <span className='icon-[mdi--warning-decagram] shrink-0' />
        <span className='text-sm opacity-60'>
          {error instanceof PuaeBootError
            ? t(error.key, { detail: error.detail })
            : t(playlistStartFailed ? startError : preparationError)}
        </span>
        <Button onClick={handleClickRetry} size='1' type='button'>
          <span className='icon-[mdi--reload]' />
          {t('common.retry')}
        </Button>
      </div>
    )
  }

  return (
    <div className='flex w-full flex-col gap-4 xl:flex-row'>
      {state ? (
        <LaunchButton disabled={isPending} onClick={handleClickContinue}>
          <span
            className={clsx(
              'absolute left-10',
              isPending
                ? 'icon-[svg-spinners--180-ring]'
                : [
                    'size-6',
                    mayNeedsUserInteraction ? 'icon-[mdi--gesture-touch]' : 'icon-[mdi--arrow-u-right-top-bold]',
                  ],
            )}
          />
          <span className='flex-1 text-2xl font-semibold'>{t('common.continue')}</span>
          <HoverCard.Root>
            <HoverCard.Trigger>
              <img
                alt={t('common.state')}
                className='absolute right-3 size-10 rounded-sm border-2 border-white bg-neutral-200 object-cover shadow'
                src={getFileUrl(state.thumbnailFileId)}
              />
            </HoverCard.Trigger>
            <HoverCard.Content align='center' hideWhenDetached side='top' size='1'>
              <img
                alt={t('common.state')}
                className='size-48 cursor-pointer rounded-sm border-2 border-white bg-neutral-200 object-cover shadow'
                src={getFileUrl(state.thumbnailFileId)}
              />
            </HoverCard.Content>
          </HoverCard.Root>
        </LaunchButton>
      ) : null}

      <LaunchButton disabled={isPending} onClick={handleClickStart} variant={state ? 'outline' : 'solid'}>
        <span
          className={clsx(
            'absolute left-10',
            isPending
              ? 'icon-[svg-spinners--180-ring]'
              : ['size-6', mayNeedsUserInteraction ? 'icon-[mdi--gesture-touch]' : 'icon-[mdi--play]'],
          )}
        />
        <span className='flex-1 text-2xl font-semibold'>{t('emulator.start')}</span>
      </LaunchButton>

      <EmulatorPortal />
    </div>
  )
}
