import { platformMap } from '../platform.ts'
import type { CoreOption } from './types.d.ts'

export const puaeOptions: CoreOption[] = [
  { name: 'puae_model', options: ['A1200', 'auto', 'A500', 'A500PLUS', 'A600', 'A4030'], title: 'Amiga' },
  {
    name: 'puae_kickstart',
    options: ['auto', 'aros', ...(platformMap.amiga.bioses || []).filter(({ md5 }) => md5).map(({ name }) => name)],
    title: 'Kickstart ROM',
  },
  { name: 'puae_joyport', options: ['mouse', 'joystick'], title: 'RetroPad' },
  { name: 'puae_autoloadfastforward', options: ['enabled', 'disabled'], title: 'Automatic Load Fast-Forward' },
]
