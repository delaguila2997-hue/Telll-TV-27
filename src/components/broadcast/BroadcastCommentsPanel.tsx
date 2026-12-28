import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react';
import {
  collection,
  deleteDoc,
  doc,
  limit,
  onSnapshot,
  query,
  serverTimestamp,
  setDoc,
  where,
  writeBatch,
  increment,
} from 'firebase/firestore';
import { Flag, Send, Trash2 } from 'lucide-react';
import { db } from '../../lib/firebase';
import { apiRequest } from '../../lib/api';
import { useLanguage } from '../../context/LanguageContext';
import type { PublicUserProfile, SegmentCommentItem } from '../../types/telltv';
import type { User } from 'firebase/auth';

function toEpochMs(ts: unknown): number {
  if (!ts) return 0;
  if (typeof ts === 'string' || typeof ts === 'number') {
    const t = new Date(ts).getTime();
    return Number.isFinite(t) ? t : 0;
  }
  if (typeof ts === 'object' && ts !== null) {
    const maybe = ts as { toMillis?: () => number; seconds?: number };
    if (typeof maybe.toMillis === 'function') return maybe.toMillis();
    if (typeof maybe.seconds === 'number') return maybe.seconds * 1000;
  }
  return 0;
}

function mergeAndSortComments(
  existing: SegmentCommentItem[],
  incoming: SegmentCommentItem[],
  targetVideoId: string,
): SegmentCommentItem[] {
  const map = new Map<string, SegmentCommentItem>();
  for (const c of existing) {
    if (c && c.commentId && c.videoId === targetVideoId && c.status === 'active') {
      map.set(c.commentId, c);
    }
  }
  for (const c of incoming) {
    if (!c || !c.commentId || c.videoId !== targetVideoId) continue;
    if (c.status === 'active') {
      map.set(c.commentId, c);
    } else {
      map.delete(c.commentId);
    }
  }
  return Array.from(map.values())
    .sort((a, b) => toEpochMs(b.createdAt) - toEpochMs(a.createdAt))
    .slice(0, 60);
}

export interface BroadcastCommentsController {
  comments: SegmentCommentItem[];
  loading: boolean;
  commentText: string;
  setCommentText: (text: string) => void;
  sendingComment: boolean;
  reportingId: string | null;
  setReportingId: (id: string | null) => void;
  reportReason: string;
  setReportReason: (reason: string) => void;
  commentFeedback: { type: 'ok' | 'err'; text: string } | null;
  submitComment: (e: FormEvent) => Promise<void>;
  deleteComment: (commentId: string) => Promise<void>;
  reportComment: (comment: SegmentCommentItem) => Promise<void>;
}

export function useBroadcastComments(params: {
  authReady: boolean;
  commentTargetId: string;
  cycleId: string;
  segmentNumber: number;
  firebaseUser: User | null;
  publicProfile: PublicUserProfile | null;
}): BroadcastCommentsController {
  const { t } = useLanguage();
  const { authReady, commentTargetId, cycleId, segmentNumber, firebaseUser, publicProfile } = params;
  const [comments, setComments] = useState<SegmentCommentItem[]>([]);
  const [loading, setLoading] = useState(false);
  const [commentText, setCommentText] = useState('');
  const [sendingComment, setSendingComment] = useState(false);
  const [reportingId, setReportingId] = useState<string | null>(null);
  const [reportReason, setReportReason] = useState('');
  const [commentFeedback, setCommentFeedback] = useState<{ type: 'ok' | 'err'; text: string } | null>(null);

  const activeTargetRef = useRef(commentTargetId);
  activeTargetRef.current = commentTargetId;

  useEffect(() => {
    setComments([]);
    setReportingId(null);
    setReportReason('');
    setCommentFeedback(null);

    if (!commentTargetId) {
      setLoading(false);
      return;
    }

    let cancelled = false;
    setLoading(true);

    void apiRequest<{ ok?: boolean; videoId?: string; comments?: SegmentCommentItem[] }>(
      `/api/comments/${encodeURIComponent(commentTargetId)}`,
    )
      .then((res) => {
        if (cancelled || activeTargetRef.current !== commentTargetId) return;
        const list = Array.isArray(res?.comments) ? res.comments : [];
        setComments((prev) => mergeAndSortComments(prev, list, commentTargetId));
      })
      .catch(() => {
        // Non-fatal
      })
      .finally(() => {
        if (!cancelled && activeTargetRef.current === commentTargetId) {
          setLoading(false);
        }
      });

    if (!authReady) {
      return () => {
        cancelled = true;
      };
    }

    const q = query(
      collection(db, 'comments'),
      where('videoId', '==', commentTargetId),
      where('status', '==', 'active'),
      limit(50),
    );

    const unsub = onSnapshot(
      q,
      (snap) => {
        if (cancelled || activeTargetRef.current !== commentTargetId) return;
        const fsItems = snap.docs.map((d) => d.data() as SegmentCommentItem);
        setComments((prev) => mergeAndSortComments(prev, fsItems, commentTargetId));
        setLoading(false);
      },
      () => {
        // Non-fatal
      },
    );

    return () => {
      cancelled = true;
      unsub();
    };
  }, [authReady, commentTargetId]);

  const submitComment = useCallback(
    async (e: FormEvent) => {
      e.preventDefault();
      e.stopPropagation();

      const trimmed = commentText.trim().slice(0, 500);
      if (!trimmed || !commentTargetId || sendingComment) return;

      if (!firebaseUser || !firebaseUser.emailVerified || !publicProfile) {
        setCommentFeedback({
          type: 'err',
          text: t.comments.signInToComment,
        });
        return;
      }

      const targetAtSubmit = commentTargetId;
      const clientCommentId = `cmt_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;

      setSendingComment(true);
      setCommentFeedback(null);

      try {
        const res = await apiRequest<{ ok?: boolean; comment?: SegmentCommentItem }>('/api/comments', {
          method: 'POST',
          requireAuth: true,
          body: JSON.stringify({
            commentId: clientCommentId,
            videoId: targetAtSubmit,
            cycleId,
            segmentNumber,
            text: trimmed,
          }),
        });

        const created: SegmentCommentItem = res?.comment || {
          commentId: clientCommentId,
          videoId: targetAtSubmit,
          cycleId,
          segmentNumber,
          authorId: firebaseUser.uid,
          authorUsername: publicProfile.username,
          authorPhotoUrl: publicProfile.photoUrl || '',
          text: trimmed,
          status: 'active',
          reportCount: 0,
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
        };

        if (activeTargetRef.current === targetAtSubmit) {
          setComments((prev) => mergeAndSortComments([created, ...prev], [], targetAtSubmit));
        }
        setCommentText('');

        try {
          await setDoc(doc(db, 'comments', created.commentId), {
            commentId: created.commentId,
            videoId: targetAtSubmit,
            cycleId: cycleId || '',
            segmentNumber: segmentNumber || 1,
            authorId: firebaseUser.uid,
            authorUsername: publicProfile.username,
            authorPhotoUrl: publicProfile.photoUrl || '',
            text: trimmed,
            status: 'active',
            reportCount: 0,
            createdAt: serverTimestamp(),
            updatedAt: serverTimestamp(),
          });
        } catch {
          // Server SQLite already persisted the comment
        }
      } catch (err) {
        setCommentFeedback({
          type: 'err',
          text: err instanceof Error ? err.message : t.comments.publishError,
        });
      } finally {
        setSendingComment(false);
      }
    },
    [
      commentTargetId,
      commentText,
      cycleId,
      firebaseUser,
      publicProfile,
      segmentNumber,
      sendingComment,
      t.comments.publishError,
      t.comments.signInToComment,
    ],
  );

  const deleteComment = useCallback(
    async (commentId: string) => {
      setCommentFeedback(null);
      try {
        await apiRequest(`/api/comments/${encodeURIComponent(commentId)}`, {
          method: 'DELETE',
          requireAuth: true,
        });
        setComments((prev) => prev.filter((c) => c.commentId !== commentId));

        try {
          await deleteDoc(doc(db, 'comments', commentId));
        } catch {
          // Ignore if comment only existed in SQLite or was already purged
        }
      } catch (err) {
        setCommentFeedback({
          type: 'err',
          text: err instanceof Error ? err.message : t.comments.deleteError,
        });
      }
    },
    [t.comments.deleteError],
  );

  const reportComment = useCallback(
    async (comment: SegmentCommentItem) => {
      if (!firebaseUser || !firebaseUser.emailVerified) {
        setCommentFeedback({
          type: 'err',
          text: t.comments.signInToReport,
        });
        return;
      }
      const cleanReason = reportReason.trim().slice(0, 300);
      if (cleanReason.length < 3) {
        setCommentFeedback({
          type: 'err',
          text: t.comments.reportMinLength,
        });
        return;
      }

      setCommentFeedback(null);
      try {
        const res = await apiRequest<{ ok?: boolean; report?: { reportId: string } }>(
          `/api/comments/${encodeURIComponent(comment.commentId)}/report`,
          {
            method: 'POST',
            requireAuth: true,
            body: JSON.stringify({ reason: cleanReason }),
          },
        );

        try {
          const batch = writeBatch(db);
          const repId = res?.report?.reportId || `rep_${Date.now()}`;
          batch.set(doc(db, 'comment_reports', repId), {
            reportId: repId,
            commentId: comment.commentId,
            videoId: comment.videoId,
            reporterId: firebaseUser.uid,
            reason: cleanReason,
            status: 'pending',
            createdAt: serverTimestamp(),
            updatedAt: serverTimestamp(),
          });
          batch.update(doc(db, 'comments', comment.commentId), {
            reportCount: increment(1),
            updatedAt: serverTimestamp(),
          });
          await batch.commit();
        } catch {
          // Server already stored report
        }

        setReportingId(null);
        setReportReason('');
        setCommentFeedback({
          type: 'ok',
          text: t.comments.reportedSuccess,
        });
      } catch (err) {
        setCommentFeedback({
          type: 'err',
          text: err instanceof Error ? err.message : t.comments.reportError,
        });
      }
    },
    [
      firebaseUser,
      reportReason,
      t.comments.reportError,
      t.comments.reportMinLength,
      t.comments.reportedSuccess,
      t.comments.signInToReport,
    ],
  );

  return {
    comments,
    loading,
    commentText,
    setCommentText,
    sendingComment,
    reportingId,
    setReportingId,
    reportReason,
    setReportReason,
    commentFeedback,
    submitComment,
    deleteComment,
    reportComment,
  };
}

interface BroadcastCommentsPanelProps {
  controller: BroadcastCommentsController;
  compactMobile: boolean;
  firebaseUser: User | null;
  publicProfile: PublicUserProfile | null;
  onOpenPublicProfile: (uid: string) => void;
}

export function BroadcastCommentsPanel({
  controller,
  compactMobile,
  firebaseUser,
  publicProfile,
  onOpenPublicProfile,
}: BroadcastCommentsPanelProps) {
  const { t } = useLanguage();
  const {
    comments,
    loading,
    commentText,
    setCommentText,
    sendingComment,
    reportingId,
    setReportingId,
    reportReason,
    setReportReason,
    commentFeedback,
    submitComment,
    deleteComment,
    reportComment,
  } = controller;

  return (
    <div
      className="space-y-2.5"
      onClick={(e) => e.stopPropagation()}
      onTouchStart={(e) => e.stopPropagation()}
      onPointerDown={(e) => e.stopPropagation()}
    >
      {commentFeedback && (
        <p
          className={`text-[11px] ${
            commentFeedback.type === 'err' ? 'text-red-300' : 'text-emerald-300'
          }`}
        >
          {commentFeedback.text}
        </p>
      )}

      {firebaseUser && firebaseUser.emailVerified && publicProfile ? (
        <form onSubmit={(e) => void submitComment(e)} className="flex items-center gap-2">
          <input
            type="text"
            data-tour="live-comment-input"
            autoComplete="off"
            enterKeyHint="send"
            maxLength={500}
            value={commentText}
            onChange={(e) => setCommentText(e.target.value)}
            onKeyDown={(e) => e.stopPropagation()}
            onFocus={(e) => e.stopPropagation()}
            placeholder={t.comments.placeholder}
            className={`flex-1 rounded-xl px-3 text-white focus:outline-none focus:border-red-400 ${
              compactMobile
                ? 'min-h-[38px] text-xs bg-black/20 border border-white/25 placeholder:text-white/75 focus:bg-black/30 [text-shadow:0_1px_2px_rgba(0,0,0,0.95)]'
                : 'min-h-[42px] text-sm bg-zinc-950/90 border border-zinc-700/80 placeholder:text-zinc-500'
            }`}
          />
          <button
            type="submit"
            disabled={sendingComment || !commentText.trim()}
            aria-label={t.comments.sendAria}
            className={`rounded-xl text-white flex items-center justify-center disabled:opacity-40 shrink-0 ${
              compactMobile
                ? 'min-h-[38px] min-w-[38px] bg-red-600/85 hover:bg-red-500 border border-white/20'
                : 'min-h-[42px] min-w-[42px] bg-red-600 hover:bg-red-500'
            }`}
          >
            <Send className="w-4 h-4" />
          </button>
        </form>
      ) : (
        <p className={`text-[11px] ${compactMobile ? 'text-white/85' : 'text-zinc-400'}`}>
          {t.comments.signInToComment}
        </p>
      )}

      <div
        className={`space-y-2 overflow-y-auto pr-1 ${
          compactMobile ? 'max-h-[min(8.5rem,24dvh)]' : 'max-h-60'
        }`}
      >
        {loading && comments.length === 0 ? (
          <p className={`text-xs py-1.5 ${compactMobile ? 'text-white/80' : 'text-zinc-500'}`}>
            {t.comments.loading}
          </p>
        ) : comments.length === 0 ? (
          <p className={`text-xs py-1.5 ${compactMobile ? 'text-white/80' : 'text-zinc-500'}`}>
            {t.comments.empty}
          </p>
        ) : (
          comments.map((c) => (
            <div
              key={c.commentId}
              className={`pb-2 last:border-0 space-y-1 ${
                compactMobile ? 'border-b border-white/15' : 'border-b border-zinc-800/70'
              }`}
            >
              <div className="flex items-center justify-between gap-2">
                <button
                  type="button"
                  onClick={() => onOpenPublicProfile(c.authorId)}
                  className="text-xs font-semibold text-white hover:underline"
                >
                  @{c.authorUsername}
                </button>
                <div className="flex items-center gap-1">
                  {firebaseUser?.uid === c.authorId && (
                    <button
                      type="button"
                      onClick={() => void deleteComment(c.commentId)}
                      aria-label={t.comments.deleteAria}
                      className={`min-h-[28px] min-w-[28px] flex items-center justify-center hover:text-red-400 ${
                        compactMobile ? 'text-white/80' : 'text-zinc-400'
                      }`}
                    >
                      <Trash2 className="w-3.5 h-3.5" />
                    </button>
                  )}
                  {firebaseUser && firebaseUser.uid !== c.authorId && (
                    <button
                      type="button"
                      onClick={() =>
                        setReportingId(reportingId === c.commentId ? null : c.commentId)
                      }
                      aria-label={t.comments.reportAria}
                      className={`min-h-[28px] min-w-[28px] flex items-center justify-center hover:text-amber-300 ${
                        compactMobile ? 'text-white/80' : 'text-zinc-400'
                      }`}
                    >
                      <Flag className="w-3.5 h-3.5" />
                    </button>
                  )}
                </div>
              </div>
              <p className={`text-xs break-words ${compactMobile ? 'text-white/95' : 'text-zinc-200'}`}>
                {c.text}
              </p>
              {reportingId === c.commentId && (
                <div className="flex items-center gap-2 pt-1">
                  <input
                    type="text"
                    value={reportReason}
                    onChange={(e) => setReportReason(e.target.value)}
                    onKeyDown={(e) => e.stopPropagation()}
                    onFocus={(e) => e.stopPropagation()}
                    placeholder={t.comments.reportReasonPlaceholder}
                    className={`flex-1 min-h-[32px] rounded-lg px-2 text-xs text-white ${
                      compactMobile
                        ? 'bg-black/30 border border-white/25 placeholder:text-white/70'
                        : 'bg-zinc-950 border border-zinc-700'
                    }`}
                  />
                  <button
                    type="button"
                    onClick={() => void reportComment(c)}
                    className="min-h-[32px] px-2.5 rounded-lg bg-amber-600 text-xs font-semibold text-white"
                  >
                    {t.comments.reportBtn}
                  </button>
                </div>
              )}
            </div>
          ))
        )}
      </div>
    </div>
  );
}
