import { useEffect, useState } from 'react';
import { Globe } from 'lucide-react';
import { motion } from 'motion/react';
import { useLanguage } from '../../context/LanguageContext';
import { TellTvLogo } from '../TellTvLogo';

interface SplashAndWelcomeProps {
  onSelectCreate: () => void;
  onSelectLogin: () => void;
  onEnterBroadcast: () => void;
  skipSplash?: boolean;
}

export function SplashAndWelcome({
  onSelectCreate,
  onSelectLogin,
  onEnterBroadcast,
  skipSplash = false,
}: SplashAndWelcomeProps) {
  const { lang, t, setLanguage } = useLanguage();
  const [showSplash, setShowSplash] = useState(!skipSplash);

  useEffect(() => {
    if (skipSplash) return;
    const timer = window.setTimeout(() => {
      setShowSplash(false);
    }, 1800);
    return () => window.clearTimeout(timer);
  }, [skipSplash]);

  if (showSplash) {
    return (
      <div
        onClick={() => setShowSplash(false)}
        role="button"
        tabIndex={0}
        onKeyDown={(e) => {
          if (e.key === 'Enter' || e.key === ' ') setShowSplash(false);
        }}
        className="min-h-dvh w-full bg-[#09090B] text-white flex flex-col items-center justify-center p-6 pt-safe pb-safe relative overflow-hidden cursor-pointer"
      >
        <motion.div
          initial={{ opacity: 0, scale: 0.94 }}
          animate={{ opacity: 1, scale: 1 }}
          transition={{ duration: 0.5, ease: [0.16, 1, 0.3, 1] }}
          className="flex flex-col items-center gap-6 text-center"
        >
          <TellTvLogo size="lg" variant="dark" />
          <p className="text-sm text-zinc-400 max-w-xs leading-relaxed">
            {t.welcome.splashTagline}
          </p>
          <div className="w-36 h-1 bg-zinc-800 rounded-full overflow-hidden mt-2">
            <motion.div
              initial={{ width: '0%' }}
              animate={{ width: '100%' }}
              transition={{ duration: 1.7, ease: 'linear' }}
              className="h-full bg-red-600"
            />
          </div>
        </motion.div>
      </div>
    );
  }

  return (
    <div className="min-h-dvh w-full bg-[#09090B] text-white flex flex-col justify-between p-6 pt-safe pb-safe max-w-md mx-auto">
      <div className="pt-6 flex flex-col items-start gap-6">
        <div className="w-full flex items-center justify-between gap-3">
          <TellTvLogo size="md" variant="dark" />
          <div
            role="group"
            aria-label={t.common.languageLabel}
            className="inline-flex items-center rounded-lg border border-zinc-800 bg-zinc-900 p-0.5 shrink-0"
          >
            <Globe className="w-3.5 h-3.5 text-zinc-400 ml-2 mr-1" />
            {(['en', 'es'] as const).map((code) => (
              <button
                key={code}
                type="button"
                onClick={() => void setLanguage(code)}
                className={`min-h-[32px] px-2.5 rounded-md text-xs font-semibold uppercase transition-colors ${
                  lang === code ? 'bg-red-600 text-white' : 'text-zinc-400 hover:text-white'
                }`}
              >
                {code}
              </button>
            ))}
          </div>
        </div>

        <div className="space-y-3 pt-4">
          <p className="text-xs font-mono text-zinc-400 tracking-wide">
            {t.welcome.overline}
          </p>
          <h1 className="text-3xl font-display font-bold tracking-tight text-white text-balance leading-tight">
            {t.welcome.headline}
          </h1>
          <p className="text-sm text-zinc-400 leading-relaxed">
            {t.welcome.description}
          </p>
        </div>
      </div>

      <div className="space-y-3 pb-4">
        <button
          type="button"
          onClick={onSelectCreate}
          className="w-full min-h-[52px] rounded-2xl bg-red-600 hover:bg-red-500 active:scale-[0.99] text-white font-semibold text-base transition-all"
        >
          {t.welcome.createUser}
        </button>

        <button
          type="button"
          onClick={onSelectLogin}
          className="w-full min-h-[52px] rounded-2xl bg-zinc-900 hover:bg-zinc-800 border border-zinc-800 active:scale-[0.99] text-white font-semibold text-base transition-all"
        >
          {t.welcome.signIn}
        </button>

        <div className="pt-2 text-center">
          <button
            type="button"
            onClick={onEnterBroadcast}
            className="min-h-[44px] px-4 text-sm text-zinc-400 hover:text-white underline-offset-4 hover:underline transition-colors"
          >
            {t.welcome.watchLive}
          </button>
        </div>
      </div>
    </div>
  );
}
