// Pure translator tests bypass the useLanguage hook that loads English in the app.
import { loadLanguageCatalog } from '../../src/i18n.js'
if (!await loadLanguageCatalog('en-US')) throw new Error('English catalog unavailable')
