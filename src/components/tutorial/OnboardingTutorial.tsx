import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ArrowDown, ArrowUp, ChevronRight, X } from 'lucide-react';
import { useAuth } from '../../context/AuthContext';
import { useLanguage } from '../../context/LanguageContext';
import {
  ALL_TUTORIAL_TOURS,
  CURRENT_TUTORIAL_VERSION,
  TUTORIAL_STEPS,
  shouldShowTutorial,
  type TutorialTourId,
} from '../../shared/tutorial';
import { useSuppressAdBanner } from '../../lib/ads/admobService';

interface OnboardingTutorialProps {
  activeTab: TutorialTourId;
  onSwitchTab: (tab: TutorialTourId) => void;
  canRun: boolean;
}

interface HighlightRect {
  top: number;
  left: number;
  width: number;
  height: number;
}

function findVisibleElement(selector: string): HTMLElement | null {
  const nodes = Array.from(document.querySelectorAll<HTMLElement>(selector));
  for (const el of nodes) {
    const style = window.getComputedStyle(el);
    if (style.display === 'none' || style.visibility === 'hidden' || style.opacity === '0') {
      continue;
    }
    const rect = el.getBoundingClientRect();
    if (rect.width > 4 && rect.height > 4) {
      return el;
    }
  }
  return null;
}

export function OnboardingTutorial({ activeTab, onSwitchTab, canRun }: OnboardingTutorialProps) {
  const { lang } = useLanguage();
  const { firebaseUser, publicProfile, tutorialState, tutorialReady, saveTutorialState } = useAuth();
  const [stepIndex, setStepIndex] = useState(0);
  const [dismissedForUid, setDismissedForUid] = useState<string | null>(null);
  const [targetRect, setTargetRect] = useState<HighlightRect | null>(null);
  const rafRef = useRef<number | null>(null);

  const uid = firebaseUser?.uid || null;

  const isEligible = useMemo(() => {
    if (!canRun || !uid || !publicProfile || !tutorialReady) return false;
    if (dismissedForUid === uid) return false;
    return shouldShowTutorial(tutorialState, CURRENT_TUTORIAL_VERSION);
  }, [canRun, uid, publicProfile, tutorialReady, dismissedForUid, tutorialState]);

  const currentStep = isEligible ? TUTORIAL_STEPS[stepIndex] || null : null;

  useSuppressAdBanner('onboarding-tutorial', Boolean(currentStep));

  // Switch active tab automatically when moving between Turnos, Live, and Profile tours
  useEffect(() => {
    if (!currentStep) return;
    if (activeTab !== currentStep.tab) {
      onSwitchTab(currentStep.tab);
    }
  }, [activeTab, currentStep, onSwitchTab]);

  const measureTarget = useCallback(() => {
    if (!currentStep) {
      setTargetRect(null);
      return;
    }
    const el =
      findVisibleElement(currentStep.selector) ||
      (currentStep.fallbackSelector ? findVisibleElement(currentStep.fallbackSelector) : null);
    if (!el) {
      setTargetRect(null);
      return;
    }
    const raw = el.getBoundingClientRect();
    const pad = 6;
    const top = Math.max(4, raw.top - pad);
    const left = Math.max(4, raw.left - pad);
    const maxW = window.innerWidth - left - 4;
    const maxH = window.innerHeight - top - 4;
    setTargetRect({
      top,
      left,
      width: Math.max(16, Math.min(raw.width + pad * 2, maxW)),
      height: Math.max(16, Math.min(raw.height + pad * 2, maxH)),
    });
  }, [currentStep]);

  useEffect(() => {
    if (!currentStep) return;
    // Scroll target into view comfortably on mount of step
    const scrollTimer = setTimeout(() => {
      const el =
        findVisibleElement(currentStep.selector) ||
        (currentStep.fallbackSelector ? findVisibleElement(currentStep.fallbackSelector) : null);
      if (el) {
        const rect = el.getBoundingClientRect();
        if (rect.top < 12 || rect.bottom > window.innerHeight - 190) {
          el.scrollIntoView({ behavior: 'smooth', block: 'center', inline: 'nearest' });
        }
      }
      measureTarget();
    }, 160);

    const scheduleMeasure = () => {
      if (rafRef.current != null) cancelAnimationFrame(rafRef.current);
      rafRef.current = requestAnimationFrame(measureTarget);
    };

    window.addEventListener('resize', scheduleMeasure);
    window.addEventListener('scroll', scheduleMeasure, true);
    const interval = setInterval(measureTarget, 450);

    return () => {
      clearTimeout(scrollTimer);
      clearInterval(interval);
      if (rafRef.current != null) cancelAnimationFrame(rafRef.current);
      window.removeEventListener('resize', scheduleMeasure);
      window.removeEventListener('scroll', scheduleMeasure, true);
    };
  }, [currentStep, measureTarget]);

  if (!isEligible || !currentStep || !uid) {
    return null;
  }

  const totalSteps = TUTORIAL_STEPS.length;
  const isLastStep = stepIndex >= totalSteps - 1;
  const tourLabel =
    currentStep.tourId === 'turnos'
      ? lang === 'es'
        ? 'Turnos'
        : 'Slots'
      : currentStep.tourId === 'live'
      ? lang === 'es'
        ? 'En vivo'
        : 'Live TV'
      : lang === 'es'
      ? 'Perfil'
      : 'Profile';

  const handleSkip = () => {
    setDismissedForUid(uid);
    void saveTutorialState({
      version: CURRENT_TUTORIAL_VERSION,
      status: 'skipped',
      completedTours: tutorialState?.completedTours || [],
    });
  };

  const handleNext = () => {
    if (isLastStep) {
      setDismissedForUid(uid);
      void saveTutorialState({
        version: CURRENT_TUTORIAL_VERSION,
        status: 'completed',
        completedTours: [...ALL_TUTORIAL_TOURS],
      });
      return;
    }

    const nextIdx = stepIndex + 1;
    const nextStep = TUTORIAL_STEPS[nextIdx];
    if (nextStep && nextStep.tourId !== currentStep.tourId) {
      const done = Array.from(
        new Set([...(tutorialState?.completedTours || []), currentStep.tourId]),
      );
      void saveTutorialState({
        version: CURRENT_TUTORIAL_VERSION,
        status: 'pending',
        completedTours: done,
      });
    }
    setStepIndex(nextIdx);
  };

  // Position guidance card at bottom unless the highlighted target sits at the bottom
  const targetIsInBottomHalf = Boolean(
    targetRect && targetRect.top + targetRect.height / 2 > window.innerHeight * 0.58,
  );
  const pointerX = targetRect
    ? Math.max(28, Math.min(window.innerWidth - 28, targetRect.left + targetRect.width / 2))
    : null;

  return (
    <div
      role="dialog"
      aria-modal="false"
      aria-label={currentStep.title[lang]}
      className="fixed inset-0 z-[90] pointer-events-none"
    >
      {/* Dimmed backdrop with real spotlight cutout */}
      {targetRect ? (
        <div
          className="fixed rounded-2xl pointer-events-none transition-all duration-300 ease-out border-2 border-red-500 shadow-[0_0_0_9999px_rgba(0,0,0,0.72),0_0_24px_rgba(239,68,68,0.55)]"
          style={{
            top: targetRect.top,
            left: targetRect.left,
            width: targetRect.width,
            height: targetRect.height,
          }}
        />
      ) : (
        <div className="fixed inset-0 bg-black/70 pointer-events-none transition-opacity" />
      )}

      {/* Subtle directional pointer arrow pointing toward the real highlighted element */}
      {targetRect && pointerX !== null && (
        <div
          className="fixed pointer-events-none transition-all duration-300 ease-out flex items-center justify-center text-red-400 drop-shadow-[0_2px_6px_rgba(0,0,0,0.9)]"
          style={{
            left: pointerX - 14,
            top: targetIsInBottomHalf
              ? Math.max(12, targetRect.top - 30)
              : Math.min(window.innerHeight - 200, targetRect.top + targetRect.height + 6),
            width: 28,
            height: 28,
          }}
        >
          {targetIsInBottomHalf ? (
            <ArrowDown className="w-6 h-6 animate-bounce" />
          ) : (
            <ArrowUp className="w-6 h-6 animate-bounce" />
          )}
        </div>
      )}

      {/* Compact responsive guidance card */}
      <div
        className={`fixed inset-x-3 sm:inset-x-auto sm:left-1/2 sm:-translate-x-1/2 sm:w-full sm:max-w-md z-[91] pointer-events-auto transition-all duration-300 ${
          targetIsInBottomHalf ? 'top-4 sm:top-6' : 'bottom-20 lg:bottom-6 pb-safe'
        }`}
      >
        <div className="rounded-2xl bg-[#111114]/95 border border-zinc-700/90 backdrop-blur-md shadow-2xl p-4 space-y-3 text-zinc-100">
          <div className="flex items-start justify-between gap-3">
            <div className="space-y-0.5 min-w-0">
              <p className="text-[11px] font-mono uppercase tracking-wider text-red-400">
                {tourLabel} · {stepIndex + 1}/{totalSteps}
              </p>
              <h3 className="text-sm sm:text-base font-display font-bold text-white leading-snug">
                {currentStep.title[lang]}
              </h3>
            </div>
            <button
              type="button"
              onClick={handleSkip}
              aria-label={lang === 'es' ? 'Salir del tutorial' : 'Exit tutorial'}
              className="min-h-[34px] min-w-[34px] rounded-lg bg-zinc-800/80 hover:bg-zinc-700 text-zinc-300 hover:text-white flex items-center justify-center shrink-0"
            >
              <X className="w-4 h-4" />
            </button>
          </div>

          <p className="text-xs sm:text-sm text-zinc-300 leading-relaxed">
            {currentStep.body[lang]}
          </p>

          <div className="flex items-center justify-between gap-3 pt-1">
            <button
              type="button"
              onClick={handleSkip}
              className="min-h-[40px] px-3 rounded-xl text-xs font-semibold text-zinc-400 hover:text-white hover:bg-zinc-800/80 transition-colors"
            >
              {lang === 'es' ? 'Omitir' : 'Skip'}
            </button>

            <button
              type="button"
              onClick={handleNext}
              className="min-h-[40px] px-4 rounded-xl bg-red-600 hover:bg-red-500 text-xs sm:text-sm font-semibold text-white inline-flex items-center gap-1.5 transition-colors"
            >
              <span>
                {isLastStep
                  ? lang === 'es'
                    ? 'Finalizar'
                    : 'Finish'
                  : lang === 'es'
                  ? 'Continuar'
                  : 'Continue'}
              </span>
              <ChevronRight className="w-4 h-4" />
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
