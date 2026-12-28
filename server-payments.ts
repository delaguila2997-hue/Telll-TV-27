import crypto from 'node:crypto';
import { Webhook } from 'svix';
import type { PaymentEnvironment, PaymentIntentRecord, TellTvDb } from './server-db.ts';

export const TOKEN_PRICE_USD = 7;
export const TOKEN_PRICE_CENTS = TOKEN_PRICE_USD * 100;

export function signSvixPayload(
  rawBody: string | Buffer,
  webhookSecret: string,
  svixId = `msg_${crypto.randomUUID()}`,
  timestampDate = new Date(),
): {
  'svix-id': string;
  'svix-timestamp': string;
  'svix-signature': string;
} {
  const wh = new Webhook(webhookSecret.trim());
  const signature = wh.sign(svixId, timestampDate, rawBody);
  return {
    'svix-id': svixId,
    'svix-timestamp': String(Math.floor(timestampDate.getTime() / 1000)),
    'svix-signature': signature,
  };
}

export interface VerifiedRecurrenteEvent {
  eventId: string;
  svixId: string;
  eventType: string;
  checkoutId: string;
  paymentIntentId: string;
  uid: string;
  amountInCents: number;
  currency: string;
  status: string;
  isSuccessEvent: boolean;
  isFailureEvent: boolean;
}

export function verifySvixSignature(
  rawBody: Buffer | string,
  headers: Record<string, string | string[] | undefined>,
  webhookSecret: string,
): Record<string, unknown> {
  const svixId = String(headers['svix-id'] || '').trim();
  const svixTimestamp = String(headers['svix-timestamp'] || '').trim();
  const svixSignature = String(headers['svix-signature'] || '').trim();
  const cleanSecret = String(webhookSecret || '').trim();

  if (!svixId || !svixTimestamp || !svixSignature) {
    throw new Error('Cabeceras Svix faltantes (svix-id, svix-timestamp, svix-signature).');
  }
  if (!cleanSecret) {
    throw new Error('RECURRENTE_WEBHOOK_SECRET vacío.');
  }

  const payloadString = Buffer.isBuffer(rawBody) ? rawBody.toString('utf8') : String(rawBody || '');
  const wh = new Webhook(cleanSecret);
  wh.verify(payloadString, {
    'svix-id': svixId,
    'svix-timestamp': svixTimestamp,
    'svix-signature': svixSignature,
  });

  const parsed = JSON.parse(payloadString) as unknown;
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('Payload Svix inválido.');
  }
  return parsed as Record<string, unknown>;
}

function asObject(val: unknown): Record<string, unknown> | null {
  return val && typeof val === 'object' && !Array.isArray(val) ? (val as Record<string, unknown>) : null;
}

export function parseRecurrenteWebhookEvent(
  payload: Record<string, unknown>,
  svixId: string,
): VerifiedRecurrenteEvent {
  const safePayload = asObject(payload) || {};
  const rawData = asObject(safePayload.data);
  const dataObj = asObject(rawData?.object) || rawData;
  const eventType = String(safePayload.event_type || safePayload.type || '').trim();

  const checkoutObj =
    asObject(safePayload.checkout) ||
    asObject(dataObj?.checkout) ||
    (eventType.startsWith('checkout.') && dataObj ? dataObj : null);
  const intentObj =
    asObject(safePayload.payment_intent) ||
    asObject(dataObj?.payment_intent) ||
    (eventType.includes('intent') && dataObj ? dataObj : null);

  const rootMeta = asObject(safePayload.metadata) || {};
  const dataMeta = asObject(dataObj?.metadata) || {};
  const checkoutMeta = asObject(checkoutObj?.metadata) || {};
  const intentMeta = asObject(intentObj?.metadata) || {};

  const metadata = { ...intentMeta, ...checkoutMeta, ...dataMeta, ...rootMeta };

  const entityId = String(dataObj?.id || safePayload.id || '').trim();
  const eventId = entityId ? `${eventType || 'event'}:${entityId}` : `svix:${svixId}`;

  const checkoutId = String(
    checkoutObj?.id ||
      safePayload.checkout_id ||
      dataObj?.checkout_id ||
      intentObj?.checkout_id ||
      metadata.checkoutId ||
      metadata.checkout_id ||
      (eventType.startsWith('checkout.') ? String(dataObj?.id || '') : '') ||
      '',
  ).trim();

  const paymentIntentId = String(
    metadata.paymentIntentId ||
      metadata.payment_intent_id ||
      (intentObj?.id && String(intentObj.id).startsWith('pay_') ? intentObj.id : '') ||
      '',
  ).trim();
  const uid = String(metadata.uid || metadata.userId || '').trim();

  const checkoutItems = Array.isArray(checkoutObj?.items)
    ? checkoutObj.items
    : Array.isArray(dataObj?.items)
    ? dataObj.items
    : [];
  let itemsTotalCents = 0;
  let firstItemCurrency = '';
  for (const rawItem of checkoutItems) {
    const item = asObject(rawItem);
    if (!item) continue;
    if (!firstItemCurrency && item.currency) {
      firstItemCurrency = String(item.currency);
    }
    const unitCents = Number(item.amount_in_cents || 0);
    const qty = Math.max(1, Number(item.quantity || 1));
    if (Number.isFinite(unitCents) && unitCents > 0) {
      itemsTotalCents += unitCents * qty;
    }
  }

  const amountInCents = Number(
    safePayload.amount_in_cents ??
      dataObj?.amount_in_cents ??
      dataObj?.total_in_cents ??
      checkoutObj?.amount_in_cents ??
      checkoutObj?.total_in_cents ??
      intentObj?.amount_in_cents ??
      (itemsTotalCents > 0 ? itemsTotalCents : 0),
  );
  const currency = String(
    safePayload.currency ??
      dataObj?.currency ??
      checkoutObj?.currency ??
      intentObj?.currency ??
      firstItemCurrency ??
      '',
  )
    .trim()
    .toUpperCase();

  const rawStatus = String(
    safePayload.status ??
      dataObj?.status ??
      checkoutObj?.status ??
      intentObj?.status ??
      '',
  )
    .trim()
    .toLowerCase();

  const isSuccessEvent =
    eventType === 'intent.succeeded' ||
    eventType === 'payment_intent.succeeded' ||
    eventType === 'checkout.completed' ||
    eventType === 'checkout.paid' ||
    eventType === 'payment.succeeded' ||
    (eventType === '' && (rawStatus === 'paid' || rawStatus === 'succeeded'));

  const isFailureEvent =
    eventType === 'intent.failed' ||
    eventType === 'intent.cancelled' ||
    eventType === 'payment_intent.failed' ||
    eventType === 'payment_intent.cancelled' ||
    eventType === 'checkout.failed' ||
    eventType === 'checkout.cancelled' ||
    eventType === 'checkout.expired' ||
    eventType === 'payment.failed' ||
    rawStatus === 'failed' ||
    rawStatus === 'cancelled' ||
    rawStatus === 'expired';

  return {
    eventId,
    svixId,
    eventType,
    checkoutId,
    paymentIntentId,
    uid,
    amountInCents: Number.isFinite(amountInCents) ? amountInCents : 0,
    currency,
    status: rawStatus || (isSuccessEvent ? 'succeeded' : isFailureEvent ? 'failed' : 'unknown'),
    isSuccessEvent,
    isFailureEvent,
  };
}

export interface CreditResult {
  duplicate: boolean;
  credited: boolean;
  ignored?: boolean;
  reason?: string;
  balance?: number;
  paymentIntent?: PaymentIntentRecord | null;
}

export function creditPaymentAtomically(
  db: TellTvDb,
  params: {
    eventId?: string;
    svixId?: string;
    eventType: string;
    checkoutId?: string;
    paymentIntentId?: string;
    uid?: string;
    amountInCents: number;
    currency: string;
    sourceLabel: string;
    env?: PaymentEnvironment;
  },
): CreditResult {
  const activeEnv: PaymentEnvironment = params.env || db.activeEnv;

  return db.transaction(() => {
    if (params.svixId && db.hasWebhookEvent(`svix:${params.svixId}`)) {
      return { duplicate: true, credited: false, reason: 'Evento Svix ya procesado.' };
    }
    if (params.eventId && db.hasWebhookEvent(params.eventId)) {
      return { duplicate: true, credited: false, reason: 'Evento de pago ya procesado.' };
    }

    const intent = db.findPaymentIntent(params.paymentIntentId, params.checkoutId);

    if (params.svixId) {
      db.recordWebhookEvent(`svix:${params.svixId}`, params.eventType, intent?.id || params.checkoutId || '');
    }
    if (params.eventId) {
      db.recordWebhookEvent(params.eventId, params.eventType, intent?.id || params.checkoutId || '');
    }

    if (intent && intent.env && intent.env !== activeEnv) {
      return {
        duplicate: false,
        credited: false,
        ignored: true,
        reason: `Entorno incompatible: el intento pertenece a ${intent.env} y el servidor opera en ${activeEnv}.`,
      };
    }

    if (params.amountInCents !== TOKEN_PRICE_CENTS || params.currency.toUpperCase() !== 'USD') {
      return {
        duplicate: false,
        credited: false,
        ignored: true,
        reason: `Monto o moneda inválidos (${params.amountInCents} ${params.currency}). Se requiere ${TOKEN_PRICE_CENTS} USD.`,
      };
    }

    if (intent && params.uid && intent.uid !== params.uid) {
      return {
        duplicate: false,
        credited: false,
        ignored: true,
        reason: 'El usuario del evento no coincide con el propietario del checkout.',
      };
    }

    const targetUid = intent?.uid || params.uid || '';
    if (!targetUid) {
      return {
        duplicate: false,
        credited: false,
        ignored: true,
        reason: 'No se encontró usuario asociado al pago.',
      };
    }

    if (intent && intent.status === 'paid') {
      return { duplicate: true, credited: false, paymentIntent: intent };
    }

    const referenceId = intent?.id || params.checkoutId || params.eventId || '';
    if (referenceId && db.hasLedgerReference(referenceId, 'purchase')) {
      return { duplicate: true, credited: false, paymentIntent: intent };
    }

    const nowIso = new Date().toISOString();
    let updatedIntent = intent;
    if (updatedIntent) {
      updatedIntent = {
        ...updatedIntent,
        status: 'paid',
        recurrenteCheckoutId: updatedIntent.recurrenteCheckoutId || params.checkoutId || '',
        env: activeEnv,
        updatedAt: nowIso,
      };
      db.upsertPaymentIntent(updatedIntent);
    }

    const wallet = db.getOrCreateWallet(targetUid, activeEnv);
    wallet.balance += 1;
    if (activeEnv === 'live') {
      wallet.liveBalance = wallet.balance;
    } else {
      wallet.sandboxBalance = wallet.balance;
    }
    wallet.totalPurchased += 1;
    wallet.updatedAt = nowIso;
    db.saveWallet(wallet, activeEnv);

    const purchaseLedgerId = referenceId
      ? `led_purchase_${referenceId.replace(/[^a-zA-Z0-9_-]/g, '_')}`
      : `led_${crypto.randomUUID()}`;

    db.insertLedger({
      id: purchaseLedgerId,
      uid: targetUid,
      type: 'purchase',
      delta: 1,
      balanceAfter: wallet.balance,
      referenceId: referenceId || purchaseLedgerId,
      reason: `${params.sourceLabel} [${activeEnv}] (US$7.00)`,
      actorUid: activeEnv === 'sandbox' ? 'system:recurrente-sandbox' : 'system:recurrente',
      env: activeEnv,
      createdAt: nowIso,
    });

    db.appendActivityLog(
      activeEnv === 'sandbox' ? 'system:recurrente-sandbox' : 'system:recurrente',
      'recurrente@webhook',
      'token_credited',
      'wallet',
      targetUid,
      `Acreditado +1 token [${activeEnv}] por pago verificado (${params.checkoutId || referenceId})`,
    );

    return {
      duplicate: false,
      credited: true,
      balance: wallet.balance,
      paymentIntent: updatedIntent,
    };
  });
}

export function markPaymentFailedAtomically(
  db: TellTvDb,
  params: {
    eventId?: string;
    svixId?: string;
    eventType: string;
    checkoutId?: string;
    paymentIntentId?: string;
    newStatus: 'failed' | 'cancelled';
    env?: PaymentEnvironment;
  },
): void {
  const activeEnv: PaymentEnvironment = params.env || db.activeEnv;
  db.transaction(() => {
    const intent = db.findPaymentIntent(params.paymentIntentId, params.checkoutId);
    if (params.svixId) {
      db.recordWebhookEvent(`svix:${params.svixId}`, params.eventType, intent?.id || params.checkoutId || '');
    }
    if (params.eventId) {
      db.recordWebhookEvent(params.eventId, params.eventType, intent?.id || params.checkoutId || '');
    }
    if (intent && intent.status !== 'paid' && (!intent.env || intent.env === activeEnv)) {
      db.upsertPaymentIntent({
        ...intent,
        status: params.newStatus,
        env: activeEnv,
        updatedAt: new Date().toISOString(),
      });
    }
  });
}

export async function reconcileCheckoutFromRecurrenteApi(
  db: TellTvDb,
  intent: PaymentIntentRecord,
  publicKey: string,
  secretKey: string,
): Promise<{
  status: 'paid' | 'pending' | 'failed' | 'cancelled';
  credited: boolean;
  balance?: number;
  details: string;
}> {
  if (!intent) {
    return {
      status: 'pending',
      credited: false,
      details: 'Intento de pago no encontrado.',
    };
  }
  const intentEnv: PaymentEnvironment = intent.env || db.activeEnv;
  if (intentEnv !== db.activeEnv) {
    return {
      status: 'pending',
      credited: false,
      details: `Intento de pago de entorno ${intentEnv} ignorado mientras el servidor opera en ${db.activeEnv}.`,
    };
  }
  if (intent.status === 'paid') {
    const w = db.getOrCreateWallet(intent.uid, intentEnv);
    return {
      status: 'paid',
      credited: false,
      balance: w.balance,
      details: 'Pago ya confirmado previamente.',
    };
  }
  if (!intent.recurrenteCheckoutId) {
    return {
      status: intent.status === 'creating' ? 'pending' : intent.status,
      credited: false,
      details: 'Checkout aún sin identificador en Recurrente.',
    };
  }

  const resp = await fetch(
    `https://app.recurrente.com/api/checkouts/${encodeURIComponent(intent.recurrenteCheckoutId)}`,
    {
      method: 'GET',
      headers: {
        'Content-Type': 'application/json',
        'X-PUBLIC-KEY': publicKey,
        'X-SECRET-KEY': secretKey,
      },
      signal: AbortSignal.timeout(15000),
    },
  );

  const rawText = await resp.text().catch(() => '');
  if (!resp.ok) {
    throw new Error(`Recurrente devolvió HTTP ${resp.status}: ${rawText.slice(0, 160)}`);
  }

  let parsedRaw: unknown = null;
  try {
    parsedRaw = rawText ? JSON.parse(rawText) : null;
  } catch {
    throw new Error('Recurrente devolvió una respuesta no válida al consultar el checkout.');
  }

  const data = asObject(parsedRaw);
  if (!data) {
    throw new Error('Recurrente devolvió un objeto vacío al consultar el checkout.');
  }

  const paymentIntentObj = asObject(data.payment_intent);
  const statusNorm = String(data.status ?? paymentIntentObj?.status ?? '').trim().toLowerCase();
  const isPaid =
    data.paid === true ||
    statusNorm === 'paid' ||
    statusNorm === 'succeeded' ||
    statusNorm === 'completed';
  const isFailed =
    statusNorm === 'failed' || statusNorm === 'cancelled' || statusNorm === 'expired';

  if (isFailed) {
    markPaymentFailedAtomically(db, {
      eventType: `reconcile.${statusNorm}`,
      checkoutId: intent.recurrenteCheckoutId,
      paymentIntentId: intent.id,
      newStatus: statusNorm === 'cancelled' ? 'cancelled' : 'failed',
      env: intentEnv,
    });
    return {
      status: statusNorm === 'cancelled' ? 'cancelled' : 'failed',
      credited: false,
      details: `El checkout fue reportado como ${statusNorm} por Recurrente.`,
    };
  }

  if (!isPaid) {
    return {
      status: 'pending',
      credited: false,
      details: `Recurrente reporta estado actual: ${statusNorm || 'pendiente'}.`,
    };
  }

  const itemsList = Array.isArray(data.items) ? data.items : [];
  const firstItem = asObject(itemsList[0]);
  const amountInCents = Number(
    data.amount_in_cents ??
      paymentIntentObj?.amount_in_cents ??
      (firstItem ? Number(firstItem.amount_in_cents || 0) * Math.max(1, Number(firstItem.quantity || 1)) : TOKEN_PRICE_CENTS),
  );
  const currency = String(
    data.currency ?? paymentIntentObj?.currency ?? firstItem?.currency ?? 'USD',
  ).toUpperCase();

  const creditRes = creditPaymentAtomically(db, {
    eventId: `reconcile:${intent.recurrenteCheckoutId}`,
    eventType: 'reconcile.checkout.paid',
    checkoutId: intent.recurrenteCheckoutId,
    paymentIntentId: intent.id,
    uid: intent.uid,
    amountInCents,
    currency,
    sourceLabel: 'Compra reconciliada directamente con API de Recurrente',
    env: intentEnv,
  });

  if (creditRes.ignored) {
    throw new Error(creditRes.reason || 'El pago no coincide con US$7.00 USD.');
  }

  return {
    status: 'paid',
    credited: creditRes.credited,
    balance: creditRes.balance,
    details: creditRes.credited
      ? 'Pago verificado directamente con Recurrente y token acreditado.'
      : 'Pago verificado y acreditado previamente.',
  };
}
