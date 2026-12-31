import { Card, Text } from '@radix-ui/themes'
import { useTranslation } from 'react-i18next'
import { useGlobalLoaderData } from '#@/pages/hooks/use-global-loader-data.ts'
import { SettingsTitle } from '../settings-title.tsx'

export function AuthentikAccountSettings() {
  const { t } = useTranslation()
  const { currentUser } = useGlobalLoaderData()

  return (
    <div>
      <SettingsTitle>
        <span className='icon-[mdi--account]' />
        {t('common.account')}
      </SettingsTitle>
      <Card>
        {'username' in currentUser ? (
          <Text as='p' className='wrap-anywhere' weight='medium'>
            {t('auth.signedInAs', { interpolation: { escapeValue: false }, username: currentUser.username })}
          </Text>
        ) : null}
        <Text as='p' color='gray' size='2'>
          {t('auth.accountsManagedByAuthentik')}
        </Text>
      </Card>
    </div>
  )
}
