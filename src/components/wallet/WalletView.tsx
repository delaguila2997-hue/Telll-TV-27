import { useCallback, useEffect, useRef, useState } from 'react';
import {
  AlertCircle,
  CheckCircle2,
  Coins,
  CreditCard,
  History,
  Receipt,
  RefreshCw,
} from 'lucide-react';
import { apiRequest } from '../../lib/api';
import { useAuth } from '../../context/AuthContext';
import type { PaymentIntentItem, ReservationItem, TokenLedgerItem, WalletData } from '../../types/telltv';

interface PaymentConfigResponse {
  provider: 'recurrente';
  tokenPriceUsd: number;
  currency: 'USD';
  supportedCards: string[];
  configured: boolean;
  webhookConfigured: boolean;
  env: string;
  missingEnvVars: string[];
}

interface WalletViewProps {
  onRequireLogin: () => void;
  checkoutNotice?: 'pending' | 'cancelled' | null;
  onClearCheckoutNotice?: () => void;
}

export function WalletView({
  onRequireLogin,
  checkoutNotice = null,
  onClearCheckoutNotice,
}: WalletViewProps) {
  const { firebaseUser, isAdmin } = useAuth();
  const [wallet, setWallet] = useState<WalletData | null>(null);
  const [ledger, setLedger] = useState<TokenLedgerItem[]>([]);
  const [payments, setPayments] = useState<PaymentIntentItem[]>([]);
  const [reservations, setReservations] = useState<ReservationItem[]>([]);
  const [payConfig, setPayConfig] = useState<PaymentConfigResponse | null>(null);
  const [activeTab, setActiveTab] = useState<'movements' | 'purchases' | 'reservations'>('movements');
  const [busy, setBusy] = useState(false);
  const [reconciling, setReconciling] = useState(false);
  const [feedback, setFeedback] = useState<{ type: 'ok' | 'info' | 'err'; text: string } | null>(null);
  const autoReconciledRef = useRef(false);

  const loadWallet = useCallback(async () => {
    const cfg = await apiRequest<PaymentConfigResponse>('/api/payments/config');
    if (cfg && typeof cfg === 'object') {
      setPayConfig(cfg);
    }
    if (!firebaseUser) return cfg || null;
    const data = await apiRequest<{
      wallet?: WalletData;
      ledger?: TokenLedgerItem[];
      paymentIntents?: PaymentIntentItem[];
      reservations?: ReservationItem[];
    }>('/api/wallet/me', { requireAuth: true });
    if (data?.wallet) {
      setWallet(data.wallet);
    }
    setLedger(Array.isArray(data?.ledger) ? data.ledger.filter(Boolean) : []);
    setPayments(Array.isArray(data?.paymentIntents) ? data.paymentIntents.filter(Boolean) : []);
    setReservations(Array.isArray(data?.reservations) ? data.reservations.filter(Boolean) : []);
    return cfg || null;
  }, [firebaseUser]);

  const handleReconcile = useCallback(
    async (silent = false) => {
      if (!firebaseUser) return;
      setReconciling(true);
      try {
        const res = await apiRequest<{
          ok?: boolean;
          wallet?: WalletData;
          results?: Array<{ paymentIntentId?: string; status?: string; credited?: boolean; details?: string }>;
        }>('/api/payments/reconcile', {
          method: 'POST',
          requireAuth: true,
          body: JSON.stringify({}),
        });
        if (res?.wallet) {
          setWallet(res.wallet);
        }
        const results = Array.isArray(res?.results) ? res.results.filter(Boolean) : [];
        const creditedAny = results.some((r) => Boolean(r?.credited));
        if (creditedAny) {
          sessionStorage.removeItem(`telltv_pending_checkout_${firebaseUser.uid}`);
          setFeedback({
            type: 'ok',
            text: 'Pago verificado con Recurrente. Se acreditó +1 token en tu cartera.',
          });
        } else if (!silent) {
          const msg =
            results[0]?.details ||
            'No hay pagos pendientes confirmados aún. Si acabas de pagar, espera unos segundos y vuelve a verificar.';
          setFeedback({ type: 'info', text: msg });
        }
        await loadWallet();
      } catch (err) {
        if (!silent) {
          setFeedback({
            type: 'err',
            text: err instanceof Error ? err.message : 'No se pudo consultar el estado en Recurrente.',
          });
        }
      } finally {
        setReconciling(false);
      }
    },
    [firebaseUser, loadWallet],
  );

  useEffect(() => {
    let mounted = true;
    void (async () => {
      try {
        const cfg = await loadWallet();
        if (!mounted || !firebaseUser) return;
        if (checkoutNotice === 'cancelled') {
          sessionStorage.removeItem(`telltv_pending_checkout_${firebaseUser.uid}`);
          setFeedback({
            type: 'info',
            text: 'El pago en Recurrente fue cancelado. No se realizó ningún cargo ni se acreditaron tokens.',
          });
          onClearCheckoutNotice?.();
        } else if (checkoutNotice === 'pending' && !autoReconciledRef.current) {
          autoReconciledRef.current = true;
          setFeedback({
            type: 'info',
            text: 'Regresaste de Recurrente. Verificando confirmación del pago en el servidor (los tokens solo se acreditan tras confirmación real)...',
          });
          if (cfg?.configured) {
            await handleReconcile(true);
          }
          onClearCheckoutNotice?.();
        }
      } catch (err) {
        if (mounted && isAdmin) {
          setFeedback({
            type: 'err',
            text: err instanceof Error ? err.message : 'No se pudo cargar tu cartera en este momento.',
          });
        }
      }
    })();
    return () => {
      mounted = false;
    };
  }, [checkoutNotice, firebaseUser, handleReconcile, isAdmin, loadWallet, onClearCheckoutNotice]);

  const handleBuyToken = async () => {
    if (!firebaseUser) {
      onRequireLogin();
      return;
    }
    if (busy) return;
    setBusy(true);
    setFeedback(null);

    const storageKey = `telltv_pending_checkout_${firebaseUser.uid}`;
    let checkoutCreated = false;
    try {
      let idempotencyKey = sessionStorage.getItem(storageKey);
      if (!idempotencyKey) {
        idempotencyKey = `buy_${firebaseUser.uid}_${crypto.randomUUID()}`;
        sessionStorage.setItem(storageKey, idempotencyKey);
      }

      const res = await apiRequest<{ paymentIntent?: PaymentIntentItem }>('/api/payments/create-checkout', {
        method: 'POST',
        requireAuth: true,
        body: JSON.stringify({ idempotencyKey }),
      });

      const pi = res?.paymentIntent;
      if (!pi || typeof pi !== 'object' || typeof pi.status !== 'string') {
        throw new Error(
          'Recurrente o el servidor devolvió una respuesta sin estado de pago válido. Intenta nuevamente.',
        );
      }
      checkoutCreated = true;

      if (pi.status === 'paid') {
        sessionStorage.removeItem(storageKey);
        setFeedback({
          type: 'ok',
          text: 'Este pago ya fue confirmado y acreditado en tu cartera.',
        });
        await loadWallet();
        return;
      }

      if (pi.status === 'failed' || pi.status === 'cancelled') {
        sessionStorage.removeItem(storageKey);
        throw new Error('La sesión de pago no pudo completarse en Recurrente. Intenta nuevamente.');
      }

      if (typeof pi.checkoutUrl === 'string' && pi.checkoutUrl.trim()) {
        window.location.assign(pi.checkoutUrl);
      } else {
        setFeedback({
          type: 'info',
          text: 'Checkout creado en Recurrente. Esperando confirmación del webhook o reconciliación.',
        });
        await loadWallet();
      }
    } catch (err) {
      if (!checkoutCreated) {
        sessionStorage.removeItem(storageKey);
      }
      setFeedback({
        type: 'err',
        text: err instanceof Error ? err.message : 'No se pudo iniciar el checkout en Recurrente.',
      });
    } finally {
      setBusy(false);
    }
  };

  if (!firebaseUser) {
    return (
      <div className="max-w-md mx-auto px-5 py-12 text-center space-y-4">
        <Coins className="w-10 h-10 text-red-500 mx-auto" />
        <h1 className="text-xl font-display font-bold text-white">Cartera de Tokens</h1>
        <p className="text-sm text-zinc-400">
          Inicia sesión para consultar tu saldo real calculado en el servidor, tus reservas y tus compras.
        </p>
        <button
          type="button"
          onClick={onRequireLogin}
          className="min-h-[46px] px-6 rounded-xl bg-red-600 text-white text-sm font-semibold"
        >
          Iniciar sesión
        </button>
      </div>
    );
  }

  const hasPendingPayments = payments.some((p) => p?.status === 'pending');

  return (
    <div className="max-w-2xl mx-auto px-4 py-5 pb-24 space-y-5">
      <div>
        <h1 className="text-2xl font-display font-bold text-white">Tokens y Pagos</h1>
        <p className="text-xs text-zinc-400">
          Precio oficial: US$7.00 por token · Turnos 1 min: 1 token (máx. 1 por ciclo) · Turnos 3 min: Gratis (0 tokens)
        </p>
      </div>

      {/* Balance & Recurrente Purchase Card */}
      <div className="rounded-2xl border border-zinc-800 bg-zinc-900/70 p-5 space-y-4">
        <div className="flex items-center justify-between gap-4">
          <div>
            <p className="text-xs text-zinc-400">Saldo actual disponible</p>
            <p className="text-4xl font-mono font-bold text-white tabular-nums mt-1">
              {wallet?.balance ?? 0} <span className="text-base font-sans text-zinc-400">tokens</span>
            </p>
          </div>
          <div className="text-right text-xs text-zinc-400 font-mono tabular-nums space-y-1">
            <p>Comprados: {wallet?.totalPurchased ?? 0}</p>
            <p>Usados: {wallet?.totalSpent ?? 0}</p>
            <p>Devueltos: {wallet?.totalRefunded ?? 0}</p>
          </div>
        </div>

        <div className="border-t border-zinc-800 pt-4 space-y-3">
          {isAdmin && (
            <>
              <div className="flex items-center justify-between text-xs">
                <span className="text-zinc-300 inline-flex items-center gap-1.5">
                  <CreditCard className="w-4 h-4 text-zinc-400" />
                  <span>Pasarela Recurrente · Visa / Mastercard (USD)</span>
                </span>
                <span className="font-mono font-semibold text-white">US$7.00 / token</span>
              </div>

              {payConfig && (!payConfig.configured || !payConfig.webhookConfigured) && (
                <div className="rounded-xl border border-amber-500/40 bg-amber-950/30 p-3 text-xs text-amber-200 space-y-1">
                  <p className="font-semibold flex items-center gap-1.5">
                    <AlertCircle className="w-4 h-4 shrink-0" />
                    <span>Pasarela Recurrente pendiente de configuración</span>
                  </p>
                  <p>
                    Falta configurar en <strong>Settings &gt; Secrets</strong>: {payConfig.missingEnvVars.join(', ')}. Los tokens solo se acreditan tras webhook Svix o verificación directa en servidor.
                  </p>
                </div>
              )}

              {payConfig && payConfig.configured && payConfig.webhookConfigured && (
                <p className="text-xs text-emerald-400 flex items-center gap-1.5">
                  <CheckCircle2 className="w-4 h-4" />
                  <span>Recurrente conectado ({payConfig.env}) · Webhook Svix y reconciliación activos</span>
                </p>
              )}
            </>
          )}

          {feedback && (
            <p
              className={`text-xs rounded-xl p-3 border ${
                feedback.type === 'ok'
                  ? 'text-emerald-200 bg-emerald-950/40 border-emerald-500/40'
                  : feedback.type === 'info'
                  ? 'text-amber-200 bg-amber-950/40 border-amber-500/40'
                  : 'text-red-300 bg-red-950/40 border-red-500/40'
              }`}
            >
              {feedback.text}
            </p>
          )}

          <div className="flex flex-col sm:flex-row gap-2">
            <button
              type="button"
              disabled={busy}
              onClick={() => void handleBuyToken()}
              className="flex-1 min-h-[48px] rounded-xl bg-red-600 hover:bg-red-500 text-white text-sm font-semibold disabled:opacity-50"
            >
              {busy ? 'Conectando con Recurrente...' : 'Comprar 1 token (US$7.00)'}
            </button>
            {(hasPendingPayments || payConfig?.configured) && (
              <button
                type="button"
                disabled={reconciling}
                onClick={() => void handleReconcile(false)}
                className="min-h-[48px] px-4 rounded-xl bg-zinc-800 hover:bg-zinc-700 text-xs font-semibold text-zinc-200 inline-flex items-center justify-center gap-1.5 disabled:opacity-50"
              >
                <RefreshCw className={`w-4 h-4 ${reconciling ? 'animate-spin' : ''}`} />
                <span>{reconciling ? 'Verificando...' : 'Verificar estado'}</span>
              </button>
            )}
          </div>
        </div>
      </div>

      {/* History Tabs */}
      <div className="grid grid-cols-3 gap-1 p-1 bg-zinc-900 rounded-xl border border-zinc-800">
        {[
          { id: 'movements', label: 'Movimientos' },
          { id: 'purchases', label: 'Pagos' },
          { id: 'reservations', label: 'Reservas' },
        ].map((t) => (
          <button
            key={t.id}
            type="button"
            onClick={() => setActiveTab(t.id as typeof activeTab)}
            className={`min-h-[40px] rounded-lg text-xs font-semibold ${
              activeTab === t.id ? 'bg-zinc-800 text-white' : 'text-zinc-400'
            }`}
          >
            {t.label}
          </button>
        ))}
      </div>

      {activeTab === 'movements' && (
        <div className="rounded-2xl border border-zinc-800 bg-zinc-900/50 divide-y divide-zinc-800/80">
          {ledger.length === 0 ? (
            <p className="p-6 text-center text-xs text-zinc-500">Sin movimientos registrados.</p>
          ) : (
            ledger.map((item) => (
              <div key={item.id} className="p-3.5 flex items-center justify-between gap-3">
                <div className="min-w-0">
                  <p className="text-xs font-semibold text-white truncate">{item.reason}</p>
                  <p className="text-[11px] text-zinc-400 font-mono">
                    {new Date(item.createdAt).toLocaleString()} · Saldo resultante: {item.balanceAfter}
                  </p>
                </div>
                <span
                  className={`font-mono text-sm font-bold tabular-nums ${
                    item.delta > 0 ? 'text-emerald-400' : 'text-red-400'
                  }`}
                >
                  {item.delta > 0 ? `+${item.delta}` : item.delta}
                </span>
              </div>
            ))
          )}
        </div>
      )}

      {activeTab === 'purchases' && (
        <div className="rounded-2xl border border-zinc-800 bg-zinc-900/50 divide-y divide-zinc-800/80">
          {payments.length === 0 ? (
            <div className="p-6 text-center text-xs text-zinc-500 space-y-1">
              <Receipt className="w-5 h-5 mx-auto text-zinc-600" />
              <p>Aún no has iniciado pagos en Recurrente.</p>
            </div>
          ) : (
            payments.map((p) => (
              <div key={p.id} className="p-3.5 flex items-center justify-between gap-3 text-xs">
                <div className="min-w-0">
                  <p className="font-semibold text-white">
                    {p.quantity} Token · US${p.amountUsd.toFixed(2)}
                  </p>
                  <p className="text-zinc-400 font-mono truncate">{p.recurrenteCheckoutId || p.id}</p>
                </div>
                <div className="flex items-center gap-2 shrink-0">
                  {p.status === 'pending' && p.checkoutUrl && (
                    <a
                      href={p.checkoutUrl}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="px-2.5 py-1 rounded-lg bg-red-600 hover:bg-red-500 text-white font-semibold"
                    >
                      Abrir checkout
                    </a>
                  )}
                  <span className="font-mono text-zinc-200">{p?.status || 'pendiente'}</span>
                </div>
              </div>
            ))
          )}
        </div>
      )}

      {activeTab === 'reservations' && (
        <div className="rounded-2xl border border-zinc-800 bg-zinc-900/50 divide-y divide-zinc-800/80">
          {reservations.length === 0 ? (
            <div className="p-6 text-center text-xs text-zinc-500 space-y-1">
              <History className="w-5 h-5 mx-auto text-zinc-600" />
              <p>No tienes historial de reservas aún.</p>
            </div>
          ) : (
            reservations.map((r) => (
              <div key={r.reservationId} className="p-3.5 flex items-center justify-between gap-3 text-xs">
                <div>
                  <p className="font-semibold text-white">
                    Turno #{r.segmentNumber} · {r.cycleId}
                  </p>
                  <p className="text-zinc-400">
                    {r.segmentType === 'paid' ? '1 min (1 token)' : '3 min (Gratis · 0 tokens)'} ·{' '}
                    {r.videoTitle || 'Sin video adjunto'}
                  </p>
                </div>
                <span className="font-mono text-zinc-300">{r?.status || '—'}</span>
              </div>
            ))
          )}
        </div>
      )}
    </div>
  );
}
