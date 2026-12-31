import { Button, type ButtonProps, Dialog } from '@radix-ui/themes'
import { useState } from 'react'
import { useTranslation } from 'react-i18next'
import { isMountedOnlyPlatform, type PlatformName } from '#@/constants/platform.ts'
import { libraryModeEnum } from '#@/databases/schema.ts'
import { useGlobalLoaderData } from '#@/pages/hooks/use-global-loader-data.ts'
import { DialogRoot } from '../../components/dialog-root.tsx'
import { UploadDialog } from './upload-dialog.tsx'

export function UploadButton({
  platform,
  variant = 'soft',
}: Readonly<{ platform: PlatformName; variant?: ButtonProps['variant'] }>) {
  const { t } = useTranslation()
  const { currentUser, env } = useGlobalLoaderData()
  const [key, setKey] = useState(Date.now)
  const [open, setOpen] = useState(false)

  if (
    isMountedOnlyPlatform(platform) ||
    currentUser?.libraryMode === libraryModeEnum.shared ||
    (env.RETROASSEMBLY_RUN_TIME_ENABLE_SHARED_ROM_LIBRARY === 'true' &&
      env.RETROASSEMBLY_RUN_TIME_SHARED_LIBRARY_ONLY === 'true')
  ) {
    return null
  }

  function handleClick() {
    setKey(Date.now)
  }

  return (
    <DialogRoot onOpenChange={setOpen} open={open}>
      <Dialog.Trigger>
        <Button onClick={handleClick} variant={variant}>
          <span className='icon-[mdi--upload]' />
          {t('common.add')}
        </Button>
      </Dialog.Trigger>
      <UploadDialog key={key} platform={platform} toggleOpen={() => setOpen(false)} />
    </DialogRoot>
  )
}
