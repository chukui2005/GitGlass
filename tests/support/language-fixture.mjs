import { within } from '@testing-library/react'

// Wait for the real module outside the first DOM query's timeout. Only the
// app's useLanguage hook installs these messages and changes the locale.
export const importEnglishMessages = () => import('../../src/english-messages.js')

export async function englishPreferences(systemLanguage = 'en-US') {
  await importEnglishMessages()
  return {
    getLanguage: async () => ({
      ok: true,
      language: { locale: 'en-US' },
      effectiveLanguage: 'en-US',
      systemLanguage,
    }),
  }
}

export async function selectEnglish(user, dialog) {
  await user.click(within(dialog).getByRole('radio', { name: 'English' }))
  await importEnglishMessages()
}
