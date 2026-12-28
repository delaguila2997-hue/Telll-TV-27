import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState,
  type ReactNode,
} from 'react';
import { auth } from '../lib/firebase';
import { apiRequest } from '../lib/api';
import {
  getStoredLanguage,
  normalizeLanguage,
  saveStoredLanguage,
  TRANSLATIONS,
  type Language,
  type TranslationDictionary,
} from '../shared/i18n';

interface LanguageContextValue {
  lang: Language;
  t: TranslationDictionary;
  setLanguage: (nextLang: Language, options?: { skipRemote?: boolean }) => Promise<void>;
  hydrateUserLanguage: (serverLang: unknown) => void;
}

const LanguageContext = createContext<LanguageContextValue | null>(null);

export function LanguageProvider({ children }: { children: ReactNode }) {
  const [lang, setLangState] = useState<Language>(() => getStoredLanguage());

  useEffect(() => {
    saveStoredLanguage(lang);
  }, [lang]);

  const setLanguage = useCallback(
    async (nextLang: Language, options?: { skipRemote?: boolean }) => {
      const normalized = normalizeLanguage(nextLang);
      setLangState(normalized);
      saveStoredLanguage(normalized);

      if (!options?.skipRemote && auth.currentUser) {
        await apiRequest('/api/profile/preferences', {
          method: 'PATCH',
          requireAuth: true,
          body: JSON.stringify({ language: normalized }),
        });
      }
    },
    [],
  );

  const hydrateUserLanguage = useCallback((serverLang: unknown) => {
    const normalized = normalizeLanguage(serverLang);
    setLangState(normalized);
    saveStoredLanguage(normalized);
  }, []);

  const value = useMemo<LanguageContextValue>(
    () => ({
      lang,
      t: TRANSLATIONS[lang],
      setLanguage,
      hydrateUserLanguage,
    }),
    [lang, setLanguage, hydrateUserLanguage],
  );

  return <LanguageContext.Provider value={value}>{children}</LanguageContext.Provider>;
}

export function useLanguage(): LanguageContextValue {
  const ctx = useContext(LanguageContext);
  if (!ctx) {
    throw new Error('useLanguage must be used within LanguageProvider.');
  }
  return ctx;
}
