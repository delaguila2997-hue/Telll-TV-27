"use strict";
var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod };
};
Object.defineProperty(exports, "__esModule", { value: true });
exports.cleanupPendingAccountDeletions = exports.deleteUserAccountSecure = exports.cleanupBroadcastedVideos = exports.moderateAndScheduleVideo = exports.cancelReservation = exports.createReservation = exports.reconcileRecurrentePayment = exports.recurrenteWebhook = exports.createRecurrenteCheckout = exports.healthCheck = void 0;
const node_crypto_1 = __importDefault(require("node:crypto"));
const app_1 = require("firebase-admin/app");
const app_check_1 = require("firebase-admin/app-check");
const auth_1 = require("firebase-admin/auth");
const firestore_1 = require("firebase-admin/firestore");
const storage_1 = require("firebase-admin/storage");
const https_1 = require("firebase-functions/v2/https");
const scheduler_1 = require("firebase-functions/v2/scheduler");
const params_1 = require("firebase-functions/params");
const options_1 = require("firebase-functions/v2/options");
const genai_1 = require("@google/genai");
const svix_1 = require("svix");
if (!(0, app_1.getApps)().length) {
    (0, app_1.initializeApp)({
        storageBucket: 'telltv-138e6.firebasestorage.app',
    });
}
(0, options_1.setGlobalOptions)({ region: 'us-central1', maxInstances: 20 });
// Server-only secrets stored in Google Cloud Secret Manager (`firebase functions:secrets:set ...`)
const RECURRENTE_PUBLIC_KEY = (0, params_1.defineSecret)('RECURRENTE_PUBLIC_KEY');
const RECURRENTE_SECRET_KEY = (0, params_1.defineSecret)('RECURRENTE_SECRET_KEY');
const RECURRENTE_WEBHOOK_SECRET = (0, params_1.defineSecret)('RECURRENTE_WEBHOOK_SECRET');
const GEMINI_API_KEY = (0, params_1.defineSecret)('GEMINI_API_KEY');
const APP_URL_PARAM = (0, params_1.defineString)('APP_URL', { default: 'https://telltv-138e6.web.app' });
const APP_CHECK_REQUIRED_PARAM = (0, params_1.defineString)('FIREBASE_APP_CHECK_REQUIRED', { default: 'false' });
// Split-brain prevention & Sandbox/Live separation
// While Express + SQLite is the active SSOT, keep FUNCTIONS_AUTHORITATIVE_MODE='disabled_express_active'
const FUNCTIONS_AUTHORITATIVE_MODE = (0, params_1.defineString)('FUNCTIONS_AUTHORITATIVE_MODE', {
    default: 'disabled_express_active',
});
const RECURRENTE_ENV_PARAM = (0, params_1.defineString)('RECURRENTE_ENV', { default: 'sandbox' });
const TOKEN_PRICE_USD = 7;
const TOKEN_PRICE_CENTS = 700;
const AUTHORIZED_CREATOR_EMAIL = 'delaguila2997@gmail.com';
const MAX_VIDEO_BYTES = 250 * 1024 * 1024;
const MAX_DELETION_ATTEMPTS = 8;
// Guatemala UTC-6 broadcast schedule constants (matching src/shared/schedule.ts)
const GT_OFFSET_MS = -6 * 60 * 60 * 1000;
const CYCLE_START_MINUTE_OF_DAY = 12 * 60 + 5; // 12:05 PM GT
const BLOCK_DURATION_MS = 4 * 60 * 1000; // 4 minutes per block (1 min paid + 3 min free)
const PAID_DURATION_MS = 60 * 1000;
const FREE_DURATION_MS = 3 * 60 * 1000;
const TOTAL_DAILY_SEGMENTS = 716;
function activeEnv() {
    return RECURRENTE_ENV_PARAM.value().trim().toLowerCase() === 'live' ? 'live' : 'sandbox';
}
function isFunctionsAuthoritative() {
    return FUNCTIONS_AUTHORITATIVE_MODE.value().trim() === 'firestore_authoritative';
}
function assertAuthoritativeOrReject(res) {
    if (isFunctionsAuthoritative()) {
        return true;
    }
    res.status(409).json({
        ok: false,
        code: 'BACKEND_EXPRESS_AUTHORITATIVE',
        error: 'Operación rechazada en Cloud Functions: Express + SQLite es la única fuente de verdad activa (FUNCTIONS_AUTHORITATIVE_MODE=disabled_express_active) para evitar doble contabilidad.',
    });
    return false;
}
function computeBackoffDelayMs(attemptNumber) {
    const clamped = Math.max(1, attemptNumber);
    return Math.min(30 * 60 * 1000, 15_000 * Math.pow(2, clamped - 1));
}
function formatUtcDateYmd(date) {
    const y = date.getUTCFullYear();
    const m = String(date.getUTCMonth() + 1).padStart(2, '0');
    const d = String(date.getUTCDate()).padStart(2, '0');
    return `${y}-${m}-${d}`;
}
function cycleStartEpochMs(cycleId) {
    const [y, m, d] = cycleId.split('-').map(Number);
    const utcMidnightGt = Date.UTC(y, m - 1, d, 0, 0, 0, 0) - GT_OFFSET_MS;
    return utcMidnightGt + CYCLE_START_MINUTE_OF_DAY * 60 * 1000;
}
function buildSlotDefinition(cycleId, segmentNumber) {
    const blockNumber = Math.ceil(segmentNumber / 2);
    const slotInBlock = segmentNumber % 2 === 1 ? 1 : 2;
    const segmentType = slotInBlock === 1 ? 'paid' : 'free';
    const durationSeconds = segmentType === 'paid' ? 60 : 180;
    const cycleStart = cycleStartEpochMs(cycleId);
    const blockStart = cycleStart + (blockNumber - 1) * BLOCK_DURATION_MS;
    const startEpochMs = slotInBlock === 1 ? blockStart : blockStart + PAID_DURATION_MS;
    const endEpochMs = slotInBlock === 1 ? blockStart + PAID_DURATION_MS : blockStart + PAID_DURATION_MS + FREE_DURATION_MS;
    return {
        cycleId,
        blockNumber,
        segmentNumber,
        slotInBlock,
        segmentType,
        durationSeconds,
        startEpochMs,
        endEpochMs,
    };
}
function getCurrentCycleId(nowMs = Date.now()) {
    const gtNow = new Date(nowMs + GT_OFFSET_MS);
    const minuteOfDay = gtNow.getUTCHours() * 60 + gtNow.getUTCMinutes();
    const baseDate = new Date(Date.UTC(gtNow.getUTCFullYear(), gtNow.getUTCMonth(), gtNow.getUTCDate()));
    if (minuteOfDay < CYCLE_START_MINUTE_OF_DAY) {
        baseDate.setUTCDate(baseDate.getUTCDate() - 1);
    }
    return formatUtcDateYmd(baseDate);
}
const db = (0, firestore_1.getFirestore)();
async function checkFirestoreRateLimit(bucketKey, maxRequests, windowMs) {
    const safeId = bucketKey.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 120);
    const ref = db.collection('rate_limits').doc(safeId);
    const nowMs = Date.now();
    return db.runTransaction(async (tx) => {
        const snap = await tx.get(ref);
        const data = snap.exists ? snap.data() : undefined;
        if (!data || !data.resetAtMs || data.resetAtMs <= nowMs) {
            tx.set(ref, { count: 1, resetAtMs: nowMs + windowMs, updatedAt: firestore_1.FieldValue.serverTimestamp() });
            return true;
        }
        const count = Number(data.count || 0);
        if (count >= maxRequests) {
            return false;
        }
        tx.set(ref, { count: count + 1, resetAtMs: data.resetAtMs, updatedAt: firestore_1.FieldValue.serverTimestamp() });
        return true;
    });
}
async function verifyAuthAndAppCheck(req) {
    const authHeader = String(req.headers.authorization || '');
    if (!authHeader.startsWith('Bearer ')) {
        throw new Error('Autenticación Firebase requerida.');
    }
    const idToken = authHeader.slice(7).trim();
    if (!idToken) {
        throw new Error('Token de sesión vacío.');
    }
    const decoded = await (0, auth_1.getAuth)().verifyIdToken(idToken, true);
    const appCheckToken = String(req.headers['x-firebase-appcheck'] || '').trim();
    const requireAppCheck = APP_CHECK_REQUIRED_PARAM.value() === 'true';
    if (appCheckToken) {
        await (0, app_check_1.getAppCheck)().verifyToken(appCheckToken);
    }
    else if (requireAppCheck) {
        throw new Error('Token de Firebase App Check requerido.');
    }
    return decoded;
}
function setCorsHeaders(req, res) {
    const origin = String(req.headers.origin || '*');
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, DELETE, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization, X-Firebase-AppCheck');
}
function getStringProp(obj, key) {
    const v = obj?.[key];
    return typeof v === 'string' ? v.trim() : v !== undefined && v !== null ? String(v).trim() : '';
}
function asObject(val) {
    return val && typeof val === 'object' && !Array.isArray(val)
        ? val
        : undefined;
}
async function deleteStorageWithVerificationAndQueue(params) {
    const nowMs = Date.now();
    const attemptNumber = (params.previousAttempts || 0) + 1;
    const queueId = params.existingQueueId ||
        `vdq_${node_crypto_1.default.createHash('sha1').update(`${params.videoId}:${params.storagePath}`).digest('hex').slice(0, 20)}`;
    const queueRef = db.collection('video_deletion_queue').doc(queueId);
    try {
        if (params.storagePath) {
            const fileRef = (0, storage_1.getStorage)().bucket().file(params.storagePath);
            await fileRef.delete({ ignoreNotFound: true });
            const [stillExists] = await fileRef.exists();
            if (stillExists) {
                throw new Error(`Verificación post-eliminación fallida: ${params.storagePath} aún existe en Storage.`);
            }
        }
        await queueRef.set({
            id: queueId,
            videoId: params.videoId,
            reservationId: params.reservationId || null,
            ownerId: params.ownerId || null,
            storagePath: params.storagePath,
            mediaUrl: params.mediaUrl || null,
            reason: params.reason,
            status: 'verified_deleted',
            attempts: attemptNumber,
            maxAttempts: MAX_DELETION_ATTEMPTS,
            nextRetryAtMs: nowMs,
            lastError: null,
            verifiedDeletedAtMs: nowMs,
            updatedAt: firestore_1.FieldValue.serverTimestamp(),
        }, { merge: true });
        await db.collection('video_deletion_logs').add({
            queueId,
            videoId: params.videoId,
            storagePath: params.storagePath,
            reason: params.reason,
            attemptNumber,
            outcome: 'deleted_verified',
            createdAtMs: nowMs,
            createdAt: firestore_1.FieldValue.serverTimestamp(),
        });
        return { verifiedDeleted: true, queueId };
    }
    catch (err) {
        const errMsg = err instanceof Error ? err.message : 'Error eliminando objeto en Storage.';
        const permanent = attemptNumber >= MAX_DELETION_ATTEMPTS;
        const nextRetryAtMs = permanent ? nowMs : nowMs + computeBackoffDelayMs(attemptNumber);
        await queueRef.set({
            id: queueId,
            videoId: params.videoId,
            reservationId: params.reservationId || null,
            ownerId: params.ownerId || null,
            storagePath: params.storagePath,
            mediaUrl: params.mediaUrl || null,
            reason: params.reason,
            status: permanent ? 'failed_permanent' : 'retrying',
            attempts: attemptNumber,
            maxAttempts: MAX_DELETION_ATTEMPTS,
            nextRetryAtMs,
            lastError: errMsg.slice(0, 400),
            updatedAt: firestore_1.FieldValue.serverTimestamp(),
        }, { merge: true });
        await db.collection('video_deletion_logs').add({
            queueId,
            videoId: params.videoId,
            storagePath: params.storagePath,
            reason: params.reason,
            attemptNumber,
            outcome: permanent ? 'failed_permanent' : 'retry_scheduled',
            errorMessage: errMsg.slice(0, 400),
            createdAtMs: nowMs,
            createdAt: firestore_1.FieldValue.serverTimestamp(),
        });
        return { verifiedDeleted: false, queueId, error: errMsg };
    }
}
// --- 1. Health & Firebase/App Check Connectivity Check ---
exports.healthCheck = (0, https_1.onRequest)({ secrets: [RECURRENTE_PUBLIC_KEY, RECURRENTE_SECRET_KEY, RECURRENTE_WEBHOOK_SECRET, GEMINI_API_KEY] }, async (req, res) => {
    setCorsHeaders(req, res);
    if (req.method === 'OPTIONS') {
        res.status(204).send('');
        return;
    }
    let firestoreOk = false;
    try {
        await db.doc('test/connection').get();
        firestoreOk = true;
    }
    catch {
        firestoreOk = false;
    }
    let appCheckTokenValid = false;
    const acHeader = String(req.headers['x-firebase-appcheck'] || '').trim();
    if (acHeader) {
        try {
            await (0, app_check_1.getAppCheck)().verifyToken(acHeader);
            appCheckTokenValid = true;
        }
        catch {
            appCheckTokenValid = false;
        }
    }
    res.json({
        ok: true,
        projectId: 'telltv-138e6',
        storageBucket: 'telltv-138e6.firebasestorage.app',
        functionsAuthoritativeMode: FUNCTIONS_AUTHORITATIVE_MODE.value(),
        activeSourceOfTruth: isFunctionsAuthoritative() ? 'cloud_functions_firestore' : 'express_sqlite',
        recurrenteEnv: activeEnv(),
        firestoreOk,
        appCheckRequired: APP_CHECK_REQUIRED_PARAM.value() === 'true',
        appCheckTokenValid,
        recurrenteConfigured: Boolean(RECURRENTE_PUBLIC_KEY.value() &&
            RECURRENTE_SECRET_KEY.value() &&
            RECURRENTE_WEBHOOK_SECRET.value()),
        geminiConfigured: Boolean(GEMINI_API_KEY.value()),
        serverTimeMs: Date.now(),
    });
});
// --- 2. Recurrente Checkout Creation (Server-Authoritative US$7.00, Env-Isolated) ---
exports.createRecurrenteCheckout = (0, https_1.onRequest)({ secrets: [RECURRENTE_PUBLIC_KEY, RECURRENTE_SECRET_KEY] }, async (req, res) => {
    setCorsHeaders(req, res);
    if (req.method === 'OPTIONS') {
        res.status(204).send('');
        return;
    }
    if (req.method !== 'POST') {
        res.status(405).json({ error: 'Método no permitido.' });
        return;
    }
    if (!assertAuthoritativeOrReject(res))
        return;
    let user;
    try {
        user = await verifyAuthAndAppCheck(req);
    }
    catch (err) {
        res.status(401).json({ error: err instanceof Error ? err.message : 'No autorizado.' });
        return;
    }
    const withinMinuteLimit = await checkFirestoreRateLimit(`checkout_min_${user.uid}`, 6, 60_000);
    const withinDailyLimit = await checkFirestoreRateLimit(`checkout_day_${user.uid}`, 20, 24 * 60 * 60 * 1000);
    if (!withinMinuteLimit || !withinDailyLimit) {
        res.status(429).json({ error: 'Límite de solicitudes de pago alcanzado. Intenta más tarde.' });
        return;
    }
    const publicKey = RECURRENTE_PUBLIC_KEY.value().trim();
    const secretKey = RECURRENTE_SECRET_KEY.value().trim();
    if (!publicKey || !secretKey) {
        res.status(503).json({
            code: 'RECURRENTE_NOT_CONFIGURED',
            error: 'Falta configurar RECURRENTE_PUBLIC_KEY y RECURRENTE_SECRET_KEY en Firebase Secrets.',
        });
        return;
    }
    const env = activeEnv();
    const body = asObject(req.body) || {};
    const rawIdem = getStringProp(body, 'idempotencyKey') || node_crypto_1.default.randomUUID();
    const cleanIdem = rawIdem.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 100);
    const intentDocId = `pay_${env}_${user.uid}_${cleanIdem}`;
    const intentRef = db.collection('payment_intents').doc(intentDocId);
    try {
        const lockState = await db.runTransaction(async (tx) => {
            const snap = await tx.get(intentRef);
            if (snap.exists) {
                const existing = snap.data();
                const status = String(existing.status || '');
                const updatedAtMs = existing.updatedAt instanceof firestore_1.Timestamp ? existing.updatedAt.toMillis() : 0;
                if (status === 'creating' && Date.now() - updatedAtMs < 30_000) {
                    return { conflict: true, data: existing };
                }
                if ((status === 'pending' && existing.checkoutUrl) || status === 'paid') {
                    return { reused: true, data: existing };
                }
            }
            const initialDoc = {
                id: intentDocId,
                uid: user.uid,
                email: user.email || '',
                provider: 'recurrente',
                env,
                amountUsd: TOKEN_PRICE_USD,
                currency: 'USD',
                quantity: 1,
                status: 'creating',
                recurrenteCheckoutId: '',
                idempotencyKey: cleanIdem,
                createdAt: snap.exists ? snap.data()?.createdAt || firestore_1.FieldValue.serverTimestamp() : firestore_1.FieldValue.serverTimestamp(),
                updatedAt: firestore_1.FieldValue.serverTimestamp(),
            };
            tx.set(intentRef, initialDoc, { merge: true });
            return { created: true, data: initialDoc };
        });
        if ('conflict' in lockState) {
            res.status(409).json({ error: 'Solicitud de pago en progreso. Espera unos segundos.' });
            return;
        }
        if ('reused' in lockState) {
            res.json({ ok: true, env, paymentIntent: lockState.data, reused: true });
            return;
        }
        const appUrl = APP_URL_PARAM.value().replace(/\/$/, '');
        const recRes = await fetch('https://app.recurrente.com/api/checkouts/', {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                'X-PUBLIC-KEY': publicKey,
                'X-SECRET-KEY': secretKey,
            },
            body: JSON.stringify({
                items: [
                    {
                        name: 'TELL TV — 1 Token de Transmisión',
                        currency: 'USD',
                        amount_in_cents: TOKEN_PRICE_CENTS,
                        quantity: 1,
                    },
                ],
                success_url: `${appUrl}/?tab=wallet&checkout=pending`,
                cancel_url: `${appUrl}/?tab=wallet&checkout=cancelled`,
                metadata: {
                    uid: user.uid,
                    paymentIntentId: intentDocId,
                    env,
                },
            }),
            signal: AbortSignal.timeout(15_000),
        });
        const rawText = await recRes.text().catch(() => '');
        if (!recRes.ok) {
            await intentRef.set({ status: 'failed', updatedAt: firestore_1.FieldValue.serverTimestamp() }, { merge: true });
            res.status(502).json({
                error: `Recurrente rechazó el checkout (HTTP ${recRes.status}): ${rawText.slice(0, 200)}`,
            });
            return;
        }
        const parsed = JSON.parse(rawText || '{}');
        const nestedCheckout = asObject(parsed.checkout);
        const checkoutId = getStringProp(parsed, 'id') || getStringProp(nestedCheckout, 'id');
        const checkoutUrl = getStringProp(parsed, 'checkout_url') ||
            getStringProp(parsed, 'url') ||
            getStringProp(nestedCheckout, 'checkout_url') ||
            getStringProp(nestedCheckout, 'url');
        if (!checkoutId || !checkoutUrl) {
            await intentRef.set({ status: 'failed', updatedAt: firestore_1.FieldValue.serverTimestamp() }, { merge: true });
            res.status(502).json({ error: 'Recurrente no devolvió un enlace de checkout válido.' });
            return;
        }
        await intentRef.set({
            status: 'pending',
            recurrenteCheckoutId: checkoutId,
            checkoutUrl,
            updatedAt: firestore_1.FieldValue.serverTimestamp(),
        }, { merge: true });
        const finalSnap = await intentRef.get();
        res.json({ ok: true, env, paymentIntent: finalSnap.data() });
    }
    catch (err) {
        await intentRef.set({ status: 'failed', updatedAt: firestore_1.FieldValue.serverTimestamp() }, { merge: true }).catch(() => null);
        res.status(500).json({ error: err instanceof Error ? err.message : 'Error creando checkout.' });
    }
});
async function creditPaymentTransaction(params) {
    if (params.amountInCents !== TOKEN_PRICE_CENTS || params.currency.toUpperCase() !== 'USD') {
        return {
            duplicate: false,
            credited: false,
            ignored: true,
            reason: `Monto o moneda inválidos (${params.amountInCents} ${params.currency}).`,
        };
    }
    return db.runTransaction(async (tx) => {
        const eventDocRef = db.collection('processed_webhook_events').doc(params.dedupEventKey.replace(/[^a-zA-Z0-9_-]/g, '_'));
        const eventSnap = await tx.get(eventDocRef);
        if (eventSnap.exists) {
            return { duplicate: true, credited: false, reason: 'Evento ya procesado.' };
        }
        let intentSnap = params.paymentIntentId
            ? await tx.get(db.collection('payment_intents').doc(params.paymentIntentId))
            : null;
        if ((!intentSnap || !intentSnap.exists) && params.checkoutId) {
            const q = await tx.get(db.collection('payment_intents').where('recurrenteCheckoutId', '==', params.checkoutId).limit(1));
            if (!q.empty)
                intentSnap = q.docs[0];
        }
        const intentData = intentSnap?.exists ? intentSnap.data() : null;
        if (intentData && params.uid && intentData.uid !== params.uid) {
            return {
                duplicate: false,
                credited: false,
                ignored: true,
                reason: 'El usuario del pago no coincide con el dueño del checkout.',
            };
        }
        const intentEnv = String(intentData?.env || params.env);
        if (intentData && intentEnv !== params.env) {
            return {
                duplicate: false,
                credited: false,
                ignored: true,
                reason: `Aislamiento Sandbox/Live: el intent pertenece a ${intentEnv} y el servidor corre en ${params.env}.`,
            };
        }
        const targetUid = String(intentData?.uid || params.uid || '').trim();
        if (!targetUid) {
            return { duplicate: false, credited: false, ignored: true, reason: 'Usuario no identificado.' };
        }
        if (intentData && intentData.status === 'paid') {
            tx.set(eventDocRef, {
                eventType: params.eventType,
                referenceId: intentSnap.id,
                env: params.env,
                processedAt: firestore_1.FieldValue.serverTimestamp(),
            });
            return { duplicate: true, credited: false };
        }
        const refId = intentSnap?.id || params.checkoutId || params.dedupEventKey;
        const ledgerId = `led_purchase_${params.env}_${refId.replace(/[^a-zA-Z0-9_-]/g, '_')}`;
        const ledgerRef = db.collection('token_ledger').doc(ledgerId);
        const ledgerSnap = await tx.get(ledgerRef);
        if (ledgerSnap.exists) {
            return { duplicate: true, credited: false };
        }
        const walletRef = db.collection('wallets').doc(targetUid);
        const walletSnap = await tx.get(walletRef);
        const wData = walletSnap.data() || {};
        const balanceField = params.env === 'sandbox' ? 'sandboxBalance' : 'liveBalance';
        const currentScopedBalance = Number(wData[balanceField] !== undefined ? wData[balanceField] : params.env === 'sandbox' ? wData.balance || 0 : 0);
        const nextScopedBalance = currentScopedBalance + 1;
        tx.set(eventDocRef, {
            eventType: params.eventType,
            referenceId: refId,
            env: params.env,
            processedAt: firestore_1.FieldValue.serverTimestamp(),
        });
        if (intentSnap?.exists) {
            tx.update(intentSnap.ref, {
                status: 'paid',
                env: params.env,
                recurrenteCheckoutId: String(intentData?.recurrenteCheckoutId || params.checkoutId || ''),
                updatedAt: firestore_1.FieldValue.serverTimestamp(),
            });
        }
        tx.set(walletRef, {
            uid: targetUid,
            balance: nextScopedBalance,
            [balanceField]: nextScopedBalance,
            activeEnv: params.env,
            totalPurchased: Number(wData.totalPurchased || 0) + 1,
            totalSpent: Number(wData.totalSpent || 0),
            totalRefunded: Number(wData.totalRefunded || 0),
            updatedAt: firestore_1.FieldValue.serverTimestamp(),
        }, { merge: true });
        tx.set(ledgerRef, {
            id: ledgerId,
            uid: targetUid,
            env: params.env,
            type: 'purchase',
            delta: 1,
            balanceAfter: nextScopedBalance,
            referenceId: refId,
            reason: `${params.sourceLabel} (US$7.00 · ${params.env})`,
            actorUid: 'system:recurrente',
            createdAt: firestore_1.FieldValue.serverTimestamp(),
        });
        return { duplicate: false, credited: true, balance: nextScopedBalance };
    });
}
// --- 3. Recurrente Svix Webhook Endpoint ---
exports.recurrenteWebhook = (0, https_1.onRequest)({ secrets: [RECURRENTE_WEBHOOK_SECRET] }, async (req, res) => {
    if (req.method !== 'POST') {
        res.status(405).json({ error: 'Método no permitido.' });
        return;
    }
    if (!assertAuthoritativeOrReject(res))
        return;
    const webhookSecret = RECURRENTE_WEBHOOK_SECRET.value().trim();
    if (!webhookSecret) {
        res.status(503).json({ error: 'RECURRENTE_WEBHOOK_SECRET no configurado.' });
        return;
    }
    const svixId = String(req.headers['svix-id'] || '').trim();
    const svixTimestamp = String(req.headers['svix-timestamp'] || '').trim();
    const svixSignature = String(req.headers['svix-signature'] || '').trim();
    if (!svixId || !svixTimestamp || !svixSignature || !req.rawBody) {
        res.status(400).json({ error: 'Cabeceras o cuerpo Svix inválidos.' });
        return;
    }
    let payload;
    try {
        const wh = new svix_1.Webhook(webhookSecret);
        const rawStr = req.rawBody.toString('utf8');
        wh.verify(rawStr, {
            'svix-id': svixId,
            'svix-timestamp': svixTimestamp,
            'svix-signature': svixSignature,
        });
        payload = JSON.parse(rawStr);
    }
    catch (err) {
        res.status(401).json({ error: err instanceof Error ? err.message : 'Firma Svix inválida.' });
        return;
    }
    const env = activeEnv();
    const rawData = asObject(payload.data);
    const dataObj = asObject(rawData?.object) || rawData;
    const eventType = getStringProp(payload, 'event_type') || getStringProp(payload, 'type');
    const checkoutObj = asObject(payload.checkout) ||
        asObject(dataObj?.checkout) ||
        (eventType.startsWith('checkout.') ? dataObj : undefined);
    const intentObj = asObject(payload.payment_intent) ||
        asObject(dataObj?.payment_intent) ||
        (eventType.includes('intent') ? dataObj : undefined);
    const metadata = {
        ...(asObject(intentObj?.metadata) || {}),
        ...(asObject(checkoutObj?.metadata) || {}),
        ...(asObject(dataObj?.metadata) || {}),
        ...(asObject(payload.metadata) || {}),
    };
    const checkoutId = getStringProp(checkoutObj, 'id') ||
        getStringProp(payload, 'checkout_id') ||
        getStringProp(dataObj, 'checkout_id') ||
        getStringProp(intentObj, 'checkout_id') ||
        getStringProp(metadata, 'checkoutId');
    const paymentIntentId = getStringProp(metadata, 'paymentIntentId') ||
        getStringProp(metadata, 'payment_intent_id');
    const uid = getStringProp(metadata, 'uid') || getStringProp(metadata, 'userId');
    const statusNorm = (getStringProp(payload, 'status') ||
        getStringProp(dataObj, 'status') ||
        getStringProp(checkoutObj, 'status') ||
        getStringProp(intentObj, 'status')).toLowerCase();
    const isSuccess = eventType === 'intent.succeeded' ||
        eventType === 'payment_intent.succeeded' ||
        eventType === 'checkout.completed' ||
        eventType === 'checkout.paid' ||
        eventType === 'payment.succeeded' ||
        (eventType === '' && (statusNorm === 'paid' || statusNorm === 'succeeded'));
    const isFailure = eventType === 'intent.failed' ||
        eventType === 'intent.cancelled' ||
        eventType === 'payment_intent.failed' ||
        eventType === 'payment_intent.cancelled' ||
        eventType === 'checkout.failed' ||
        eventType === 'checkout.cancelled' ||
        eventType === 'checkout.expired' ||
        eventType === 'payment.failed' ||
        statusNorm === 'failed' ||
        statusNorm === 'cancelled' ||
        statusNorm === 'expired';
    if (isFailure) {
        await db.runTransaction(async (tx) => {
            const eventRef = db.collection('processed_webhook_events').doc(`svix_${svixId.replace(/[^a-zA-Z0-9_-]/g, '_')}`);
            const evSnap = await tx.get(eventRef);
            if (evSnap.exists)
                return;
            tx.set(eventRef, { eventType, env, processedAt: firestore_1.FieldValue.serverTimestamp() });
            if (paymentIntentId) {
                const ref = db.collection('payment_intents').doc(paymentIntentId);
                const snap = await tx.get(ref);
                if (snap.exists && snap.data()?.status !== 'paid') {
                    tx.update(ref, {
                        status: statusNorm === 'cancelled' ? 'cancelled' : 'failed',
                        updatedAt: firestore_1.FieldValue.serverTimestamp(),
                    });
                }
            }
        });
        res.json({ ok: true, ignored: true, status: statusNorm, env });
        return;
    }
    if (!isSuccess) {
        res.json({ ok: true, ignored: true, eventType, env });
        return;
    }
    const amountInCents = Number(payload.amount_in_cents ??
        dataObj?.amount_in_cents ??
        dataObj?.total_in_cents ??
        checkoutObj?.amount_in_cents ??
        intentObj?.amount_in_cents ??
        0);
    const currency = (getStringProp(payload, 'currency') ||
        getStringProp(dataObj, 'currency') ||
        getStringProp(checkoutObj, 'currency') ||
        getStringProp(intentObj, 'currency') ||
        'USD').toUpperCase();
    const result = await creditPaymentTransaction({
        dedupEventKey: `svix_${svixId}`,
        eventType,
        checkoutId,
        paymentIntentId,
        uid,
        amountInCents,
        currency,
        sourceLabel: 'Compra verificada por webhook Svix de Recurrente',
        env,
    });
    res.json({ ok: true, env, ...result });
});
// --- 4. Direct Payment Reconciliation ---
exports.reconcileRecurrentePayment = (0, https_1.onRequest)({ secrets: [RECURRENTE_PUBLIC_KEY, RECURRENTE_SECRET_KEY] }, async (req, res) => {
    setCorsHeaders(req, res);
    if (req.method === 'OPTIONS') {
        res.status(204).send('');
        return;
    }
    if (req.method !== 'POST') {
        res.status(405).json({ error: 'Método no permitido.' });
        return;
    }
    if (!assertAuthoritativeOrReject(res))
        return;
    let user;
    try {
        user = await verifyAuthAndAppCheck(req);
    }
    catch (err) {
        res.status(401).json({ error: err instanceof Error ? err.message : 'No autorizado.' });
        return;
    }
    if (!(await checkFirestoreRateLimit(`reconcile_${user.uid}`, 12, 60_000))) {
        res.status(429).json({ error: 'Demasiadas verificaciones de estado seguidas.' });
        return;
    }
    const publicKey = RECURRENTE_PUBLIC_KEY.value().trim();
    const secretKey = RECURRENTE_SECRET_KEY.value().trim();
    if (!publicKey || !secretKey) {
        res.status(503).json({ error: 'Recurrente no configurado en Cloud Functions.' });
        return;
    }
    const env = activeEnv();
    const body = asObject(req.body) || {};
    const paymentIntentId = getStringProp(body, 'paymentIntentId');
    const intents = [];
    if (paymentIntentId) {
        const snap = await db.collection('payment_intents').doc(paymentIntentId).get();
        if (snap.exists && snap.data()?.uid === user.uid && String(snap.data()?.env || env) === env) {
            intents.push({ id: snap.id, data: snap.data() });
        }
    }
    else {
        const qSnap = await db
            .collection('payment_intents')
            .where('uid', '==', user.uid)
            .where('status', '==', 'pending')
            .limit(10)
            .get();
        for (const d of qSnap.docs) {
            if (String(d.data()?.env || env) === env) {
                intents.push({ id: d.id, data: d.data() });
            }
        }
    }
    const results = [];
    for (const intent of intents) {
        const checkoutId = getStringProp(intent.data, 'recurrenteCheckoutId');
        if (!checkoutId)
            continue;
        const recResp = await fetch(`https://app.recurrente.com/api/checkouts/${encodeURIComponent(checkoutId)}`, {
            headers: {
                'Content-Type': 'application/json',
                'X-PUBLIC-KEY': publicKey,
                'X-SECRET-KEY': secretKey,
            },
            signal: AbortSignal.timeout(15_000),
        });
        if (!recResp.ok)
            continue;
        const recData = (await recResp.json());
        const piObj = asObject(recData.payment_intent);
        const statusNorm = (getStringProp(recData, 'status') || getStringProp(piObj, 'status')).toLowerCase();
        const isPaid = recData.paid === true ||
            statusNorm === 'paid' ||
            statusNorm === 'succeeded' ||
            statusNorm === 'completed';
        if (isPaid) {
            const creditRes = await creditPaymentTransaction({
                dedupEventKey: `reconcile_${env}_${checkoutId}`,
                eventType: 'reconcile.checkout.paid',
                checkoutId,
                paymentIntentId: intent.id,
                uid: user.uid,
                amountInCents: Number(recData.amount_in_cents ?? piObj?.amount_in_cents ?? TOKEN_PRICE_CENTS),
                currency: (getStringProp(recData, 'currency') ||
                    getStringProp(piObj, 'currency') ||
                    'USD').toUpperCase(),
                sourceLabel: 'Compra reconciliada con API de Recurrente',
                env,
            });
            results.push({ paymentIntentId: intent.id, status: 'paid', credited: creditRes.credited });
        }
        else {
            results.push({ paymentIntentId: intent.id, status: statusNorm || 'pending', credited: false });
        }
    }
    const walletSnap = await db.collection('wallets').doc(user.uid).get();
    res.json({ ok: true, env, wallet: walletSnap.data() || { uid: user.uid, balance: 0 }, results });
});
// --- 5. Transactional Slot Reservation & Cancellation (Zero Collisions / Zero Double Charges) ---
exports.createReservation = (0, https_1.onRequest)(async (req, res) => {
    setCorsHeaders(req, res);
    if (req.method === 'OPTIONS') {
        res.status(204).send('');
        return;
    }
    if (req.method !== 'POST') {
        res.status(405).json({ error: 'Método no permitido.' });
        return;
    }
    if (!assertAuthoritativeOrReject(res))
        return;
    let user;
    try {
        user = await verifyAuthAndAppCheck(req);
    }
    catch (err) {
        res.status(401).json({ error: err instanceof Error ? err.message : 'No autorizado.' });
        return;
    }
    if (!user.email_verified) {
        res.status(403).json({ error: 'Verifica tu correo electrónico antes de reservar un turno.' });
        return;
    }
    if (!(await checkFirestoreRateLimit(`reserve_${user.uid}`, 15, 60_000))) {
        res.status(429).json({ error: 'Demasiados intentos de reserva por minuto.' });
        return;
    }
    const env = activeEnv();
    const body = asObject(req.body) || {};
    const cycleId = getStringProp(body, 'cycleId') || getCurrentCycleId();
    const segmentNumber = Number(body.segmentNumber);
    const rawIdem = getStringProp(body, 'idempotencyKey') || node_crypto_1.default.randomUUID();
    const cleanIdem = rawIdem.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 100);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(cycleId) ||
        !Number.isInteger(segmentNumber) ||
        segmentNumber < 1 ||
        segmentNumber > TOTAL_DAILY_SEGMENTS) {
        res.status(400).json({ error: 'Ciclo o segmento inválido.' });
        return;
    }
    const slot = buildSlotDefinition(cycleId, segmentNumber);
    if (slot.endEpochMs <= Date.now()) {
        res.status(409).json({ error: 'Este turno ya finalizó.' });
        return;
    }
    try {
        const result = await db.runTransaction(async (tx) => {
            const slotLockRef = db.collection('slots').doc(`${cycleId}_seg_${segmentNumber}`);
            const cycleLockRef = db
                .collection('user_cycle_locks')
                .doc(`${user.uid}_${cycleId}_${slot.segmentType}`);
            const userRef = db.collection('users').doc(user.uid);
            const walletRef = db.collection('wallets').doc(user.uid);
            const reservationId = `${cycleId}_seg_${segmentNumber}_${user.uid.slice(0, 8)}`;
            const reservationRef = db.collection('reservations').doc(reservationId);
            const [slotLockSnap, cycleLockSnap, userSnap, walletSnap] = await Promise.all([
                tx.get(slotLockRef),
                tx.get(cycleLockRef),
                tx.get(userRef),
                tx.get(walletRef),
            ]);
            if (!userSnap.exists || userSnap.data()?.status !== 'active') {
                throw new Error('Completa tu perfil activo antes de reservar.');
            }
            if (slotLockSnap.exists) {
                const existingResvId = String(slotLockSnap.data()?.reservationId || '');
                if (slotLockSnap.data()?.ownerId === user.uid && slotLockSnap.data()?.idempotencyKey === cleanIdem && existingResvId) {
                    const resvSnap = await tx.get(db.collection('reservations').doc(existingResvId));
                    if (resvSnap.exists) {
                        return { reservation: resvSnap.data(), wallet: walletSnap.data(), idempotent: true };
                    }
                }
                throw new Error('Este turno ya fue reservado.');
            }
            if (cycleLockSnap.exists) {
                throw new Error(slot.segmentType === 'paid'
                    ? 'Ya tienes una reserva de 1 minuto (1 token) en este ciclo diario.'
                    : 'Ya tienes una reserva gratuita de 3 minutos en este ciclo diario.');
            }
            let walletData = walletSnap.exists
                ? walletSnap.data()
                : { uid: user.uid, balance: 0, sandboxBalance: 0, liveBalance: 0, totalPurchased: 0, totalSpent: 0, totalRefunded: 0 };
            if (slot.segmentType === 'paid') {
                const balanceField = env === 'sandbox' ? 'sandboxBalance' : 'liveBalance';
                const balance = Number(walletData[balanceField] !== undefined
                    ? walletData[balanceField]
                    : env === 'sandbox'
                        ? walletData.balance || 0
                        : 0);
                if (balance < 1) {
                    throw new Error(`No tienes tokens disponibles en entorno ${env} (US$7.00 por token).`);
                }
                const nextBalance = balance - 1;
                walletData = {
                    ...walletData,
                    uid: user.uid,
                    balance: nextBalance,
                    [balanceField]: nextBalance,
                    activeEnv: env,
                    totalSpent: Number(walletData.totalSpent || 0) + 1,
                    updatedAt: firestore_1.FieldValue.serverTimestamp(),
                };
                tx.set(walletRef, walletData, { merge: true });
                const debitLedgerId = `led_debit_${env}_${reservationId}`;
                tx.set(db.collection('token_ledger').doc(debitLedgerId), {
                    id: debitLedgerId,
                    uid: user.uid,
                    env,
                    type: 'reservation_debit',
                    delta: -1,
                    balanceAfter: nextBalance,
                    referenceId: reservationId,
                    reason: `Reserva Turno #${segmentNumber} (1 min · 1 token · ${cycleId} · ${env})`,
                    actorUid: user.uid,
                    createdAt: firestore_1.FieldValue.serverTimestamp(),
                });
            }
            const uData = userSnap.data();
            const reservationDoc = {
                reservationId,
                cycleId,
                blockNumber: slot.blockNumber,
                segmentNumber,
                slotInBlock: slot.slotInBlock,
                segmentType: slot.segmentType,
                ownerId: user.uid,
                username: String(uData.username || ''),
                channelName: String(uData.channelName || ''),
                photoUrl: uData.photoUrl || null,
                status: 'reserved_pending_video',
                env,
                idempotencyKey: cleanIdem,
                endEpochMs: slot.endEpochMs,
                createdAt: firestore_1.FieldValue.serverTimestamp(),
                updatedAt: firestore_1.FieldValue.serverTimestamp(),
            };
            tx.set(reservationRef, reservationDoc);
            tx.set(slotLockRef, {
                cycleId,
                segmentNumber,
                reservationId,
                ownerId: user.uid,
                idempotencyKey: cleanIdem,
                endEpochMs: slot.endEpochMs,
                createdAt: firestore_1.FieldValue.serverTimestamp(),
            });
            tx.set(cycleLockRef, {
                uid: user.uid,
                cycleId,
                segmentType: slot.segmentType,
                reservationId,
                createdAt: firestore_1.FieldValue.serverTimestamp(),
            });
            return { reservation: reservationDoc, wallet: walletData, idempotent: false };
        });
        res.json({ ok: true, env, ...result });
    }
    catch (err) {
        res.status(409).json({ error: err instanceof Error ? err.message : 'Error creando reserva.' });
    }
});
exports.cancelReservation = (0, https_1.onRequest)(async (req, res) => {
    setCorsHeaders(req, res);
    if (req.method === 'OPTIONS') {
        res.status(204).send('');
        return;
    }
    if (req.method !== 'POST') {
        res.status(405).json({ error: 'Método no permitido.' });
        return;
    }
    if (!assertAuthoritativeOrReject(res))
        return;
    let user;
    try {
        user = await verifyAuthAndAppCheck(req);
    }
    catch (err) {
        res.status(401).json({ error: err instanceof Error ? err.message : 'No autorizado.' });
        return;
    }
    const body = asObject(req.body) || {};
    const reservationId = getStringProp(body, 'reservationId');
    if (!reservationId) {
        res.status(400).json({ error: 'Falta reservationId.' });
        return;
    }
    try {
        const result = await db.runTransaction(async (tx) => {
            const resvRef = db.collection('reservations').doc(reservationId);
            const resvSnap = await tx.get(resvRef);
            if (!resvSnap.exists)
                throw new Error('Reserva no encontrada.');
            const resv = resvSnap.data();
            const ownerId = String(resv.ownerId || '');
            const isAdmin = user.email_verified === true &&
                String(user.email || '').toLowerCase() === AUTHORIZED_CREATOR_EMAIL;
            if (ownerId !== user.uid && !isAdmin) {
                throw new Error('No autorizado para cancelar esta reserva.');
            }
            if (resv.status === 'cancelled' || resv.status === 'broadcasted' || resv.status === 'expired') {
                throw new Error('La reserva ya no puede cancelarse.');
            }
            const cycleId = String(resv.cycleId || '');
            const segmentNumber = Number(resv.segmentNumber || 1);
            const segmentType = String(resv.segmentType || 'free');
            const env = (String(resv.env || activeEnv()) === 'live' ? 'live' : 'sandbox');
            const slot = buildSlotDefinition(cycleId, segmentNumber);
            const linkedVideoId = typeof resv.videoId === 'string' ? resv.videoId : '';
            const linkedVideoSnap = linkedVideoId
                ? await tx.get(db.collection('videos').doc(linkedVideoId))
                : null;
            const linkedStoragePath = linkedVideoSnap?.exists && typeof linkedVideoSnap.data()?.storagePath === 'string'
                ? String(linkedVideoSnap.data()?.storagePath)
                : '';
            const linkedMediaUrl = linkedVideoSnap?.exists && typeof linkedVideoSnap.data()?.mediaUrl === 'string'
                ? String(linkedVideoSnap.data()?.mediaUrl)
                : typeof resv.mediaUrl === 'string'
                    ? resv.mediaUrl
                    : '';
            const walletRef = db.collection('wallets').doc(ownerId);
            const walletSnap = await tx.get(walletRef);
            const debitSnap = await tx.get(db.collection('token_ledger').doc(`led_debit_${env}_${reservationId}`));
            const legacyDebitSnap = debitSnap.exists
                ? debitSnap
                : await tx.get(db.collection('token_ledger').doc(`led_debit_${reservationId}`));
            const refundRef = db.collection('token_ledger').doc(`led_refund_${env}_${reservationId}`);
            const refundSnap = await tx.get(refundRef);
            tx.update(resvRef, {
                status: 'cancelled',
                videoId: null,
                mediaUrl: null,
                updatedAt: firestore_1.FieldValue.serverTimestamp(),
            });
            if (linkedVideoSnap?.exists) {
                tx.update(linkedVideoSnap.ref, {
                    status: 'cancelled',
                    updatedAt: firestore_1.FieldValue.serverTimestamp(),
                });
            }
            tx.delete(db.collection('slots').doc(`${cycleId}_seg_${segmentNumber}`));
            tx.delete(db.collection('user_cycle_locks').doc(`${ownerId}_${cycleId}_${segmentType}`));
            let nextWallet = (walletSnap.data() || { uid: ownerId, balance: 0 });
            if (slot.startEpochMs > Date.now() && legacyDebitSnap.exists && !refundSnap.exists) {
                const balanceField = env === 'sandbox' ? 'sandboxBalance' : 'liveBalance';
                const currentBalance = Number(nextWallet[balanceField] !== undefined ? nextWallet[balanceField] : nextWallet.balance || 0);
                const nextBalance = currentBalance + 1;
                nextWallet = {
                    ...nextWallet,
                    balance: nextBalance,
                    [balanceField]: nextBalance,
                    activeEnv: env,
                    totalRefunded: Number(nextWallet.totalRefunded || 0) + 1,
                    updatedAt: firestore_1.FieldValue.serverTimestamp(),
                };
                tx.set(walletRef, nextWallet, { merge: true });
                tx.set(refundRef, {
                    id: `led_refund_${env}_${reservationId}`,
                    uid: ownerId,
                    env,
                    type: 'reservation_refund',
                    delta: 1,
                    balanceAfter: nextBalance,
                    referenceId: reservationId,
                    reason: `Devolución automática por cancelación (${reservationId})`,
                    actorUid: user.uid,
                    createdAt: firestore_1.FieldValue.serverTimestamp(),
                });
            }
            return {
                reservationId,
                status: 'cancelled',
                wallet: nextWallet,
                linkedVideoId,
                linkedStoragePath,
                linkedMediaUrl,
                ownerId,
            };
        });
        const deletionOutcomes = [];
        if (result.linkedVideoId || result.linkedStoragePath) {
            const delRes = await deleteStorageWithVerificationAndQueue({
                videoId: result.linkedVideoId || `resv_${reservationId}`,
                reservationId,
                ownerId: result.ownerId,
                storagePath: result.linkedStoragePath,
                mediaUrl: result.linkedMediaUrl,
                reason: 'reservation_cancelled',
            });
            if (delRes.verifiedDeleted && result.linkedVideoId) {
                await db.collection('videos').doc(result.linkedVideoId).delete().catch(() => null);
            }
            deletionOutcomes.push({
                videoId: result.linkedVideoId || `resv_${reservationId}`,
                verifiedDeleted: delRes.verifiedDeleted,
                queueId: delRes.queueId,
            });
        }
        res.json({
            ok: true,
            reservationId: result.reservationId,
            status: result.status,
            wallet: result.wallet,
            deletionOutcomes,
        });
    }
    catch (err) {
        res.status(400).json({ error: err instanceof Error ? err.message : 'Error cancelando reserva.' });
    }
});
// --- 6. Pre-Moderation & Automatic Scheduling of Temporary Videos (Real Storage Validation) ---
exports.moderateAndScheduleVideo = (0, https_1.onRequest)({ secrets: [GEMINI_API_KEY] }, async (req, res) => {
    setCorsHeaders(req, res);
    if (req.method === 'OPTIONS') {
        res.status(204).send('');
        return;
    }
    if (req.method !== 'POST') {
        res.status(405).json({ error: 'Método no permitido.' });
        return;
    }
    if (!assertAuthoritativeOrReject(res))
        return;
    let user;
    try {
        user = await verifyAuthAndAppCheck(req);
    }
    catch (err) {
        res.status(401).json({ error: err instanceof Error ? err.message : 'No autorizado.' });
        return;
    }
    if (!(await checkFirestoreRateLimit(`video_submit_day_${user.uid}`, 12, 24 * 60 * 60 * 1000))) {
        res.status(429).json({ error: 'Límite diario de envíos de video alcanzado.' });
        return;
    }
    const body = asObject(req.body) || {};
    const videoId = getStringProp(body, 'videoId');
    const reservationId = getStringProp(body, 'reservationId');
    const title = getStringProp(body, 'title').slice(0, 140);
    const storagePath = getStringProp(body, 'storagePath').replace(/^\/+/, '');
    const mediaUrl = getStringProp(body, 'mediaUrl');
    const framesBase64 = Array.isArray(body.framesBase64) ? body.framesBase64 : [];
    if (!videoId || !reservationId || !title || !storagePath || !mediaUrl) {
        res.status(400).json({ error: 'Faltan datos obligatorios del video.' });
        return;
    }
    if (!storagePath.startsWith(`videos/${user.uid}/`) && !storagePath.startsWith(`uploads/${user.uid}/`)) {
        res.status(403).json({ error: 'La ruta de Storage debe pertenecer al usuario autenticado.' });
        return;
    }
    const resvSnap = await db.collection('reservations').doc(reservationId).get();
    if (!resvSnap.exists || resvSnap.data()?.ownerId !== user.uid) {
        res.status(404).json({ error: 'Reserva no encontrada.' });
        return;
    }
    const resv = resvSnap.data();
    const slot = buildSlotDefinition(String(resv.cycleId), Number(resv.segmentNumber));
    // Real server-side inspection of the object inside Firebase Storage
    const fileRef = (0, storage_1.getStorage)().bucket().file(storagePath);
    const [exists] = await fileRef.exists();
    if (!exists) {
        res.status(400).json({ error: 'El archivo de video no existe en Firebase Storage.' });
        return;
    }
    const [meta] = await fileRef.getMetadata();
    const realSizeBytes = Number(meta.size || 0);
    const realMimeType = String(meta.contentType || 'application/octet-stream').toLowerCase();
    const customOwner = meta.metadata && typeof meta.metadata === 'object'
        ? String(meta.metadata.ownerId || '')
        : '';
    const isAllowedMime = realMimeType.startsWith('video/') ||
        realMimeType === 'application/mp4' ||
        realMimeType === 'application/x-matroska';
    if (realSizeBytes <= 0 ||
        realSizeBytes > MAX_VIDEO_BYTES ||
        !isAllowedMime ||
        (customOwner && customOwner !== user.uid)) {
        await deleteStorageWithVerificationAndQueue({
            videoId,
            reservationId,
            ownerId: user.uid,
            storagePath,
            mediaUrl,
            reason: 'moderation_rejected',
        });
        res.status(400).json({
            error: 'El archivo en Firebase Storage incumple el formato de video o el límite de 250 MB y fue programado para eliminación.',
        });
        return;
    }
    const declaredDuration = Number(body.durationSeconds || 0);
    if (!Number.isFinite(declaredDuration) || declaredDuration <= 0 || declaredDuration > slot.durationSeconds + 0.5) {
        await deleteStorageWithVerificationAndQueue({
            videoId,
            reservationId,
            ownerId: user.uid,
            storagePath,
            mediaUrl,
            reason: 'moderation_rejected',
        });
        res.status(400).json({
            error: `La duración excede el máximo permitido (${slot.durationSeconds}s) para este turno.`,
        });
        return;
    }
    let decision = 'flagged';
    let summary = 'Pendiente de revisión en TELL TV CREATOR.';
    const withinModerationQuota = await checkFirestoreRateLimit(`gemini_mod_day_${user.uid}`, 10, 24 * 60 * 60 * 1000);
    const apiKey = GEMINI_API_KEY.value().trim();
    if (apiKey && withinModerationQuota) {
        try {
            const ai = new genai_1.GoogleGenAI({ apiKey });
            const parts = [
                {
                    text: `Evalúa este video para transmisión en TELL TV. Título: "${title}". Devuelve clean, flagged (dudoso), o rejected.`,
                },
            ];
            for (const f of framesBase64.slice(0, 3)) {
                const cleaned = String(f).replace(/^data:image\/[a-z]+;base64,/, '');
                if (cleaned.length > 100 && cleaned.length < 3_000_000) {
                    parts.push({ inlineData: { mimeType: 'image/jpeg', data: cleaned } });
                }
            }
            const aiResp = await ai.models.generateContent({
                model: 'gemini-4-hydrogen',
                contents: { parts },
                config: {
                    responseMimeType: 'application/json',
                    responseSchema: {
                        type: genai_1.Type.OBJECT,
                        properties: {
                            decision: { type: genai_1.Type.STRING },
                            summary: { type: genai_1.Type.STRING },
                        },
                    },
                },
            });
            const parsed = JSON.parse((aiResp.text || '{}').trim());
            if (parsed.decision === 'clean' || parsed.decision === 'flagged' || parsed.decision === 'rejected') {
                decision = parsed.decision;
            }
            if (parsed.summary)
                summary = String(parsed.summary).slice(0, 580);
        }
        catch {
            decision = 'flagged';
        }
    }
    const nextStatus = decision === 'clean' ? 'scheduled' : decision === 'rejected' ? 'rejected' : 'pending_review';
    if (nextStatus === 'rejected') {
        const delRes = await deleteStorageWithVerificationAndQueue({
            videoId,
            reservationId,
            ownerId: user.uid,
            storagePath,
            mediaUrl,
            reason: 'moderation_rejected',
        });
        if (delRes.verifiedDeleted) {
            await db.collection('videos').doc(videoId).delete().catch(() => null);
        }
        await resvSnap.ref.update({
            status: 'rejected',
            videoId: null,
            mediaUrl: null,
            updatedAt: firestore_1.FieldValue.serverTimestamp(),
        });
        res.json({
            ok: true,
            status: 'rejected',
            moderationDecision: 'rejected',
            moderationSummary: summary,
            storageDeletion: delRes,
        });
        return;
    }
    await db.collection('videos').doc(videoId).set({
        videoId,
        ownerId: user.uid,
        reservationId,
        username: String(resv.username || ''),
        channelName: String(resv.channelName || ''),
        title,
        mediaUrl,
        storagePath,
        mimeType: realMimeType,
        fileSizeBytes: realSizeBytes,
        durationSeconds: Math.min(slot.durationSeconds, Math.max(1, declaredDuration)),
        orientation: getStringProp(body, 'orientation') || 'vertical',
        fileHash: getStringProp(body, 'fileHash') || videoId,
        segmentType: slot.segmentType,
        cycleId: slot.cycleId,
        segmentNumber: slot.segmentNumber,
        blockNumber: slot.blockNumber,
        endEpochMs: slot.endEpochMs,
        status: nextStatus,
        moderationDecision: decision,
        moderationSummary: summary,
        createdAt: firestore_1.FieldValue.serverTimestamp(),
        updatedAt: firestore_1.FieldValue.serverTimestamp(),
    }, { merge: true });
    await resvSnap.ref.update({
        status: nextStatus,
        videoId,
        videoTitle: title,
        mediaUrl,
        updatedAt: firestore_1.FieldValue.serverTimestamp(),
    });
    res.json({ ok: true, status: nextStatus, moderationDecision: decision, moderationSummary: summary });
});
// --- 7. Automatic Scheduled Cleanup of Temporary Storage Videos, Retries & Expired Reservations ---
exports.cleanupBroadcastedVideos = (0, scheduler_1.onSchedule)('every 5 minutes', async () => {
    if (!isFunctionsAuthoritative()) {
        console.log('cleanupBroadcastedVideos omitido: FUNCTIONS_AUTHORITATIVE_MODE=disabled_express_active (Express + SQLite activo).');
        return;
    }
    const nowMs = Date.now();
    const graceMs = 10_000;
    // 1. Videos that finished broadcasting or are already marked rejected/cancelled/expired
    const expiredVideosSnap = await db
        .collection('videos')
        .where('endEpochMs', '<=', nowMs - graceMs)
        .limit(200)
        .get();
    for (const docSnap of expiredVideosSnap.docs) {
        const v = docSnap.data();
        const storagePath = typeof v.storagePath === 'string' ? v.storagePath : '';
        const mediaUrl = typeof v.mediaUrl === 'string' ? v.mediaUrl : '';
        const cycleId = String(v.cycleId || '');
        const segmentNumber = Number(v.segmentNumber || 0);
        const ownerId = String(v.ownerId || '');
        const reason = v.status === 'rejected'
            ? 'moderation_rejected'
            : v.status === 'cancelled'
                ? 'reservation_cancelled'
                : v.status === 'pending_review' || v.status === 'uploading' || v.status === 'processing'
                    ? 'reservation_expired'
                    : 'broadcast_finished';
        const delRes = await deleteStorageWithVerificationAndQueue({
            videoId: docSnap.id,
            reservationId: typeof v.reservationId === 'string' ? v.reservationId : undefined,
            ownerId,
            storagePath,
            mediaUrl,
            reason,
        });
        if (cycleId && segmentNumber >= 1 && segmentNumber <= TOTAL_DAILY_SEGMENTS) {
            const resvId = typeof v.reservationId === 'string' && v.reservationId
                ? v.reservationId
                : `${cycleId}_seg_${segmentNumber}_${ownerId.slice(0, 8)}`;
            const nextResvStatus = reason === 'broadcast_finished' ? 'broadcasted' : 'expired';
            await db
                .collection('reservations')
                .doc(resvId)
                .update({
                status: nextResvStatus,
                mediaUrl: null,
                videoId: null,
                updatedAt: firestore_1.FieldValue.serverTimestamp(),
            })
                .catch(() => null);
            await db.collection('slots').doc(`${cycleId}_seg_${segmentNumber}`).delete().catch(() => null);
        }
        // Only delete the video metadata doc once Storage absence is verified
        if (delRes.verifiedDeleted) {
            await docSnap.ref.delete().catch(() => null);
        }
    }
    // 2. Reservations that never uploaded / never aired past endEpochMs + graceMs
    const expiredResvSnap = await db
        .collection('reservations')
        .where('endEpochMs', '<=', nowMs - graceMs)
        .limit(200)
        .get();
    for (const rSnap of expiredResvSnap.docs) {
        const r = rSnap.data();
        const status = String(r.status || '');
        if (status !== 'reserved_pending_video' &&
            status !== 'pending_review' &&
            status !== 'scheduled' &&
            status !== 'approved') {
            continue;
        }
        const nextStatus = status === 'scheduled' || status === 'approved' ? 'broadcasted' : 'expired';
        await rSnap.ref
            .update({
            status: nextStatus,
            videoId: null,
            mediaUrl: null,
            updatedAt: firestore_1.FieldValue.serverTimestamp(),
        })
            .catch(() => null);
        const cycleId = String(r.cycleId || '');
        const segmentNumber = Number(r.segmentNumber || 0);
        if (cycleId && segmentNumber >= 1 && segmentNumber <= TOTAL_DAILY_SEGMENTS) {
            await db.collection('slots').doc(`${cycleId}_seg_${segmentNumber}`).delete().catch(() => null);
        }
    }
    // 3. Process pending / retrying deletions with exponential backoff
    const dueQueueSnap = await db
        .collection('video_deletion_queue')
        .where('status', 'in', ['pending', 'retrying'])
        .where('nextRetryAtMs', '<=', nowMs)
        .limit(100)
        .get();
    for (const qSnap of dueQueueSnap.docs) {
        const q = qSnap.data();
        const delRes = await deleteStorageWithVerificationAndQueue({
            existingQueueId: qSnap.id,
            videoId: String(q.videoId || qSnap.id),
            reservationId: typeof q.reservationId === 'string' ? q.reservationId : undefined,
            ownerId: typeof q.ownerId === 'string' ? q.ownerId : undefined,
            storagePath: String(q.storagePath || ''),
            mediaUrl: typeof q.mediaUrl === 'string' ? q.mediaUrl : undefined,
            reason: String(q.reason || 'orphan_detected'),
            previousAttempts: Number(q.attempts || 0),
        });
        if (delRes.verifiedDeleted && typeof q.videoId === 'string' && !q.videoId.startsWith('orphan_')) {
            await db.collection('videos').doc(q.videoId).delete().catch(() => null);
        }
    }
});
// --- 8. Secure Server-Side Synchronized Account Deletion (Auth + Firestore + Storage) ---
async function deleteFirestoreQueryInBatches(buildQuery) {
    let deleted = 0;
    while (true) {
        const snap = await buildQuery().limit(200).get();
        if (snap.empty)
            break;
        const batch = db.batch();
        for (const d of snap.docs) {
            batch.delete(d.ref);
        }
        await batch.commit();
        deleted += snap.size;
        if (snap.size < 200)
            break;
    }
    return deleted;
}
async function executeSynchronizedAccountDeletionInFirebase(params) {
    const { uid, email = '', knownUsername } = params;
    const nowMs = Date.now();
    const attemptNumber = Math.max(1, params.attemptNumber || 1);
    const emailHash = node_crypto_1.default.createHash('sha256').update(`${uid}:${email.trim().toLowerCase()}`).digest('hex').slice(0, 16);
    const anonUsername = `anon_${uid.replace(/[^a-zA-Z0-9]/g, '').slice(0, 8) || emailHash.slice(0, 8)}`;
    const steps = {
        firebase_storage: 'pending',
        firestore_username: 'pending',
        firestore_notifications: 'pending',
        firestore_private: 'pending',
        firestore_user: 'pending',
        firebase_auth: 'pending',
    };
    const pendingSystems = [];
    let lastError = '';
    const tombstoneRef = db.collection('deleted_accounts').doc(uid);
    await tombstoneRef.set({
        uid,
        emailHash,
        status: 'in_progress',
        attempts: attemptNumber,
        maxAttempts: MAX_DELETION_ATTEMPTS,
        requestedAtMs: nowMs,
        updatedAt: firestore_1.FieldValue.serverTimestamp(),
    }, { merge: true });
    // 1. Firebase Storage cleanup (videos + prefix scan strictly for this UID)
    try {
        const bucket = (0, storage_1.getStorage)().bucket();
        const videosSnap = await db.collection('videos').where('ownerId', '==', uid).limit(200).get();
        for (const vDoc of videosSnap.docs) {
            const sp = typeof vDoc.data().storagePath === 'string' ? vDoc.data().storagePath.replace(/^\/+/, '') : '';
            if (sp) {
                await bucket.file(sp).delete({ ignoreNotFound: true });
            }
        }
        for (const prefix of [`videos/${uid}/`, `uploads/${uid}/`]) {
            const [files] = await bucket.getFiles({ prefix, maxResults: 500 });
            for (const f of files) {
                await f.delete({ ignoreNotFound: true });
            }
            const [remaining] = await bucket.getFiles({ prefix, maxResults: 1 });
            if (remaining.length > 0) {
                throw new Error(`Quedan archivos en Storage bajo ${prefix}`);
            }
        }
        steps.firebase_storage = 'completed';
    }
    catch (err) {
        steps.firebase_storage = 'retrying';
        pendingSystems.push('firebase_storage');
        lastError = err instanceof Error ? err.message : 'Error eliminando Firebase Storage.';
    }
    // 2. Release usernames/{username}
    try {
        const userDocSnap = await db.collection('users').doc(uid).get();
        const uname = knownUsername ||
            (userDocSnap.exists && typeof userDocSnap.data()?.username === 'string'
                ? String(userDocSnap.data()?.username).trim().toLowerCase()
                : '');
        if (uname) {
            const ref = db.collection('usernames').doc(uname);
            const snap = await ref.get();
            if (snap.exists && snap.data()?.uid === uid) {
                await ref.delete();
            }
        }
        await deleteFirestoreQueryInBatches(() => db.collection('usernames').where('uid', '==', uid));
        steps.firestore_username = 'completed';
    }
    catch (err) {
        steps.firestore_username = 'retrying';
        pendingSystems.push('firestore_username');
        lastError = err instanceof Error ? err.message : 'Error liberando username en Firestore.';
    }
    // 3. Notifications (root + subcollection)
    try {
        await deleteFirestoreQueryInBatches(() => db.collection('notifications').where('userId', '==', uid));
        await deleteFirestoreQueryInBatches(() => db.collection(`users/${uid}/notifications`));
        steps.firestore_notifications = 'completed';
    }
    catch (err) {
        steps.firestore_notifications = 'retrying';
        pendingSystems.push('firestore_notifications');
        lastError = err instanceof Error ? err.message : 'Error eliminando notificaciones en Firestore.';
    }
    // 4. Private subcollection + followers + user videos/comments
    try {
        await deleteFirestoreQueryInBatches(() => db.collection(`users/${uid}/private`));
        await deleteFirestoreQueryInBatches(() => db.collection(`users/${uid}/followers`));
        await deleteFirestoreQueryInBatches(() => db.collection('videos').where('ownerId', '==', uid));
        await deleteFirestoreQueryInBatches(() => db.collection('comments').where('authorId', '==', uid));
        await deleteFirestoreQueryInBatches(() => db.collection('comment_reports').where('reporterId', '==', uid));
        steps.firestore_private = 'completed';
    }
    catch (err) {
        steps.firestore_private = 'retrying';
        pendingSystems.push('firestore_private');
        lastError = err instanceof Error ? err.message : 'Error eliminando datos privados en Firestore.';
    }
    // 5. Public users/{uid} + anonymize retained reservations without deleting financial ledger
    try {
        const resvSnap = await db.collection('reservations').where('ownerId', '==', uid).limit(200).get();
        for (const rDoc of resvSnap.docs) {
            const rData = rDoc.data();
            const activeStatus = ['reserved_pending_video', 'pending_review', 'approved', 'scheduled'].includes(String(rData.status || ''));
            await rDoc.ref.update({
                ...(activeStatus ? { status: 'cancelled' } : {}),
                username: anonUsername,
                channelName: 'anon_channel',
                videoId: null,
                videoTitle: null,
                mediaUrl: null,
                updatedAt: firestore_1.FieldValue.serverTimestamp(),
            });
        }
        await db.collection('users').doc(uid).delete().catch(() => null);
        const checkUser = await db.collection('users').doc(uid).get();
        if (checkUser.exists) {
            throw new Error(`users/${uid} aún existe en Firestore.`);
        }
        steps.firestore_user = 'completed';
    }
    catch (err) {
        steps.firestore_user = 'retrying';
        pendingSystems.push('firestore_user');
        lastError = err instanceof Error ? err.message : 'Error eliminando perfil público en Firestore.';
    }
    // 6. Real Firebase Authentication deletion via Admin SDK (ALWAYS verified)
    try {
        try {
            await (0, auth_1.getAuth)().deleteUser(uid);
        }
        catch (authErr) {
            const code = typeof authErr === 'object' && authErr !== null && 'code' in authErr
                ? String(authErr.code)
                : '';
            if (code !== 'auth/user-not-found') {
                throw authErr;
            }
        }
        let stillInAuth = false;
        try {
            await (0, auth_1.getAuth)().getUser(uid);
            stillInAuth = true;
        }
        catch (verifyErr) {
            const code = typeof verifyErr === 'object' && verifyErr !== null && 'code' in verifyErr
                ? String(verifyErr.code)
                : '';
            if (code !== 'auth/user-not-found') {
                throw verifyErr;
            }
        }
        if (stillInAuth) {
            throw new Error(`El usuario ${uid} sigue presente en Firebase Authentication.`);
        }
        steps.firebase_auth = 'completed';
    }
    catch (err) {
        steps.firebase_auth = 'retrying';
        pendingSystems.push('firebase_auth');
        lastError = err instanceof Error ? err.message : 'Error eliminando cuenta en Firebase Auth.';
    }
    const fullyDeleted = pendingSystems.length === 0;
    const status = fullyDeleted ? 'completed' : 'partial_retrying';
    const nextRetryAtMs = fullyDeleted ? 0 : nowMs + computeBackoffDelayMs(attemptNumber);
    await tombstoneRef.set({
        uid,
        emailHash,
        status,
        steps,
        pendingSystems,
        attempts: attemptNumber,
        maxAttempts: MAX_DELETION_ATTEMPTS,
        nextRetryAtMs,
        lastError: fullyDeleted ? null : lastError.slice(0, 400),
        completedAtMs: fullyDeleted ? nowMs : null,
        updatedAt: firestore_1.FieldValue.serverTimestamp(),
    }, { merge: true });
    return { status, fullyDeleted, pendingSystems, steps };
}
exports.deleteUserAccountSecure = (0, https_1.onRequest)(async (req, res) => {
    setCorsHeaders(req, res);
    if (req.method === 'OPTIONS') {
        res.status(204).send('');
        return;
    }
    if (req.method !== 'POST' && req.method !== 'DELETE') {
        res.status(405).json({ error: 'Método no permitido.' });
        return;
    }
    let user;
    try {
        user = await verifyAuthAndAppCheck(req);
    }
    catch (err) {
        res.status(401).json({ error: err instanceof Error ? err.message : 'No autorizado.' });
        return;
    }
    const body = asObject(req.body) || {};
    const requestedUid = getStringProp(body, 'uid') || getStringProp(body, 'targetUid');
    if (requestedUid && requestedUid !== user.uid) {
        res.status(403).json({
            ok: false,
            code: 'UID_MISMATCH',
            error: 'El UID solicitado no coincide con el token verificado.',
        });
        return;
    }
    const nowSec = Math.floor(Date.now() / 1000);
    const authTime = typeof user.auth_time === 'number' ? user.auth_time : 0;
    if (!authTime || nowSec - authTime > 300) {
        res.status(428).json({
            ok: false,
            code: 'REQUIRES_RECENT_LOGIN',
            requiresRecentLogin: true,
            signInProvider: user.firebase?.sign_in_provider || 'password',
            error: 'Por seguridad, confirma nuevamente tu identidad antes de eliminar tu cuenta.',
        });
        return;
    }
    const result = await executeSynchronizedAccountDeletionInFirebase({
        uid: user.uid,
        email: user.email || '',
        knownUsername: getStringProp(body, 'username').toLowerCase() || undefined,
    });
    res.json({
        ok: true,
        uid: user.uid,
        ...result,
    });
});
exports.cleanupPendingAccountDeletions = (0, scheduler_1.onSchedule)('every 5 minutes', async () => {
    const nowMs = Date.now();
    const snap = await db
        .collection('deleted_accounts')
        .where('status', '==', 'partial_retrying')
        .where('nextRetryAtMs', '<=', nowMs)
        .limit(50)
        .get();
    for (const docSnap of snap.docs) {
        const data = docSnap.data();
        const attempts = Number(data.attempts || 0);
        const maxAttempts = Number(data.maxAttempts || MAX_DELETION_ATTEMPTS);
        if (attempts >= maxAttempts)
            continue;
        await executeSynchronizedAccountDeletionInFirebase({
            uid: docSnap.id,
            attemptNumber: attempts + 1,
        });
    }
});
//# sourceMappingURL=index.js.map