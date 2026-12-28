import type { P2pChunkManifest } from '../shared/p2p';

export interface PublicUserProfile {
  uid: string;
  username: string;
  channelName: string;
  bio: string;
  photoUrl: string;
  photoStorageStatus?: 'supabase_verified' | 'local_fallback' | 'external_oauth' | 'missing' | 'none';
  photoBucket?: string | null;
  followersCount?: number;
  location: string;
  termsAcceptedVersion: string;
  status: 'active' | 'suspended' | 'deleted';
  createdAt?: unknown;
  updatedAt?: unknown;
}

export interface PrivateUserInfo {
  uid: string;
  fullName: string;
  email: string;
  phoneCountryCode: string;
  phoneNumber: string;
  phoneE164: string;
  location: string;
  notificationsEnabled: boolean;
  privacyPublicProfile: boolean;
  termsAcceptedVersion: string;
  termsAcceptedAt?: unknown;
  updatedAt?: unknown;
}

export interface WalletData {
  uid: string;
  balance: number;
  totalPurchased: number;
  totalSpent: number;
  totalRefunded: number;
  extraPaidSlotsByCycle: Record<string, number>;
  updatedAt: string;
}

export interface TokenLedgerItem {
  id: string;
  uid: string;
  type: 'purchase' | 'reservation_debit' | 'reservation_refund' | 'admin_adjustment';
  delta: number;
  balanceAfter: number;
  referenceId: string;
  reason: string;
  actorUid: string;
  createdAt: string;
}

export interface PaymentIntentItem {
  id: string;
  uid: string;
  email: string;
  provider: 'recurrente';
  amountUsd: number;
  currency: 'USD';
  quantity: number;
  status: 'creating' | 'pending' | 'paid' | 'failed' | 'cancelled';
  recurrenteCheckoutId: string;
  checkoutUrl?: string;
  idempotencyKey: string;
  createdAt: string;
  updatedAt: string;
}

export interface ReservationItem {
  reservationId: string;
  cycleId: string;
  blockNumber: number;
  segmentNumber: number;
  slotInBlock: 1 | 2 | 3;
  segmentType: 'paid' | 'free';
  ownerId: string;
  username: string;
  channelName: string;
  photoUrl?: string;
  ownerFollowersCount?: number;
  viewerIsFollowingOwner?: boolean;
  videoId?: string;
  videoTitle?: string;
  mediaUrl?: string;
  durationSeconds?: number;
  aspectWidth?: number;
  aspectHeight?: number;
  orientation?: 'vertical' | 'horizontal' | 'square';
  status:
    | 'reserved_pending_video'
    | 'pending_review'
    | 'approved'
    | 'rejected'
    | 'scheduled'
    | 'broadcasted'
    | 'expired'
    | 'cancelled';
  isAdminReservation?: boolean;
  idempotencyKey: string;
  createdAt: string;
  updatedAt: string;
}

export interface VideoItem {
  videoId: string;
  ownerId: string;
  username: string;
  channelName: string;
  photoUrl?: string;
  title: string;
  mediaUrl: string;
  playbackUrl?: string;
  muxPlaybackUrl?: string;
  hlsUrl?: string;
  moderationPreviewUrl?: string;
  p2pOnly?: boolean;
  manifestStatus?: 'ready' | 'missing';
  p2pManifest?: P2pChunkManifest | null;
  p2pSignalToken?: string;
  storagePath?: string;
  storageProvider?: 'supabase' | 'local';
  supabasePath?: string;
  supabaseBucket?: string;
  mimeType: string;
  fileSizeBytes: number;
  durationSeconds: number;
  aspectWidth: number;
  aspectHeight: number;
  orientation: 'vertical' | 'horizontal' | 'square';
  fileHash: string;
  segmentType: 'paid' | 'free';
  cycleId: string;
  segmentNumber: number;
  blockNumber: number;
  startEpochMs?: number;
  endEpochMs?: number;
  reservationId: string;
  isAdminManaged?: boolean;
  scheduledDate?: string;
  status:
    | 'uploading'
    | 'processing'
    | 'pending_review'
    | 'approved'
    | 'rejected'
    | 'scheduled'
    | 'saved'
    | 'pending_broadcast'
    | 'broadcasted'
    | 'expired'
    | 'cancelled';
  displayStatusLabel?: string;
  moderationDecision: 'pending' | 'clean' | 'flagged' | 'rejected';
  moderationConfidence?: number;
  moderationReasons?: string[];
  moderationSummary: string;
  rejectionReason?: string;
  reviewedBy?: string;
  reviewedAt?: string;
  createdAt: string;
  updatedAt: string;
}

export interface SegmentCommentItem {
  commentId: string;
  videoId: string;
  cycleId?: string;
  segmentNumber?: number;
  authorId: string;
  authorUsername: string;
  authorPhotoUrl?: string;
  text: string;
  status: 'active' | 'hidden' | 'deleted';
  reportCount: number;
  createdAt?: unknown;
  updatedAt?: unknown;
}

export interface CommentReportItem {
  reportId: string;
  commentId: string;
  videoId: string;
  reporterId: string;
  reason: string;
  status: 'pending' | 'resolved' | 'dismissed';
  reviewedBy?: string;
  createdAt?: unknown;
  updatedAt?: unknown;
}

export interface NotificationItem {
  notificationId: string;
  userId: string;
  title: string;
  message: string;
  type: 'moderation' | 'reservation' | 'payment' | 'system';
  read: boolean;
  createdAt?: unknown;
}

export type UploadQueueStatusCode = 'AVAILABLE' | 'WAITING' | 'UPLOADING' | 'UPLOADED';

export interface UploadQueueReservationItem {
  reservationId: string;
  cycleId: string;
  segmentNumber: number;
  status: UploadQueueStatusCode;
  label: string;
  queuePosition: number | null;
  aheadCount: number;
  isExempt: boolean;
  grantedAt?: string;
}

export interface UploadQueueUnreadNotification {
  id: string;
  reservationId: string;
  segmentNumber: number;
  cycleId: string;
  title: string;
  body: string;
  grantedAt: string;
  read: boolean;
}

export interface VideoLikesSummary {
  videoId: string;
  totalLikes: number;
  viewerHasLiked: boolean;
}

export interface DailyPodiumEntry {
  rank: 1 | 2 | 3;
  medal: 'gold' | 'silver' | 'bronze';
  ownerId: string;
  username: string;
  channelName: string;
  photoUrl?: string;
  totalLikes: number;
  videosCount: number;
  earliestActivityAt: string;
}

export interface DailyWinnerRanking {
  cycleId: string;
  status: 'finalized';
  totalLikesInCycle: number;
  totalParticipants: number;
  podium: DailyPodiumEntry[];
  finalizedAt: string;
  finalizedBy: string;
}

export interface StorageCleanupMetrics {
  pendingCount: number;
  processingCount: number;
  retryingCount: number;
  completedCount: number;
  failedPermanentCount: number;
  protectedSavedCount: number;
  totalBytesFreed: number;
  recentLogs: Array<{
    id: string;
    videoId: string;
    reason: string;
    outcome: string;
    attemptNumber: number;
    createdAt: string;
    errorMessage?: string;
  }>;
}

export interface UploadQueueSnapshot {
  ok: boolean;
  isExempt: boolean;
  activeCycleId?: string;
  lastCompletedTurn?: number;
  windowStart?: number;
  windowEnd?: number;
  maxConcurrentUploads: number;
  activeSlotsUsed: number;
  totalWaitingCount: number;
  notificationsEnabled: boolean;
  unreadNotificationsCount: number;
  unreadNotifications: UploadQueueUnreadNotification[];
  reservations: UploadQueueReservationItem[];
}


