import { Component, type ErrorInfo, type ReactNode } from 'react';
import {
  getStoredLanguage,
  subscribeLanguageChange,
  TRANSLATIONS,
  type Language,
} from '../shared/i18n';

interface ErrorBoundaryProps {
  children: ReactNode;
}

interface ErrorBoundaryState {
  hasError: boolean;
  message: string;
  lang: Language;
}

export class ErrorBoundary extends Component<ErrorBoundaryProps, ErrorBoundaryState> {
  private unsubLang: (() => void) | null = null;

  constructor(props: ErrorBoundaryProps) {
    super(props);
    this.state = { hasError: false, message: '', lang: getStoredLanguage() };
  }

  static getDerivedStateFromError(error: Error): Partial<ErrorBoundaryState> {
    return { hasError: true, message: error.message };
  }

  componentDidMount() {
    this.unsubLang = subscribeLanguageChange((nextLang) => {
      this.setState({ lang: nextLang });
    });
  }

  componentWillUnmount() {
    this.unsubLang?.();
    this.unsubLang = null;
  }

  componentDidCatch(error: Error, info: ErrorInfo) {
    console.error('TELL TV Boundary:', error, info);
  }

  render() {
    if (this.state.hasError) {
      const copy = TRANSLATIONS[this.state.lang].errorBoundary;
      return (
        <div className="min-h-dvh bg-[#09090B] text-zinc-100 flex items-center justify-center p-6">
          <div className="max-w-md w-full rounded-2xl border border-zinc-800 bg-zinc-900/90 p-6 space-y-4">
            <h1 className="text-lg font-display font-bold text-white">{copy.title}</h1>
            <p className="text-sm text-zinc-400 break-words">{this.state.message}</p>
            <button
              type="button"
              onClick={() => window.location.reload()}
              className="w-full min-h-[44px] rounded-xl bg-red-600 hover:bg-red-500 text-white text-sm font-semibold transition-colors"
            >
              {copy.reload}
            </button>
          </div>
        </div>
      );
    }
    return this.props.children;
  }
}
