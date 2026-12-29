export type Language = 'en' | 'es';

export const DEFAULT_LANGUAGE: Language = 'en';
export const LANGUAGE_STORAGE_KEY = 'telltv_lang';

type LanguageListener = (lang: Language) => void;
const listeners = new Set<LanguageListener>();

export function normalizeLanguage(raw: unknown): Language {
  return raw === 'es' ? 'es' : 'en';
}

export function getStoredLanguage(): Language {
  if (typeof window === 'undefined') return DEFAULT_LANGUAGE;
  try {
    const saved = window.localStorage.getItem(LANGUAGE_STORAGE_KEY);
    if (saved === 'es' || saved === 'en') {
      return saved;
    }
  } catch {
    // Ignore storage access errors
  }
  return DEFAULT_LANGUAGE;
}

export function hasStoredLanguage(): boolean {
  if (typeof window === 'undefined') return false;
  try {
    const saved = window.localStorage.getItem(LANGUAGE_STORAGE_KEY);
    return saved === 'en' || saved === 'es';
  } catch {
    return false;
  }
}

export function saveStoredLanguage(lang: Language): void {
  const normalized = normalizeLanguage(lang);
  if (typeof window !== 'undefined') {
    try {
      window.localStorage.setItem(LANGUAGE_STORAGE_KEY, normalized);
    } catch {
      // Ignore storage access errors
    }
    if (typeof document !== 'undefined') {
      document.documentElement.lang = normalized;
      document.title =
        normalized === 'es'
          ? 'TELL TV — Canal Mundial de Televisión Digital'
          : 'TELL TV — Global Digital Television Channel';
    }
  }
  for (const listener of listeners) {
    try {
      listener(normalized);
    } catch {
      // Ignore listener errors
    }
  }
}

export function subscribeLanguageChange(fn: LanguageListener): () => void {
  listeners.add(fn);
  return () => {
    listeners.delete(fn);
  };
}

export function formatViewerCount(count: number, lang: Language): string {
  const safe = Math.max(0, Math.floor(Number.isFinite(count) ? count : 0));
  return new Intl.NumberFormat(lang === 'es' ? 'es' : 'en-US').format(safe);
}

export function translateVideoStatusLabel(
  status: string,
  displayStatusLabel: string | undefined,
  lang: Language,
): string {
  if (lang === 'es') {
    if (displayStatusLabel) return displayStatusLabel;
    if (status === 'saved') return 'Guardado';
    if (status === 'pending_broadcast') return 'Pendiente de transmisión';
    if (status === 'scheduled' || status === 'approved') return 'Programado';
    if (status === 'broadcasted') return 'Transmitido';
    if (status === 'cancelled') return 'Cancelado';
    if (status === 'rejected') return 'Rechazado';
    if (status === 'expired') return 'Expirado';
    if (status === 'pending_review') return 'En revisión';
    if (status === 'processing') return 'Procesando';
    if (status === 'uploading') return 'Subiendo';
    return status;
  }

  // English translations covering raw status and Spanish displayStatusLabel from backend
  const raw = (displayStatusLabel || '').trim().toLowerCase();
  if (status === 'saved' || raw === 'guardado') return 'Saved';
  if (status === 'pending_broadcast' || raw === 'pendiente de transmisión') return 'Pending broadcast';
  if (status === 'scheduled' || status === 'approved' || raw === 'programado') return 'Scheduled';
  if (status === 'broadcasted' || raw === 'transmitido') return 'Broadcasted';
  if (status === 'cancelled' || raw === 'cancelado') return 'Cancelled';
  if (status === 'rejected' || raw === 'rechazado') return 'Rejected';
  if (status === 'expired' || raw === 'expirado') return 'Expired';
  if (status === 'pending_review' || raw === 'en revisión') return 'Pending review';
  if (status === 'processing' || raw === 'procesando') return 'Processing';
  if (status === 'uploading' || raw === 'subiendo') return 'Uploading';
  return status;
}

export function translateReservationStatus(status: string, lang: Language): string {
  if (lang === 'es') {
    switch (status) {
      case 'reserved_pending_video':
        return 'Falta subir video';
      case 'pending_review':
        return 'En revisión';
      case 'approved':
      case 'scheduled':
        return 'Programado';
      case 'broadcasted':
        return 'Transmitido';
      case 'cancelled':
        return 'Cancelado';
      case 'rejected':
        return 'Rechazado';
      case 'expired':
        return 'Expirado';
      default:
        return status;
    }
  }
  switch (status) {
    case 'reserved_pending_video':
      return 'Pending video upload';
    case 'pending_review':
      return 'Pending review';
    case 'approved':
    case 'scheduled':
      return 'Scheduled';
    case 'broadcasted':
      return 'Broadcasted';
    case 'cancelled':
      return 'Cancelled';
    case 'rejected':
      return 'Rejected';
    case 'expired':
      return 'Expired';
    default:
      return status;
  }
}

export interface TranslationDictionary {
  common: {
    back: string;
    close: string;
    cancel: string;
    save: string;
    saving: string;
    retry: string;
    processing: string;
    loading: string;
    done: string;
    edit: string;
    delete: string;
    refresh: string;
    refreshing: string;
    languageNameEn: string;
    languageNameEs: string;
    languageLabel: string;
    signIn: string;
    signOut: string;
    minutes3: string;
    minutes1Short: string;
  };
  nav: {
    live: string;
    slots: string;
    profile: string;
    reserveSlot: string;
    creatorConsole: string;
    openCreatorMobile: string;
  };
  errorBoundary: {
    title: string;
    reload: string;
  };
  welcome: {
    splashTagline: string;
    overline: string;
    headline: string;
    description: string;
    createUser: string;
    signIn: string;
    watchLive: string;
  };
  auth: {
    verifyTitle: string;
    verifyDescPrefix: string;
    verifyDescSuffix: string;
    verifyAlready: string;
    verifyResend: string;
    verifyResent: string;
    verifyResendError: string;
    verifyNotYet: string;
    verifyError: string;
    signOutGoLogin: string;
    signOutGoWelcome: string;
    watchWithoutVerify: string;
    pendingDeleteTitle: string;
    pendingDeleteDesc: string;
    completeDeletionBtn: string;
    completingDeletion: string;
    confirmGoogleDelete: string;
    sendSmsConfirm: string;
    confirmAndCompleteDelete: string;
    currentPassConfirmPlaceholder: string;
    smsCodePlaceholder: string;
    smsSentInfo: string;
    pendingStillRemaining: string;
    couldNotCompleteDeletion: string;
    termsUpdateTitle: string;
    currentSessionLabel: string;
    termsUpdateDesc: string;
    acceptTermsVersionPrefix: string;
    continueBtn: string;
    signOutSwitchAccount: string;
    completeProfileTitle: string;
    createUserTitle: string;
    completeProfileDesc: string;
    registerEmailDesc: string;
    emailLabel: string;
    emailPlaceholder: string;
    passwordMinLabel: string;
    passwordChoosePlaceholder: string;
    togglePasswordAria: string;
    fullNamePrivateLabel: string;
    fullNamePlaceholder: string;
    uniqueUsernameLabel: string;
    checkingAvailability: string;
    availableChannelPrefix: string;
    usernameTaken: string;
    usernameInvalidFormat: string;
    countryCodeLabel: string;
    phoneLabel: string;
    phonePlaceholder: string;
    locationLabel: string;
    locationPlaceholder: string;
    termsHeaderSuffix: string;
    acceptTermsCheckbox: string;
    orDivider: string;
    continueWithGoogle: string;
    alreadyHaveAccount: string;
    exploreWithoutProfile: string;
    loginTitle: string;
    loginSubtitle: string;
    loginTabEmail: string;
    loginTabUsername: string;
    loginTabPhone: string;
    usernamePlaceholder: string;
    passwordPlaceholder: string;
    forgotPassword: string;
    validating: string;
    enterTellTv: string;
    newToTellTv: string;
    createUserLink: string;
    recoveryTitle: string;
    recoverySubtitle: string;
    recoveryTabEmail: string;
    recoveryTabPhone: string;
    recoveryEmailPlaceholder: string;
    sending: string;
    sendVerification: string;
    otpPlaceholder: string;
    verifyCodeBtn: string;
    backToSignIn: string;
    retryFirestore: string;
    validationFullName: string;
    validationUsername: string;
    validationUsernameTaken: string;
    validationLocation: string;
    validationEmail: string;
    validationPassword: string;
    validationTerms: string;
    validationIdentifierPassword: string;
    googleNotEnabled: string;
    verifyEmailSentInfo: string;
    recoveryEmailSentInfo: string;
    codeSentInfo: string;
    invalidCodeError: string;
    googleFallbackError: string;
    createAccountFallbackError: string;
    saveProfileFallbackError: string;
    loginFallbackError: string;
    recoveryFallbackError: string;
    termsSaveFallbackError: string;
    firestoreUsernamesBlocked: string;
  };
  broadcast: {
    cycleTransitionBadge: string;
    dailyCloseTitle: string;
    dailyCloseDesc: string;
    videoLoadInterrupted: string;
    retrySignal: string;
    contentCompletedWaiting: string;
    availableBroadcastSlot: string;
    slotLabel: string;
    syncingSignal: string;
    reserveASlot: string;
    emptySlotStepsTitle: string;
    emptySlotStep1: string;
    emptySlotStep2: string;
    emptySlotStep3: string;
    emptySlotStep4: string;
    loadingStream: string;
    globalSignalSubtitle: string;
    showComments: string;
    hideComments: string;
    commentsLabel: string;
    broadcastCommentsTitle: string;
    closingLabel: string;
    muteAudio: string;
    unmuteAudio: string;
    enterFullscreen: string;
    exitFullscreen: string;
    activeViewersAria: string;
    activeViewersTooltip: string;
    synchronizedSignalTitle: string;
    synchronizedSignalDesc: string;
    viewAvailableSlots: string;
    ownerOnlyBadge: string;
    ownerOnlyTitle: string;
    ownerOnlySubtitle: string;
    ownerOnlyAria: string;
    goToTikTokLive: string;
    privateOwnerBadge: string;
    syncErrorFallback: string;
    likeBtn: string;
    likedBtn: string;
    likesLabel: string;
    signInToLike: string;
    podiumTitle: string;
    podiumSubtitle: string;
    podiumEmpty: string;
    podiumLikesLabel: string;
    rank1Label: string;
    rank2Label: string;
    rank3Label: string;
    p2pVerifyingTitle: string;
    p2pStageSignaling: string;
    p2pStageDiscovering: string;
    p2pStageNegotiating: string;
    p2pStageIceDirect: string;
    p2pStageOpeningChannel: string;
    p2pStagePinging: string;
    p2pStageDownloading: string;
    p2pBlockedMessage: string;
  };
  comments: {
    signInToComment: string;
    signInToReport: string;
    reportMinLength: string;
    reportedSuccess: string;
    reportError: string;
    publishError: string;
    deleteError: string;
    placeholder: string;
    sendAria: string;
    loading: string;
    empty: string;
    deleteAria: string;
    reportAria: string;
    reportReasonPlaceholder: string;
    reportBtn: string;
  };
  turnos: {
    title: string;
    subtitle: string;
    transitionBanner: string;
    guestBanner: string;
    alreadyReservedBanner: string;
    activeCycleBanner: string;
    myReservationTitle: string;
    privateOnlyYou: string;
    statusLabel: string;
    uploadVideoBtn: string;
    previewBtn: string;
    broadcastedBadge: string;
    todaysCycle: string;
    availableCountLabel: string;
    firstAvailableBtn: string;
    allAvailableTab: string;
    rangePrefix: string;
    transitionEmptyTitle: string;
    transitionEmptyDesc: string;
    noSlotsInRange: string;
    remainingCycleSuffix: string;
    viewAllAvailableBtn: string;
    liveNowBadge: string;
    dailyLimitReached: string;
    availableStatus: string;
    reservingBtn: string;
    reserveBtn: string;
    dailyLimitBtn: string;
    limitAlreadyActiveErr: string;
    reserveSuccessPrefix: string;
    reserveSuccessSuffix: string;
    reserveErrorFallback: string;
    cancelSuccess: string;
    cancelErrorFallback: string;
    loadErrorFallback: string;
    closePreviewAria: string;
    uploadQueueBannerTitle: string;
    uploadQueueBannerDesc: string;
    uploadQueueStep1: string;
    uploadQueueStep2: string;
    uploadQueueStep3: string;
    queueStatusAvailable: string;
    queueStatusWaiting: string;
    queueStatusUploading: string;
    queueStatusUploaded: string;
    queuePositionLabel: string;
    activeUploadsLabel: string;
    waitingNote: string;
    waitingBtnDisabled: string;
    reservedWaitingToastPrefix: string;
    reservedWaitingToastMiddle: string;
    reservedWaitingToastSuffix: string;
    bellTitle: string;
    bellEnableBtn: string;
    bellEnabledBadge: string;
    bellDisabledBadge: string;
    bellOptionalHint: string;
    bellPermissionDeniedHint: string;
    bellPushReadyHint: string;
    bellPushMissingVapidHint: string;
    bellPushUnsupportedHint: string;
    bellPushErrorHint: string;
    turnReadyTitle: string;
    turnReadyBody: string;
    dismissAlertBtn: string;
    prepareCompressBtn: string;
    waitingCanCompressNote: string;
    recommendationBadgeDuration: string;
    recommendationBadgeSize: string;
    recommendationNotice: string;
  };
  upload: {
    modalTitlePrefix: string;
    slotMaxDurationHint: string;
    dropzonePrompt: string;
    dropzoneFormats: string;
    galleryPermissionHint: string;
    verifyingVideo: string;
    changeGalleryVideo: string;
    chooseFromGallery: string;
    containerReady: string;
    titleLabel: string;
    titlePlaceholder: string;
    submitBtn: string;
    uploadingTitle: string;
    compressingTitle: string;
    schedulingTitle: string;
    keepWindowOpen: string;
    uploadingPercent: string;
    compressingPercent: string;
    compressionPassLabel: string;
    largeVideoAutoCompressHint: string;
    compressionSavedSummaryPrefix: string;
    resumedFromPrefix: string;
    interruptedAtPrefix: string;
    couldNotCompleteUpload: string;
    retryResumeBtn: string;
    chooseAnotherVideo: string;
    couldNotScheduleTitle: string;
    scheduledTitle: string;
    tempFileRemoved: string;
    scheduledSummaryPrefix: string;
    scheduledSummarySuffix: string;
    emptyFileErr: string;
    maxSizeErr: string;
    incompatibleFormatErr: string;
    durationExceededErrPrefix: string;
    durationExceededErrSuffix: string;
    missingTitleErr: string;
    uploadingStatus: string;
    optimizingStatus: string;
    uploadingStorageStatus: string;
    uploadingStoragePercent: string;
    publishingTurnStatus: string;
    preparingP2pStatus: string;
    publishedPendingSeedTitle: string;
    publishedPendingSeedDesc: string;
    retryPrepareP2pBtn: string;
    uploadErrorFallback: string;
    fileReferenceExpiredErr: string;
    reselectSameVideoBtn: string;
    queueLockedWarning: string;
    stepCompressHeader: string;
    stepUploadHeader: string;
    compressBtn: string;
    recompressBtn: string;
    saveToGalleryBtn: string;
    savingToGallery: string;
    uploadVideoBtn: string;
    originalSizeLabel: string;
    compressedSizeLabel: string;
    savedToGalleryConfirmed: string;
    savedViaDownloadFallback: string;
    saveCancelled: string;
    readyToSelectHint: string;
    selectCompressedPrompt: string;
    chooseCompressedBtn: string;
    compressedValidReady: string;
    compressedTooLargeErr: string;
    compressedTooLargeWarning: string;
    compressedMismatchOriginalErr: string;
    waitingUploadDisabledHint: string;
    queueUnlockedReadyHint: string;
    preparingUploadForCompress: string;
  };
  profile: {
    guestTitle: string;
    guestDesc: string;
    guestBtn: string;
    channelUnavailable: string;
    settingsAria: string;
    changePhotoTitle: string;
    publicChannelLabel: string;
    followersLabel: string;
    followingBtn: string;
    followBtn: string;
    biographyLabel: string;
    bioPlaceholder: string;
    noBioYet: string;
    myScheduledVideosTitle: string;
    noScheduledVideos: string;
    noSlotLabel: string;
    watchBtn: string;
    bioUpdated: string;
    bioUpdateError: string;
    bioPermissionError: string;
    invalidImageFormat: string;
    uploadingPhotoStatus: string;
    avatarBucketNotFound: string;
    photoUpdated: string;
    photoUploadError: string;
    followError: string;
    followPermissionError: string;
    followBusy: string;
    followLoginRequired: string;
    followTurnChanged: string;
    followersListTitle: string;
    followersListEmpty: string;
    followersListError: string;
    followersListClose: string;
    connectError: string;
    permissionError: string;
    loadError: string;
  };
  settings: {
    title: string;
    closeAria: string;
    languageSectionTitle: string;
    languageSectionDesc: string;
    languageSaved: string;
    languageSaveError: string;
    menuAccount: string;
    menuUsername: string;
    menuPersonal: string;
    menuPassword: string;
    menuPrivacy: string;
    menuNotifications: string;
    menuTerms: string;
    menuHelp: string;
    menuDelete: string;
    usernameLabel: string;
    autoPublicChannelLabel: string;
    emailLabel: string;
    usernameChangeDescPrefix: string;
    checkAndUpdateBtn: string;
    updatingBtn: string;
    sameUsernameErr: string;
    invalidUsernameErr: string;
    usernameUnavailableErr: string;
    usernameUpdatedPrefix: string;
    fullNamePlaceholder: string;
    locationPlaceholder: string;
    savePersonalBtn: string;
    personalSaved: string;
    personalSaveError: string;
    passwordDesc: string;
    currentPasswordPlaceholder: string;
    newPasswordPlaceholder: string;
    updatePasswordBtn: string;
    passwordTooShortErr: string;
    passwordUpdated: string;
    passwordUpdateError: string;
    privacyPublicChannelToggle: string;
    savePrivacyBtn: string;
    adPrivacyOptionsBtn: string;
    adPrivacyOptionsError: string;
    notifAlertsToggle: string;
    savePreferenceBtn: string;
    recentNotificationsTitle: string;
    noNotifications: string;
    preferencesUpdated: string;
    preferencesSaveError: string;
    acceptedVersionLabel: string;
    helpScheduleTitle: string;
    helpScheduleBody: string;
    helpLimitTitle: string;
    helpLimitBody: string;
    helpUploadTitle: string;
    helpUploadBody: string;
    deleteWarning: string;
    deleteKeyword: string;
    deletePlaceholder: string;
    confirmDeleteAccountBtn: string;
    deletingAccountBtn: string;
    reauthRequiredTitle: string;
    reauthPasswordDesc: string;
    confirmPassDeleteBtn: string;
    verifyingDeletingBtn: string;
    reauthGoogleDesc: string;
    confirmGoogleDeleteBtn: string;
    reauthPhoneDesc: string;
    smsCodePlaceholder: string;
    verifyCodeDeleteBtn: string;
    sendSmsConfirmBtn: string;
  };
  creator: {
    booting: string;
    consoleBadge: string;
    deniedTitle: string;
    authTitle: string;
    deniedDesc: string;
    authDesc: string;
    adminEmailPlaceholder: string;
    passwordPlaceholder: string;
    verifying: string;
    enterEmailPassword: string;
    signInWithGoogle: string;
    backToTellTv: string;
    navOverview: string;
    navCalendar: string;
    navScheduledVideos: string;
    navUsers: string;
    navReservations: string;
    navComments: string;
    navIncidents: string;
    navDiagnostics: string;
    viewTellTv: string;
    slotShort: string;
    kpiActiveReservations: string;
    kpiAdminVideos: string;
    kpiActiveUsers: string;
    kpiOpenIncidents: string;
    officialCycleStateTitle: string;
    cycleLabel: string;
    phaseLabel: string;
    phaseLive: string;
    phaseTransition: string;
    currentSlotLabel: string;
    videoStorageLabel: string;
    supabaseConnected: string;
    localBackup: string;
    recentActivityTitle: string;
    privateCalendarTitle: string;
    privateCalendarDesc: string;
    prevMonthAria: string;
    nextMonthAria: string;
    weekdays: [string, string, string, string, string, string, string];
    todayBadge: string;
    availShort: string;
    resShort: string;
    selectedDayLabel: string;
    showingSlotsCount: string;
    filterAll: string;
    filterAvailable: string;
    filterOccupied: string;
    filterAdminOnly: string;
    all479: string;
    colSlot: string;
    colDateSchedule: string;
    colStatus: string;
    colCreatorVideo: string;
    colActions: string;
    expiredStatus: string;
    availableStatus: string;
    reservingBtn: string;
    reserveAdminBtn: string;
    viewBtn: string;
    rescheduleBtn: string;
    scheduledVideosTitle: string;
    scheduledVideosDesc: string;
    closeFormBtn: string;
    uploadVideoBtn: string;
    newAdminVideoTitle: string;
    titleLabel: string;
    titlePlaceholder: string;
    videoFileLabel: string;
    saveWithoutDate: string;
    scheduleDirect: string;
    cycleDateLabel: string;
    slotNumberLabel: string;
    uploadingPct: string;
    compressingPct: string;
    savingStorageLabel: string;
    uploadingOptimizingBtn: string;
    uploadAndScheduleBtn: string;
    uploadAndSaveBtn: string;
    noVideosInCategory: string;
    noDateAssigned: string;
    replacingPrivatePct: string;
    editScheduleBtn: string;
    replaceBtn: string;
    confirmDeleteBtn: string;
    deleteBtn: string;
    usersCountLabel: string;
    colUser: string;
    colPublicChannel: string;
    colFullName: string;
    colAction: string;
    suspendBtn: string;
    reactivateBtn: string;
    colCycleSlot: string;
    colOrigin: string;
    originAdmin: string;
    originUser: string;
    reportedCommentsTitle: string;
    noReportedComments: string;
    reportReasonLabel: string;
    commentAuthorLabel: string;
    unknownAuthor: string;
    unavailableText: string;
    removeCommentBtn: string;
    dismissBtn: string;
    registerIncidentTitle: string;
    incidentTitlePlaceholder: string;
    catBroadcast: string;
    catSecurity: string;
    catSystem: string;
    sevLow: string;
    sevMedium: string;
    sevHigh: string;
    sevCritical: string;
    incidentDescPlaceholder: string;
    registerIncidentBtn: string;
    incidentsTitle: string;
    noIncidents: string;
    resolveBtn: string;
    resolvedBadge: string;
    activityLogTitle: string;
    diagnosticsTitle: string;
    diagnosticsDesc: string;
    analyzingBtn: string;
    liveScanBtn: string;
    repairingBtn: string;
    safeRepairBtn: string;
    queuePending: string;
    queueInProgress: string;
    queueCompleted: string;
    queueFailed: string;
    queueIntervention: string;
    integratedSubsystemsTitle: string;
    overallStatusLabel: string;
    inconsistenciesTitle: string;
    noInconsistencies: string;
    requiresInterventionBadge: string;
    autoRepairableBadge: string;
    syncQueueTitle: string;
    noQueueTasks: string;
    rescheduleModalTitle: string;
    currentSlotPrefix: string;
    newDateLabel: string;
    saveChangeBtn: string;
    editVideoModalTitle: string;
    scheduleRescheduleOpt: string;
    keepInLibraryOpt: string;
    dateLabel: string;
    saveChangesBtn: string;
    savedInLibrary: string;
    avatarStorageTitle: string;
    avatarStorageDesc: string;
    avatarBucketReady: string;
    avatarBucketMissing: string;
    avatarBucketLabel: string;
    avatarVideoBucketLabel: string;
    avatarVisibilityLabel: string;
    avatarVisibilityPrivate: string;
    avatarVisibilityPublic: string;
    avatarSupabaseCountLabel: string;
    avatarRecoverableCountLabel: string;
    avatarOAuthCountLabel: string;
    avatarMigrateBtn: string;
    avatarMigrateOAuthBtn: string;
    avatarMigratingBtn: string;
    avatarMigrationSummaryPrefix: string;
    storageMetricsTitle: string;
    storageBytesFreed: string;
    storagePending: string;
    storageProcessing: string;
    storageVerifiedDeleted: string;
    storagePermanentFailed: string;
    storageProtectedSaved: string;
  };
}

export const TRANSLATIONS: Record<Language, TranslationDictionary> = {
  en: {
    common: {
      back: 'Back',
      close: 'Close',
      cancel: 'Cancel',
      save: 'Save',
      saving: 'Saving...',
      retry: 'Retry',
      processing: 'Processing...',
      loading: 'Loading...',
      done: 'Done',
      edit: 'Edit',
      delete: 'Delete',
      refresh: 'Refresh',
      refreshing: 'Refreshing...',
      languageNameEn: 'English',
      languageNameEs: 'Español',
      languageLabel: 'Language',
      signIn: 'Sign in',
      signOut: 'Sign out',
      minutes3: '1 minute',
      minutes1Short: '1 min',
    },
    nav: {
      live: 'Live',
      slots: 'Slots',
      profile: 'Profile',
      reserveSlot: 'Reserve slot',
      creatorConsole: 'TELL TV CREATOR',
      openCreatorMobile: 'Open TELL TV CREATOR (Admin)',
    },
    errorBoundary: {
      title: 'An unexpected error occurred',
      reload: 'Reload app',
    },
    welcome: {
      splashTagline: 'Global digital television channel on a synchronized broadcast.',
      overline: 'Global vertical signal · Synchronized daily schedule',
      headline: 'One shared broadcast schedule for the entire world.',
      description:
        'Tune into the live broadcast, reserve your 1-minute slot across 1,437 daily spaces, and publish directly from your gallery.',
      createUser: 'CREATE ACCOUNT',
      signIn: 'SIGN IN',
      watchLive: 'Watch live broadcast',
    },
    auth: {
      verifyTitle: 'Verify your email',
      verifyDescPrefix: 'We sent a confirmation link to',
      verifyDescSuffix: 'Open it and then tap confirm below.',
      verifyAlready: 'I verified my email',
      verifyResend: 'Resend verification email',
      verifyResent: 'Verification email resent.',
      verifyResendError: 'Could not resend verification email.',
      verifyNotYet: 'Your email still shows as unverified. Check your inbox or spam folder and tap again.',
      verifyError: 'Error verifying email.',
      signOutGoLogin: 'Sign out and go to Sign in',
      signOutGoWelcome: 'Sign out and return to Welcome',
      watchWithoutVerify: 'Watch live broadcast without verifying yet',
      pendingDeleteTitle: 'Pending deletion',
      pendingDeleteDesc:
        'Your account started a permanent deletion process, but some steps remain pending:',
      completeDeletionBtn: 'Complete permanent deletion',
      completingDeletion: 'Completing deletion...',
      confirmGoogleDelete: 'Confirm with Google and delete account',
      sendSmsConfirm: 'Send confirmation SMS code',
      confirmAndCompleteDelete: 'Confirm and complete deletion',
      currentPassConfirmPlaceholder: 'Current password to confirm',
      smsCodePlaceholder: 'SMS code received',
      smsSentInfo: 'SMS code sent. Enter it below to complete deletion.',
      pendingStillRemaining: 'Still pending:',
      couldNotCompleteDeletion: 'Could not complete account deletion.',
      termsUpdateTitle: 'Terms Update',
      currentSessionLabel: 'Current session:',
      termsUpdateDesc:
        'A new version of TELL TV legal terms has been published. Please read and accept it to continue.',
      acceptTermsVersionPrefix: 'I accept Terms & Conditions version',
      continueBtn: 'Continue',
      signOutSwitchAccount: 'Sign out and switch account',
      completeProfileTitle: 'Complete your TELL TV profile',
      createUserTitle: 'Create account',
      completeProfileDesc:
        'We need your unique username, phone number, and acceptance of terms to activate your channel.',
      registerEmailDesc: 'Register with your email and password on TELL TV.',
      emailLabel: 'Email address',
      emailPlaceholder: 'you@example.com',
      passwordMinLabel: 'Password (minimum 6 characters)',
      passwordChoosePlaceholder: 'Choose your password',
      togglePasswordAria: 'Show or hide password',
      fullNamePrivateLabel: 'Full name (private profile detail)',
      fullNamePlaceholder: 'e.g. Alex Morgan',
      uniqueUsernameLabel: 'Unique username (creates your public channel)',
      checkingAvailability: 'Checking availability...',
      availableChannelPrefix: 'Available · Public channel:',
      usernameTaken: 'This username is already taken.',
      usernameInvalidFormat: 'Use 3 to 30 characters (lowercase letters, numbers, or _).',
      countryCodeLabel: 'Country code',
      phoneLabel: 'Phone number',
      phonePlaceholder: '5551234567',
      locationLabel: 'Location (profile)',
      locationPlaceholder: 'City, Country',
      termsHeaderSuffix: 'Version',
      acceptTermsCheckbox: 'I have read and accept the TELL TV Terms & Conditions.',
      orDivider: 'or',
      continueWithGoogle: 'Continue with Google (optional)',
      alreadyHaveAccount: 'Already have an account?',
      exploreWithoutProfile: 'Explore live broadcast without finishing registration',
      loginTitle: 'Sign in',
      loginSubtitle: 'Sign in with your email, username, or phone number.',
      loginTabEmail: 'Email',
      loginTabUsername: 'Username',
      loginTabPhone: 'Phone',
      usernamePlaceholder: 'username',
      passwordPlaceholder: 'Password',
      forgotPassword: 'Forgot your password?',
      validating: 'Signing in...',
      enterTellTv: 'Enter TELL TV',
      newToTellTv: 'New to TELL TV?',
      createUserLink: 'Create account',
      recoveryTitle: 'Recover password',
      recoverySubtitle: 'Choose verification by email or phone number.',
      recoveryTabEmail: 'Email',
      recoveryTabPhone: 'Phone',
      recoveryEmailPlaceholder: 'Your registered email address',
      sending: 'Sending...',
      sendVerification: 'Send verification',
      otpPlaceholder: '6-digit code',
      verifyCodeBtn: 'Verify code',
      backToSignIn: 'Back to Sign in',
      retryFirestore: 'Retry connection',
      validationFullName: 'Please enter your full name.',
      validationUsername: 'Invalid username (3-30 lowercase letters, numbers, or _).',
      validationUsernameTaken: 'That username is already taken.',
      validationLocation: 'Please enter your location.',
      validationEmail: 'Please enter a valid email address.',
      validationPassword: 'Password must be at least 6 characters long.',
      validationTerms: 'You must read and accept the Terms & Conditions to complete registration.',
      validationIdentifierPassword: 'Enter your identifier and password.',
      googleNotEnabled:
        'Google sign-in is currently unavailable. Please use Email & Password registration or sign-in.',
      verifyEmailSentInfo: 'We sent a verification link to your email. Verify it to activate your account.',
      recoveryEmailSentInfo: 'We sent an official password reset link to your email address.',
      codeSentInfo: 'Verification code sent.',
      invalidCodeError: 'Invalid code.',
      googleFallbackError: 'Could not continue with Google.',
      createAccountFallbackError: 'Error creating account.',
      saveProfileFallbackError: 'Error saving profile.',
      loginFallbackError: 'Could not sign in.',
      recoveryFallbackError: 'Could not process password recovery.',
      termsSaveFallbackError: 'Could not save accepted terms.',
      firestoreUsernamesBlocked: 'Could not verify username availability right now. Please try again.',
    },
    broadcast: {
      cycleTransitionBadge: 'CYCLE TRANSITION',
      dailyCloseTitle: 'Programming will resume in 3 min',
      dailyCloseDesc: 'Tell TV will be back on air shortly.',
      videoLoadInterrupted: 'Playback interrupted while loading this slot video.',
      retrySignal: 'Retry signal',
      contentCompletedWaiting: 'CONTENT FINISHED · WAITING FOR NEXT SLOT',
      availableBroadcastSlot: 'AVAILABLE BROADCAST SLOT',
      slotLabel: 'Slot',
      syncingSignal: 'Syncing broadcast signal...',
      reserveASlot: 'Reserve a slot',
      emptySlotStepsTitle: 'How to appear on Tell TV',
      emptySlotStep1: 'Download Tell TV on Google Play Store.',
      emptySlotStep2: 'Reserve a slot.',
      emptySlotStep3: 'When it is your turn, upload a video up to 40 MB and 60 seconds.',
      emptySlotStep4: 'Show it to everyone!',
      loadingStream: 'Loading broadcast...',
      globalSignalSubtitle: 'TELL TV Global Signal',
      showComments: 'Comments',
      hideComments: 'Hide',
      commentsLabel: 'Comments',
      broadcastCommentsTitle: 'Broadcast comments',
      closingLabel: 'Closing',
      muteAudio: 'Mute audio',
      unmuteAudio: 'Unmute audio',
      enterFullscreen: 'Enter fullscreen',
      exitFullscreen: 'Exit fullscreen',
      activeViewersAria: 'Active channel viewers',
      activeViewersTooltip: 'Active viewers watching now',
      synchronizedSignalTitle: 'Synchronized TELL TV Signal',
      synchronizedSignalDesc: 'daily 1-minute slots · 12:03 PM – 12:00 PM synchronized cycle',
      viewAvailableSlots: 'View available slots',
      ownerOnlyBadge: 'COMING SOON',
      ownerOnlyTitle: "You'll be able to watch your videos here very soon!",
      ownerOnlySubtitle: 'For now, enjoy the live stream on TikTok.',
      ownerOnlyAria: 'Broadcast notice',
      goToTikTokLive: 'Go to live',
      privateOwnerBadge: 'Private owner screen',
      syncErrorFallback: 'Error syncing broadcast schedule.',
      likeBtn: 'Like video',
      likedBtn: 'Liked',
      likesLabel: 'likes',
      signInToLike: 'Sign in to like this video.',
      podiumTitle: 'Daily Top 3 Winners',
      podiumSubtitle: 'Most liked creators of the completed cycle',
      podiumEmpty: 'No likes were recorded during this cycle.',
      podiumLikesLabel: 'likes',
      rank1Label: '1st Place · Gold',
      rank2Label: '2nd Place · Silver',
      rank3Label: '3rd Place · Bronze',
      p2pVerifyingTitle: 'Preparing playback...',
      p2pStageSignaling: 'Connecting to Tell TV...',
      p2pStageDiscovering: 'Preparing playback...',
      p2pStageNegotiating: 'Connecting to Tell TV...',
      p2pStageIceDirect: 'Connecting to Tell TV...',
      p2pStageOpeningChannel: 'Preparing playback...',
      p2pStagePinging: 'Preparing playback...',
      p2pStageDownloading: 'Preparing playback...',
      p2pBlockedMessage:
        'Could not play this video. We are working to fix the issue.',
    },
    comments: {
      signInToComment: 'Sign in with a verified account to post comments.',
      signInToReport: 'Sign in with a verified account to report comments.',
      reportMinLength: 'Enter a reason of at least 3 characters.',
      reportedSuccess: 'Comment reported for review in TELL TV CREATOR.',
      reportError: 'Could not submit report.',
      publishError: 'Could not post comment. Please try again.',
      deleteError: 'Could not delete comment.',
      placeholder: 'Comment on this broadcast...',
      sendAria: 'Send comment',
      loading: 'Loading comments...',
      empty: 'No comments on this slot yet.',
      deleteAria: 'Delete comment',
      reportAria: 'Report comment',
      reportReasonPlaceholder: 'Reason for report...',
      reportBtn: 'Report',
    },
    turnos: {
      title: 'SLOTS',
      subtitle: 'daily 1-minute slots · 12:03 PM – 12:00 PM (+1 day) · Synchronized broadcast clock',
      transitionBanner: 'Daily cycle closed at 12:00 PM. New slots open automatically at 12:03 PM.',
      guestBanner: 'Free 1-minute broadcast slots available in the current cycle. Sign in to reserve yours.',
      alreadyReservedBanner: 'You already reserved your slot for cycle',
      activeCycleBanner: 'Active cycle',
      myReservationTitle: 'My reservation today',
      privateOnlyYou: 'Private · Only you',
      statusLabel: 'Status:',
      uploadVideoBtn: 'Upload video',
      previewBtn: 'Preview',
      broadcastedBadge: 'Broadcasted',
      todaysCycle: "Today's cycle",
      availableCountLabel: 'available',
      firstAvailableBtn: 'First available',
      allAvailableTab: 'All available',
      rangePrefix: 'Slots',
      transitionEmptyTitle: 'Daily transition window (12:00 – 12:03 PM)',
      transitionEmptyDesc: "Today's cycle ended at 12:00 PM. Slots for the new cycle open automatically at 12:03 PM.",
      noSlotsInRange: 'No available slots in',
      remainingCycleSuffix: "what remains of today's cycle",
      viewAllAvailableBtn: 'View all available slots',
      liveNowBadge: 'Live now',
      dailyLimitReached: 'Daily limit reached',
      availableStatus: 'Available',
      reservingBtn: 'Reserving...',
      reserveBtn: 'Reserve slot',
      dailyLimitBtn: 'Limit 1/1 today',
      limitAlreadyActiveErr: 'You already have 1 active reservation today. Only 1 slot per user per day is allowed.',
      reserveSuccessPrefix: '1-minute Slot #',
      reserveSuccessSuffix: 'reserved. Now choose your video from your gallery.',
      reserveErrorFallback: 'Could not reserve slot.',
      cancelSuccess: 'Your reservation was cancelled and the slot was released.',
      cancelErrorFallback: 'Could not cancel reservation.',
      loadErrorFallback: 'Error loading available slots.',
      closePreviewAria: 'Close preview',
      uploadQueueBannerTitle: 'How does video upload work?',
      uploadQueueBannerDesc:
        'You can reserve your slot normally without waiting. Only the 6 consecutive turns immediately following the last finished turn are enabled to upload. The window advances automatically when each turn finishes.',
      uploadQueueStep1: '1. Reserve your slot freely as usual.',
      uploadQueueStep2: '2. Only the next 6 consecutive turns can select or upload a video.',
      uploadQueueStep3: '3. When a turn finishes, the next turn unlocks automatically.',
      queueStatusAvailable: 'YOUR UPLOAD IS AVAILABLE',
      queueStatusWaiting: 'WAITING',
      queueStatusUploading: 'UPLOAD IN PROGRESS',
      queueStatusUploaded: 'VIDEO UPLOADED',
      queuePositionLabel: 'Queue position:',
      activeUploadsLabel: 'Enabled turns:',
      waitingNote:
        'Upload is locked until your turn enters the 6 consecutive enabled turns. It will unlock automatically.',
      waitingBtnDisabled: 'Locked (waiting for turn)',
      reservedWaitingToastPrefix: 'Slot #',
      reservedWaitingToastMiddle: 'is reserved. Your turn is waiting — queue position #',
      reservedWaitingToastSuffix: 'and will unlock automatically.',
      bellTitle: 'Upload turn notifications',
      bellEnableBtn: 'Notify me when my turn unlocks',
      bellEnabledBadge: 'Alerts on',
      bellDisabledBadge: 'Alerts off',
      bellOptionalHint:
        'Optional: turn on alerts to be notified when your turn is enabled.',
      bellPermissionDeniedHint:
        'Alerts are blocked on your device, but your waiting position updates here.',
      bellPushReadyHint:
        'Push alerts active: you will receive a notification when your turn unlocks.',
      bellPushMissingVapidHint:
        'Alerts enabled in-app. Background Web Push requires the Firebase VAPID key to be configured.',
      bellPushUnsupportedHint:
        'Alerts enabled in-app. This browser does not support background push notifications.',
      bellPushErrorHint:
        'Alerts enabled in-app, but push registration could not finish. Try again later.',
      turnReadyTitle: 'You can now upload your video! Your turn is enabled.',
      turnReadyBody: 'You can now upload your video! Your turn is enabled.',
      dismissAlertBtn: 'Got it',
      prepareCompressBtn: 'Locked until your turn',
      waitingCanCompressNote: 'Selection stays locked until your turn is enabled.',
      recommendationBadgeDuration: 'MAX 1 MINUTE',
      recommendationBadgeSize: 'MAX 40 MB',
      recommendationNotice:
        'For now, you can only upload videos up to 40 MB.',
    },
    upload: {
      modalTitlePrefix: 'Upload video · Slot #',
      slotMaxDurationHint: '1-minute slot',
      dropzonePrompt: 'Select a video from your gallery',
      dropzoneFormats: 'For now, you can only upload videos up to 40 MB.',
      galleryPermissionHint: 'Allow photo and video access to open your gallery.',
      verifyingVideo: 'Checking video...',
      changeGalleryVideo: 'Change video',
      chooseFromGallery: 'Choose video',
      containerReady: 'Video ready to upload',
      titleLabel: 'Broadcast title',
      titlePlaceholder: 'Title displayed during your slot',
      submitBtn: 'Upload video',
      uploadingTitle: 'Uploading video',
      compressingTitle: 'Preparing video',
      schedulingTitle: 'Scheduling broadcast',
      keepWindowOpen: 'Keep this window open while your video uploads.',
      uploadingPercent: 'Uploading:',
      compressingPercent: 'Preparing:',
      compressionPassLabel: 'Step',
      largeVideoAutoCompressHint: 'For now, you can only upload videos up to 40 MB.',
      compressionSavedSummaryPrefix: 'Size:',
      resumedFromPrefix: 'Resuming upload from',
      interruptedAtPrefix: 'Upload interrupted at',
      couldNotCompleteUpload: 'Could not complete upload. Please try again or choose another video.',
      retryResumeBtn: 'Retry',
      chooseAnotherVideo: 'Choose another video',
      couldNotScheduleTitle: 'Could not schedule video',
      scheduledTitle: 'Video scheduled',
      tempFileRemoved: 'Temporary file was removed.',
      scheduledSummaryPrefix: 'Your video is scheduled for Slot #',
      scheduledSummarySuffix: 'and will be removed automatically after broadcast.',
      emptyFileErr: 'The selected file is empty or could not be read.',
      maxSizeErr: 'For now, you can only upload videos up to 40 MB.',
      incompatibleFormatErr:
        'This video format is not compatible. Please choose another video.',
      durationExceededErrPrefix: 'Video duration is',
      durationExceededErrSuffix: 'and exceeds the 1-minute (60s) limit.',
      missingTitleErr: 'Enter a title for your video.',
      uploadingStatus: 'Uploading video...',
      optimizingStatus: 'Verifying video...',
      uploadingStorageStatus: 'Saving video...',
      uploadingStoragePercent: 'Saving video:',
      publishingTurnStatus: 'Publishing turn...',
      preparingP2pStatus: 'Preparing playback availability...',
      publishedPendingSeedTitle: 'Turn published',
      publishedPendingSeedDesc:
        'Your video is already published and saved. You can retry preparing it for playback without uploading again.',
      retryPrepareP2pBtn: 'Retry preparation',
      uploadErrorFallback: 'Could not upload the video. Please try again.',
      fileReferenceExpiredErr:
        'Access to the selected video expired. Select the same video again to continue.',
      reselectSameVideoBtn: 'Select the same video',
      queueLockedWarning: 'Your turn is still waiting to be enabled for upload.',
      stepCompressHeader: 'Upload video',
      stepUploadHeader: 'Upload video',
      compressBtn: 'UPLOAD VIDEO',
      recompressBtn: 'Choose another video',
      saveToGalleryBtn: 'SAVE',
      savingToGallery: 'Saving...',
      uploadVideoBtn: 'UPLOAD VIDEO',
      originalSizeLabel: 'Size',
      compressedSizeLabel: 'Size',
      savedToGalleryConfirmed: 'Saved to your device.',
      savedViaDownloadFallback: 'Download started.',
      saveCancelled: 'Cancelled.',
      readyToSelectHint: 'Video ready to upload.',
      selectCompressedPrompt: 'For now, you can only upload videos up to 40 MB.',
      chooseCompressedBtn: 'Choose video',
      compressedValidReady: 'Video ready',
      compressedTooLargeErr: 'For now, you can only upload videos up to 40 MB.',
      compressedTooLargeWarning: 'For now, you can only upload videos up to 40 MB.',
      compressedMismatchOriginalErr: 'For now, you can only upload videos up to 40 MB.',
      waitingUploadDisabledHint: 'Upload is locked until your turn is enabled.',
      queueUnlockedReadyHint: 'Your turn is enabled.',
      preparingUploadForCompress: 'Preparing video...',
    },
    profile: {
      guestTitle: 'User profile',
      guestDesc: 'Sign in to manage your public channel, biography, and scheduled videos.',
      guestBtn: 'Sign in / Create account',
      channelUnavailable: 'This channel is unavailable or has not completed registration yet.',
      settingsAria: 'Profile settings',
      changePhotoTitle: 'Change photo from gallery',
      publicChannelLabel: 'Public channel:',
      followersLabel: 'Followers',
      followingBtn: 'Following',
      followBtn: 'Follow',
      biographyLabel: 'Biography',
      bioPlaceholder: 'Describe your channel and what you broadcast on TELL TV...',
      noBioYet: 'No biography yet.',
      myScheduledVideosTitle: 'My scheduled videos',
      noScheduledVideos: 'You have not scheduled any videos on your account yet.',
      noSlotLabel: 'Unassigned slot',
      watchBtn: 'Watch',
      bioUpdated: 'Biography updated.',
      bioUpdateError: 'Could not save biography right now.',
      bioPermissionError: 'Could not update your biography right now.',
      invalidImageFormat: 'Invalid image format (use JPG, PNG, or WebP).',
      uploadingPhotoStatus: 'Saving photo...',
      avatarBucketNotFound:
        'Could not update your profile photo right now. Your current photo was kept unchanged.',
      photoUpdated: 'Profile photo updated.',
      photoUploadError: 'Error uploading profile photo.',
      followError: 'Could not update follow status right now.',
      followPermissionError: 'Could not update follow status right now.',
      followBusy: 'Updating...',
      followLoginRequired: 'Sign in with a verified account to follow creators.',
      followTurnChanged: 'The active turn just changed. Tap again to follow the current creator.',
      followersListTitle: 'Followers',
      followersListEmpty: 'No followers yet.',
      followersListError: 'Could not load followers right now.',
      followersListClose: 'Close',
      connectError: 'Could not connect right now. Check your connection and retry.',
      permissionError: 'Could not view this profile right now.',
      loadError: 'Could not load channel information right now.',
    },
    settings: {
      title: 'Settings',
      closeAria: 'Close settings',
      languageSectionTitle: 'Application language',
      languageSectionDesc: 'Choose English (default) or Spanish for the entire interface.',
      languageSaved: 'Language preference updated.',
      languageSaveError: 'Could not save language preference right now.',
      menuAccount: 'Account information',
      menuUsername: 'Change username',
      menuPersonal: 'Personal information',
      menuPassword: 'Change password',
      menuPrivacy: 'Privacy',
      menuNotifications: 'Notifications',
      menuTerms: 'Terms & Policies',
      menuHelp: 'Help',
      menuDelete: 'Delete account',
      usernameLabel: 'Username',
      autoPublicChannelLabel: 'Automatic public channel',
      emailLabel: 'Email address',
      usernameChangeDescPrefix: 'Changing your username automatically updates your public channel',
      checkAndUpdateBtn: 'Check and update',
      updatingBtn: 'Updating...',
      sameUsernameErr: 'That username is the same as your current one.',
      invalidUsernameErr: 'Invalid format (3-30 lowercase letters, numbers, or _).',
      usernameUnavailableErr: 'That username is not available.',
      usernameUpdatedPrefix: 'Updated to',
      fullNamePlaceholder: 'Full name',
      locationPlaceholder: 'Location',
      savePersonalBtn: 'Save personal information',
      personalSaved: 'Personal information saved.',
      personalSaveError: 'Error saving personal information.',
      passwordDesc: 'For email/password accounts, enter your current password and your new one.',
      currentPasswordPlaceholder: 'Current password',
      newPasswordPlaceholder: 'New password (minimum 6 characters)',
      updatePasswordBtn: 'Update password',
      passwordTooShortErr: 'New password must be at least 6 characters.',
      passwordUpdated: 'Password updated successfully.',
      passwordUpdateError: 'Could not update password.',
      privacyPublicChannelToggle: 'Public channel visible in directory',
      savePrivacyBtn: 'Save privacy settings',
      adPrivacyOptionsBtn: 'Ad privacy options',
      adPrivacyOptionsError: 'Could not open ad privacy options right now.',
      notifAlertsToggle: 'Schedule & reservation alerts',
      savePreferenceBtn: 'Save preference',
      recentNotificationsTitle: 'Recent notifications',
      noNotifications: 'You have no recent notifications.',
      preferencesUpdated: 'Preferences updated.',
      preferencesSaveError: 'Could not save preferences right now.',
      acceptedVersionLabel: 'Accepted version:',
      helpScheduleTitle: 'Official schedule:',
      helpScheduleBody:
        '1,437 continuous 1-minute slots every day (12:03 PM to 12:00 PM next day, synchronized global schedule), with a 3-minute transition window between 12:00 PM and 12:03 PM.',
      helpLimitTitle: 'Per-user limit:',
      helpLimitBody: "Each user may reserve up to 1 available 1-minute slot in today's active cycle.",
      helpUploadTitle: 'Gallery upload:',
      helpUploadBody:
        'For now, you can only upload videos up to 40 MB and up to 1 minute long.',
      deleteWarning:
        'This action will permanently delete your account, profile, username, and associated files, immediately releasing your @username.',
      deleteKeyword: 'DELETE',
      deletePlaceholder: 'Type "DELETE" to confirm',
      confirmDeleteAccountBtn: 'Confirm account deletion',
      deletingAccountBtn: 'Deleting account...',
      reauthRequiredTitle: 'Reauthentication required to delete your account',
      reauthPasswordDesc: 'Enter your current password',
      confirmPassDeleteBtn: 'Confirm password and delete account',
      verifyingDeletingBtn: 'Verifying and deleting...',
      reauthGoogleDesc: 'Confirm with your Google account to complete permanent deletion.',
      confirmGoogleDeleteBtn: 'Confirm with Google and delete account',
      reauthPhoneDesc: 'Confirm your phone number via SMS code:',
      smsCodePlaceholder: 'SMS verification code',
      verifyCodeDeleteBtn: 'Verify code and delete account',
      sendSmsConfirmBtn: 'Send confirmation SMS code',
    },
    creator: {
      booting: 'Starting TELL TV CREATOR...',
      consoleBadge: 'CREATOR CONSOLE',
      deniedTitle: 'Access denied to TELL TV CREATOR',
      authTitle: 'TELL TV CREATOR Admin Access',
      deniedDesc:
        'This private console is restricted exclusively to the authorized administrator account. Your account does not have access.',
      authDesc:
        'Sign in exclusively with the authorized administrator account to manage the private calendar, scheduled videos, and users.',
      adminEmailPlaceholder: 'Authorized administrator email',
      passwordPlaceholder: 'Password',
      verifying: 'Verifying...',
      enterEmailPassword: 'Sign in with Email & Password',
      signInWithGoogle: 'Admin sign in with Google',
      backToTellTv: 'Back to TELL TV',
      navOverview: 'Admin Dashboard',
      navCalendar: 'Private Calendar',
      navScheduledVideos: 'SCHEDULED VIDEOS',
      navUsers: 'Users & Channels',
      navReservations: 'Reservations',
      navComments: 'Reported Comments',
      navIncidents: 'Incidents & Activity',
      navDiagnostics: 'Diagnostics & Health',
      viewTellTv: 'View TELL TV',
      slotShort: 'Slot',
      kpiActiveReservations: 'Active cycle reservations',
      kpiAdminVideos: 'Scheduled videos (Admin)',
      kpiActiveUsers: 'Active users',
      kpiOpenIncidents: 'Open incidents',
      officialCycleStateTitle: 'Broadcast Cycle Status',
      cycleLabel: 'Cycle:',
      phaseLabel: 'Phase:',
      phaseLive: 'LIVE',
      phaseTransition: 'TRANSITION WINDOW (12:00–12:03)',
      currentSlotLabel: 'Current slot:',
      videoStorageLabel: 'Video storage:',
      supabaseConnected: 'Supabase Storage connected',
      localBackup: 'Local fallback (configure Supabase in Secrets)',
      recentActivityTitle: 'Recent Activity',
      privateCalendarTitle: 'Private Broadcast Calendar',
      privateCalendarDesc:
        'Monthly overview and management of 1,437 daily 1-minute slots (12:03 PM – 12:00 PM). Reserve multiple slots for today or future dates.',
      prevMonthAria: 'Previous month',
      nextMonthAria: 'Next month',
      weekdays: ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'],
      todayBadge: 'TODAY',
      availShort: 'avail',
      resShort: 'res',
      selectedDayLabel: 'Selected date:',
      showingSlotsCount: 'Showing 1-minute slots',
      filterAll: 'All',
      filterAvailable: 'Available',
      filterOccupied: 'Occupied',
      filterAdminOnly: 'Admin Only',
      all479: 'All (1,437)',
      colSlot: 'Slot',
      colDateSchedule: 'Date / Time',
      colStatus: 'Status',
      colCreatorVideo: 'Creator / Video',
      colActions: 'Actions',
      expiredStatus: 'Expired',
      availableStatus: 'Available',
      reservingBtn: 'Reserving...',
      reserveAdminBtn: 'Reserve (Admin)',
      viewBtn: 'Watch',
      rescheduleBtn: 'Reschedule',
      scheduledVideosTitle: 'SCHEDULED VIDEOS',
      scheduledVideosDesc:
        'Private library in Supabase Storage. Save videos for later, schedule future dates, replace files, or delete before broadcast.',
      closeFormBtn: 'Close form',
      uploadVideoBtn: 'Upload video',
      newAdminVideoTitle: 'New admin video (max 1 minute · recommended <= 40 MB)',
      titleLabel: 'Title',
      titlePlaceholder: 'Video identifier title',
      videoFileLabel: 'Video file',
      saveWithoutDate: 'Save without date (Saved)',
      scheduleDirect: 'Schedule directly on date & slot',
      cycleDateLabel: 'Cycle date',
      slotNumberLabel: 'Slot number',
      uploadingPct: 'Uploading:',
      compressingPct: 'Compressing:',
      savingStorageLabel: 'Saving video to storage...',
      uploadingOptimizingBtn: 'Uploading and saving video...',
      uploadAndScheduleBtn: 'Upload & schedule',
      uploadAndSaveBtn: 'Upload & save',
      noVideosInCategory: 'No videos in this category inside SCHEDULED VIDEOS.',
      noDateAssigned: 'Unscheduled (in library)',
      replacingPrivatePct: 'Replacing file in private storage',
      editScheduleBtn: 'Edit / Schedule',
      replaceBtn: 'Replace',
      confirmDeleteBtn: 'Confirm deletion',
      deleteBtn: 'Delete',
      usersCountLabel: 'Registered users',
      colUser: 'User',
      colPublicChannel: 'Public channel',
      colFullName: 'Full name',
      colAction: 'Action',
      suspendBtn: 'Suspend',
      reactivateBtn: 'Reactivate',
      colCycleSlot: 'Cycle / Slot',
      colOrigin: 'Origin',
      originAdmin: 'Admin',
      originUser: 'User',
      reportedCommentsTitle: 'Reported comments',
      noReportedComments: 'No reported comments.',
      reportReasonLabel: 'Report reason:',
      commentAuthorLabel: 'Comment',
      unknownAuthor: 'unknown',
      unavailableText: 'Unavailable',
      removeCommentBtn: 'Remove comment',
      dismissBtn: 'Dismiss',
      registerIncidentTitle: 'Log new incident',
      incidentTitlePlaceholder: 'Incident title',
      catBroadcast: 'Broadcast',
      catSecurity: 'Security',
      catSystem: 'System',
      sevLow: 'Low Severity',
      sevMedium: 'Medium Severity',
      sevHigh: 'High Severity',
      sevCritical: 'Critical',
      incidentDescPlaceholder: 'Technical or operational description...',
      registerIncidentBtn: 'Log incident',
      incidentsTitle: 'Incidents',
      noIncidents: 'No incidents logged.',
      resolveBtn: 'Resolve',
      resolvedBadge: 'resolved',
      activityLogTitle: 'Activity Log',
      diagnosticsTitle: 'Consistency Diagnostics & Safe Repair',
      diagnosticsDesc:
        'Scans SQLite integrity, Supabase Storage, Firebase Auth/Firestore, automatic cleanup metrics, and 1,437-slot scheduling.',
      analyzingBtn: 'Scanning...',
      liveScanBtn: 'Live Scan',
      repairingBtn: 'Repairing...',
      safeRepairBtn: 'Run Safe Repair',
      queuePending: 'Pending',
      queueInProgress: 'In progress',
      queueCompleted: 'Completed',
      queueFailed: 'Failed',
      queueIntervention: 'Needs intervention',
      integratedSubsystemsTitle: 'Integrated Subsystems',
      overallStatusLabel: 'Overall status:',
      inconsistenciesTitle: 'Detected inconsistencies',
      noInconsistencies: 'No inconsistencies detected across database, storage, or queues.',
      requiresInterventionBadge: 'Needs intervention',
      autoRepairableBadge: 'Auto-repairable',
      syncQueueTitle: 'Sync & Deletion Queue',
      noQueueTasks: 'No tasks currently queued.',
      rescheduleModalTitle: 'Reschedule slot',
      currentSlotPrefix: 'Current:',
      newDateLabel: 'New date',
      saveChangeBtn: 'Save change',
      editVideoModalTitle: 'Edit / Schedule video',
      scheduleRescheduleOpt: 'Schedule / Reschedule date & slot',
      keepInLibraryOpt: 'Keep in library without date (Saved)',
      dateLabel: 'Date',
      saveChangesBtn: 'Save changes',
      savedInLibrary: 'Saved in library',
      avatarStorageTitle: 'Profile Photo Storage (tell-tv-profiles)',
      avatarStorageDesc:
        'Independent Supabase Storage bucket for persistent cross-device profile photos, isolated from tell-tv-videos.',
      avatarBucketReady: 'Bucket verified',
      avatarBucketMissing: 'Bucket missing / unauthorized',
      avatarBucketLabel: 'Profile bucket:',
      avatarVideoBucketLabel: 'Video bucket (isolated):',
      avatarVisibilityLabel: 'Access:',
      avatarVisibilityPrivate: 'Private (signed URLs)',
      avatarVisibilityPublic: 'Public',
      avatarSupabaseCountLabel: 'Verified in Supabase',
      avatarRecoverableCountLabel: 'Local / recoverable',
      avatarOAuthCountLabel: 'External OAuth',
      avatarMigrateBtn: 'Migrate recoverable photos',
      avatarMigrateOAuthBtn: 'Include Google OAuth',
      avatarMigratingBtn: 'Migrating...',
      avatarMigrationSummaryPrefix: 'Avatar migration finished:',
      storageMetricsTitle: 'Automatic Video Cleanup Metrics',
      storageBytesFreed: 'Space freed',
      storagePending: 'Pending',
      storageProcessing: 'Processing',
      storageVerifiedDeleted: 'Verified deleted',
      storagePermanentFailed: 'Failed permanent',
      storageProtectedSaved: 'Saved (protected)',
    },
  },
  es: {
    common: {
      back: 'Volver',
      close: 'Cerrar',
      cancel: 'Cancelar',
      save: 'Guardar',
      saving: 'Guardando...',
      retry: 'Reintentar',
      processing: 'Procesando...',
      loading: 'Cargando...',
      done: 'Listo',
      edit: 'Editar',
      delete: 'Eliminar',
      refresh: 'Actualizar',
      refreshing: 'Actualizando...',
      languageNameEn: 'English',
      languageNameEs: 'Español',
      languageLabel: 'Idioma',
      signIn: 'Iniciar sesión',
      signOut: 'Cerrar sesión',
      minutes3: '1 minuto',
      minutes1Short: '1 min',
    },
    nav: {
      live: 'En Vivo',
      slots: 'Turnos',
      profile: 'Perfil',
      reserveSlot: 'Reservar turno',
      creatorConsole: 'TELL TV CREATOR',
      openCreatorMobile: 'Abrir TELL TV CREATOR (Admin)',
    },
    errorBoundary: {
      title: 'Ocurrió un error inesperado',
      reload: 'Recargar aplicación',
    },
    welcome: {
      splashTagline: 'Canal mundial de televisión digital en programación sincronizada.',
      overline: 'Señal mundial vertical · Programación diaria sincronizada',
      headline: 'Una sola programación compartida para todo el mundo.',
      description:
        'Conéctate a la transmisión en vivo, reserva tu turno de 1 minuto en los 1,437 espacios diarios y publica directamente desde tu galería.',
      createUser: 'CREAR USUARIO',
      signIn: 'INICIAR SESIÓN',
      watchLive: 'Ver transmisión en vivo',
    },
    auth: {
      verifyTitle: 'Verifica tu correo',
      verifyDescPrefix: 'Enviamos un enlace de confirmación a',
      verifyDescSuffix: 'Ábrelo y luego presiona confirmar.',
      verifyAlready: 'Ya verifiqué mi correo',
      verifyResend: 'Reenviar correo de verificación',
      verifyResent: 'Correo de verificación reenviado.',
      verifyResendError: 'No se pudo reenviar el correo de verificación.',
      verifyNotYet: 'Tu correo aún aparece sin verificar. Revisa tu bandeja o spam y vuelve a pulsar.',
      verifyError: 'Error verificando correo.',
      signOutGoLogin: 'Cerrar sesión e ir a Iniciar sesión',
      signOutGoWelcome: 'Cerrar sesión y volver a Bienvenida',
      watchWithoutVerify: 'Ver transmisión en vivo sin verificar todavía',
      pendingDeleteTitle: 'Eliminación pendiente',
      pendingDeleteDesc:
        'Tu cuenta inició un proceso de eliminación definitiva pero aún faltan pasos por completar:',
      completeDeletionBtn: 'Completar eliminación definitiva',
      completingDeletion: 'Completando eliminación...',
      confirmGoogleDelete: 'Confirmar con Google y eliminar cuenta',
      sendSmsConfirm: 'Enviar código SMS de confirmación',
      confirmAndCompleteDelete: 'Confirmar y completar eliminación',
      currentPassConfirmPlaceholder: 'Contraseña actual para confirmar',
      smsCodePlaceholder: 'Código SMS recibido',
      smsSentInfo: 'Código SMS enviado. Ingrésalo para completar la eliminación.',
      pendingStillRemaining: 'Siguen pendientes:',
      couldNotCompleteDeletion: 'No se pudo completar la eliminación.',
      termsUpdateTitle: 'Actualización de Términos',
      currentSessionLabel: 'Sesión actual:',
      termsUpdateDesc:
        'Se publicó una nueva versión de los términos legales de TELL TV. Léela y acéptala para continuar.',
      acceptTermsVersionPrefix: 'Acepto los Términos y Condiciones versión',
      continueBtn: 'Continuar',
      signOutSwitchAccount: 'Cerrar sesión y cambiar de cuenta',
      completeProfileTitle: 'Completa tu perfil de TELL TV',
      createUserTitle: 'Crear usuario',
      completeProfileDesc:
        'Necesitamos tu nombre de usuario único, teléfono y aceptación de términos para activar tu canal.',
      registerEmailDesc: 'Regístrate con tu correo electrónico y contraseña en TELL TV.',
      emailLabel: 'Correo electrónico',
      emailPlaceholder: 'correo@ejemplo.com',
      passwordMinLabel: 'Contraseña (mínimo 6 caracteres)',
      passwordChoosePlaceholder: 'Elige tu contraseña libremente',
      togglePasswordAria: 'Mostrar u ocultar contraseña',
      fullNamePrivateLabel: 'Nombre completo (dato privado)',
      fullNamePlaceholder: 'Ej. Carlos Mendoza',
      uniqueUsernameLabel: 'Nombre de usuario único (genera tu canal público)',
      checkingAvailability: 'Comprobando disponibilidad...',
      availableChannelPrefix: 'Disponible · Canal público:',
      usernameTaken: 'Este nombre de usuario ya está en uso.',
      usernameInvalidFormat: 'Usa 3 a 30 caracteres (letras minúsculas, números o _).',
      countryCodeLabel: 'Código país',
      phoneLabel: 'Número telefónico',
      phonePlaceholder: '55123456',
      locationLabel: 'Ubicación (perfil)',
      locationPlaceholder: 'Ciudad, País',
      termsHeaderSuffix: 'Versión',
      acceptTermsCheckbox: 'He leído y acepto los Términos y Condiciones de TELL TV.',
      orDivider: 'o',
      continueWithGoogle: 'Continuar con Google (opcional)',
      alreadyHaveAccount: '¿Ya tienes cuenta?',
      exploreWithoutProfile: 'Explorar transmisión en vivo sin terminar registro',
      loginTitle: 'Iniciar sesión',
      loginSubtitle: 'Accede con tu correo electrónico, nombre de usuario o número telefónico.',
      loginTabEmail: 'Correo',
      loginTabUsername: 'Usuario',
      loginTabPhone: 'Teléfono',
      usernamePlaceholder: 'nombre_de_usuario',
      passwordPlaceholder: 'Contraseña',
      forgotPassword: '¿Olvidaste tu contraseña?',
      validating: 'Validando...',
      enterTellTv: 'Entrar a TELL TV',
      newToTellTv: '¿Nuevo en TELL TV?',
      createUserLink: 'Crear usuario',
      recoveryTitle: 'Recuperar contraseña',
      recoverySubtitle: 'Elige verificación por correo electrónico o número telefónico.',
      recoveryTabEmail: 'Correo',
      recoveryTabPhone: 'Teléfono',
      recoveryEmailPlaceholder: 'Tu correo electrónico registrado',
      sending: 'Enviando...',
      sendVerification: 'Enviar verificación',
      otpPlaceholder: 'Código de 6 dígitos',
      verifyCodeBtn: 'Verificar código',
      backToSignIn: 'Volver a iniciar sesión',
      retryFirestore: 'Reintentar conexión',
      validationFullName: 'Ingresa tu nombre completo.',
      validationUsername: 'Nombre de usuario inválido (3-30 minúsculas, números o _).',
      validationUsernameTaken: 'Ese nombre de usuario ya está ocupado.',
      validationLocation: 'Ingresa tu ubicación.',
      validationEmail: 'Ingresa un correo electrónico válido.',
      validationPassword: 'La contraseña debe tener al menos 6 caracteres.',
      validationTerms: 'Debes leer y aceptar los Términos y Condiciones para completar el registro.',
      validationIdentifierPassword: 'Ingresa tu identificador y contraseña.',
      googleNotEnabled:
        'El inicio de sesión con Google no está disponible en este momento. Utiliza Correo y Contraseña.',
      verifyEmailSentInfo: 'Te enviamos un enlace de verificación a tu correo. Verifícalo para activar tu cuenta.',
      recoveryEmailSentInfo: 'Te enviamos un enlace oficial de recuperación a tu correo electrónico.',
      codeSentInfo: 'Código enviado.',
      invalidCodeError: 'Código inválido.',
      googleFallbackError: 'No se pudo iniciar con Google.',
      createAccountFallbackError: 'Error creando cuenta.',
      saveProfileFallbackError: 'Error guardando perfil.',
      loginFallbackError: 'No se pudo iniciar sesión.',
      recoveryFallbackError: 'No se pudo procesar la recuperación.',
      termsSaveFallbackError: 'No se pudieron guardar los términos.',
      firestoreUsernamesBlocked: 'No se pudo verificar la disponibilidad del nombre de usuario en este momento.',
    },
    broadcast: {
      cycleTransitionBadge: 'TRANSICIÓN DE CICLO',
      dailyCloseTitle: 'La programación volverá a empezar en 3 min',
      dailyCloseDesc: 'Tell TV volverá al aire en unos momentos.',
      videoLoadInterrupted: 'Interrupción al cargar el video de este turno.',
      retrySignal: 'Reintentar señal',
      contentCompletedWaiting: 'CONTENIDO COMPLETADO · ESPERANDO SIGUIENTE TURNO',
      availableBroadcastSlot: 'ESPACIO DISPONIBLE EN PROGRAMACIÓN',
      slotLabel: 'Turno',
      syncingSignal: 'Sincronizando señal...',
      reserveASlot: 'Reservar un turno',
      emptySlotStepsTitle: 'Cómo aparecer en Tell TV',
      emptySlotStep1: 'Descarga Tell TV en Google Play Store.',
      emptySlotStep2: 'Reserva un turno.',
      emptySlotStep3: 'Cuando sea tu turno, sube un video de hasta 40 MB y 60 seg.',
      emptySlotStep4: '¡Muéstralo a todos!',
      loadingStream: 'Cargando transmisión...',
      globalSignalSubtitle: 'Señal mundial TELL TV',
      showComments: 'Comentarios',
      hideComments: 'Ocultar',
      commentsLabel: 'Comentarios',
      broadcastCommentsTitle: 'Comentarios de la transmisión',
      closingLabel: 'Cierre',
      muteAudio: 'Silenciar',
      unmuteAudio: 'Activar audio',
      enterFullscreen: 'Pantalla completa',
      exitFullscreen: 'Salir de pantalla completa',
      activeViewersAria: 'Espectadores activos en el canal',
      activeViewersTooltip: 'Espectadores conectados ahora',
      synchronizedSignalTitle: 'Señal sincronizada TELL TV',
      synchronizedSignalDesc: 'turnos diarios de 1 minuto · Ciclo sincronizado 12:03 PM – 12:00 PM',
      viewAvailableSlots: 'Ver turnos disponibles',
      ownerOnlyBadge: 'PRÓXIMAMENTE',
      ownerOnlyTitle: '¡Muy pronto podrás ver tus videos aquí!',
      ownerOnlySubtitle: 'Por ahora disfruta del en vivo en TikTok.',
      ownerOnlyAria: 'Aviso de transmisión',
      goToTikTokLive: 'Ir al live',
      privateOwnerBadge: 'Pantalla privada del propietario',
      syncErrorFallback: 'Error sincronizando programación.',
      likeBtn: 'Me gusta',
      likedBtn: 'Te gusta',
      likesLabel: 'me gusta',
      signInToLike: 'Inicia sesión para dar me gusta a este video.',
      podiumTitle: 'Top 3 Ganadores del Día',
      podiumSubtitle: 'Creadores con más me gusta del ciclo cerrado',
      podiumEmpty: 'Aún no se registraron me gusta en este ciclo.',
      podiumLikesLabel: 'me gusta',
      rank1Label: '1.º Lugar · Oro',
      rank2Label: '2.º Lugar · Plata',
      rank3Label: '3.º Lugar · Bronce',
      p2pVerifyingTitle: 'Preparando la reproducción...',
      p2pStageSignaling: 'Conectando con Tell TV...',
      p2pStageDiscovering: 'Preparando la reproducción...',
      p2pStageNegotiating: 'Conectando con Tell TV...',
      p2pStageIceDirect: 'Conectando con Tell TV...',
      p2pStageOpeningChannel: 'Preparando la reproducción...',
      p2pStagePinging: 'Preparando la reproducción...',
      p2pStageDownloading: 'Preparando la reproducción...',
      p2pBlockedMessage:
        'No se pudo reproducir este video. Estamos intentando solucionar el problema.',
    },
    comments: {
      signInToComment: 'Inicia sesión con tu cuenta verificada para publicar comentarios.',
      signInToReport: 'Inicia sesión con cuenta verificada para reportar.',
      reportMinLength: 'Escribe un motivo de al menos 3 caracteres.',
      reportedSuccess: 'Comentario reportado para revisión en TELL TV CREATOR.',
      reportError: 'No se pudo enviar el reporte.',
      publishError: 'No se pudo publicar el comentario. Intenta de nuevo.',
      deleteError: 'No se pudo eliminar el comentario.',
      placeholder: 'Comenta sobre este video...',
      sendAria: 'Enviar comentario',
      loading: 'Cargando comentarios...',
      empty: 'Aún no hay comentarios en este video.',
      deleteAria: 'Eliminar comentario',
      reportAria: 'Reportar comentario',
      reportReasonPlaceholder: 'Motivo del reporte...',
      reportBtn: 'Reportar',
    },
    turnos: {
      title: 'TURNOS',
      subtitle: 'turnos diarios de 1 minuto · 12:03 PM – 12:00 PM (+1 día) · Programación sincronizada',
      transitionBanner: 'El ciclo diario cerró a las 12:00 p. m. Los nuevos turnos del día abrirán a las 12:03 p. m.',
      guestBanner: 'Turnos gratuitos de 1 minuto disponibles dentro del ciclo actual. Inicia sesión para reservar tu turno.',
      alreadyReservedBanner: 'Ya reservaste tu turno de hoy en el ciclo',
      activeCycleBanner: 'Ciclo activo de hoy',
      myReservationTitle: 'Mi reserva de hoy',
      privateOnlyYou: 'Privado · Solo tú',
      statusLabel: 'Estado:',
      uploadVideoBtn: 'Subir video',
      previewBtn: 'Vista previa',
      broadcastedBadge: 'Emitido',
      todaysCycle: 'Ciclo de hoy',
      availableCountLabel: 'disponibles',
      firstAvailableBtn: 'Primer disponible',
      allAvailableTab: 'Todos disponibles',
      rangePrefix: 'Turnos',
      transitionEmptyTitle: 'Ventana de transición diaria (12:00 – 12:03 p. m.)',
      transitionEmptyDesc: 'El ciclo de hoy terminó a las 12:00 p. m. Los turnos del nuevo ciclo abrirán a las 12:03 p. m.',
      noSlotsInRange: 'No hay turnos disponibles en',
      remainingCycleSuffix: 'lo que resta del ciclo de hoy',
      viewAllAvailableBtn: 'Ver todos los turnos disponibles',
      liveNowBadge: 'En curso',
      dailyLimitReached: 'Límite diario alcanzado',
      availableStatus: 'Disponible',
      reservingBtn: 'Reservando...',
      reserveBtn: 'Reservar turno',
      dailyLimitBtn: 'Límite 1/1 hoy',
      limitAlreadyActiveErr: 'Ya cuentas con 1 reserva activa hoy. Solo se permite 1 turno por usuario al día.',
      reserveSuccessPrefix: 'Turno #',
      reserveSuccessSuffix: 'de 1 minuto reservado. Ahora selecciona tu video desde la galería.',
      reserveErrorFallback: 'No se pudo reservar el turno.',
      cancelSuccess: 'Tu reserva fue cancelada y el espacio quedó liberado.',
      cancelErrorFallback: 'No se pudo cancelar la reserva.',
      loadErrorFallback: 'Error cargando turnos disponibles.',
      closePreviewAria: 'Cerrar vista previa',
      uploadQueueBannerTitle: '¿Cómo funciona la subida de videos?',
      uploadQueueBannerDesc:
        'Puedes reservar tu turno normalmente sin esperar. Únicamente los 6 turnos consecutivos siguientes al último turno finalizado están habilitados para subir video. La ventana avanza automáticamente cuando termina cada turno.',
      uploadQueueStep1: '1. Reserva tu turno gratis como siempre.',
      uploadQueueStep2: '2. Solo los 6 turnos consecutivos habilitados pueden seleccionar o subir video.',
      uploadQueueStep3: '3. Al terminar un turno, se habilita automáticamente el siguiente.',
      queueStatusAvailable: 'TU SUBIDA ESTÁ DISPONIBLE',
      queueStatusWaiting: 'EN ESPERA',
      queueStatusUploading: 'SUBIDA EN PROCESO',
      queueStatusUploaded: 'VIDEO SUBIDO',
      queuePositionLabel: 'Posición en cola:',
      activeUploadsLabel: 'Turnos habilitados:',
      waitingNote:
        'Tu turno todavía no está habilitado para subir video. Se desbloqueará automáticamente cuando avance la programación.',
      waitingBtnDisabled: 'Bloqueado (esperando turno)',
      reservedWaitingToastPrefix: 'Turno #',
      reservedWaitingToastMiddle: 'reservado. Tu turno está en espera; posición #',
      reservedWaitingToastSuffix: 'y se habilitará automáticamente.',
      bellTitle: 'Notificaciones para subir video',
      bellEnableBtn: 'Avisarme cuando toque subir',
      bellEnabledBadge: 'Avisos activos',
      bellDisabledBadge: 'Avisos desactivados',
      bellOptionalHint:
        'Opcional: activa la campanita para recibir un aviso cuando tu turno se habilite.',
      bellPermissionDeniedHint:
        'Los avisos están bloqueados en tu dispositivo, pero aquí verás tu posición en vivo.',
      bellPushReadyHint:
        'Avisos push activos: recibirás una notificación en tu dispositivo cuando tu turno se habilite.',
      bellPushMissingVapidHint:
        'Avisos activos dentro de la app. Para notificaciones push con la app cerrada falta configurar la clave VAPID de Firebase.',
      bellPushUnsupportedHint:
        'Avisos activos dentro de la app. Este navegador no admite notificaciones push en segundo plano.',
      bellPushErrorHint:
        'Avisos activos dentro de la app, pero no se pudo registrar el dispositivo para push. Intenta más tarde.',
      turnReadyTitle: '¡Ya puedes subir tu video! Tu turno está habilitado.',
      turnReadyBody: '¡Ya puedes subir tu video! Tu turno está habilitado.',
      dismissAlertBtn: 'Entendido',
      prepareCompressBtn: 'Bloqueado hasta tu turno',
      waitingCanCompressNote: 'La selección permanece bloqueada hasta que se habilite tu turno.',
      recommendationBadgeDuration: 'MÁX. 1 MINUTO',
      recommendationBadgeSize: 'MÁX. 40 MB',
      recommendationNotice:
        'Por ahora, solo puedes subir videos de hasta 40 MB.',
    },
    upload: {
      modalTitlePrefix: 'Subir video · Turno #',
      slotMaxDurationHint: 'Turno de 1 minuto',
      dropzonePrompt: 'Selecciona un video desde tu galería',
      dropzoneFormats: 'Por ahora, solo puedes subir videos de hasta 40 MB.',
      galleryPermissionHint: 'Permite el acceso a tus fotos y videos para abrir la galería.',
      verifyingVideo: 'Verificando video...',
      changeGalleryVideo: 'Cambiar video',
      chooseFromGallery: 'Elegir video',
      containerReady: 'Video listo para subir',
      titleLabel: 'Título de la transmisión',
      titlePlaceholder: 'Título visible durante tu turno',
      submitBtn: 'Subir video',
      uploadingTitle: 'Subiendo video',
      compressingTitle: 'Preparando video',
      schedulingTitle: 'Programando transmisión',
      keepWindowOpen: 'Mantén esta ventana abierta mientras se sube tu video.',
      uploadingPercent: 'Subiendo:',
      compressingPercent: 'Preparando:',
      compressionPassLabel: 'Paso',
      largeVideoAutoCompressHint: 'Por ahora, solo puedes subir videos de hasta 40 MB.',
      compressionSavedSummaryPrefix: 'Tamaño:',
      resumedFromPrefix: 'Reanudando subida desde',
      interruptedAtPrefix: 'La subida se interrumpió en',
      couldNotCompleteUpload: 'No se pudo completar la subida. Inténtalo nuevamente o elige otro video.',
      retryResumeBtn: 'Reintentar',
      chooseAnotherVideo: 'Elegir otro video',
      couldNotScheduleTitle: 'No se pudo programar el video',
      scheduledTitle: 'Video programado',
      tempFileRemoved: 'El archivo temporal fue eliminado.',
      scheduledSummaryPrefix: 'Tu video quedó programado en el Turno #',
      scheduledSummarySuffix: 'y se eliminará automáticamente tras emitirse.',
      emptyFileErr: 'El archivo seleccionado está vacío o no se pudo leer.',
      maxSizeErr: 'Por ahora, solo puedes subir videos de hasta 40 MB.',
      incompatibleFormatErr:
        'Este formato de video no es compatible. Por favor elige otro video.',
      durationExceededErrPrefix: 'El video dura',
      durationExceededErrSuffix: 'y supera el máximo de tu turno (1 minuto / 60s).',
      missingTitleErr: 'Ingresa un título para tu video.',
      uploadingStatus: 'Subiendo video...',
      optimizingStatus: 'Verificando video...',
      uploadingStorageStatus: 'Guardando video...',
      uploadingStoragePercent: 'Guardando video:',
      publishingTurnStatus: 'Publicando turno...',
      preparingP2pStatus: 'Preparando disponibilidad para reproducción...',
      publishedPendingSeedTitle: 'Turno publicado',
      publishedPendingSeedDesc:
        'Tu video ya está publicado y guardado. Puedes reintentar prepararlo para reproducción sin volver a subirlo.',
      retryPrepareP2pBtn: 'Reintentar preparación',
      uploadErrorFallback: 'No se pudo subir el video. Inténtalo nuevamente.',
      fileReferenceExpiredErr:
        'Se perdió el acceso al video seleccionado. Selecciona nuevamente el mismo video para continuar.',
      reselectSameVideoBtn: 'Seleccionar el mismo video',
      queueLockedWarning: 'Tu turno todavía está en espera para poder subir video.',
      stepCompressHeader: 'Subir video',
      stepUploadHeader: 'Subir video',
      compressBtn: 'SUBIR VIDEO',
      recompressBtn: 'Elegir otro video',
      saveToGalleryBtn: 'GUARDAR',
      savingToGallery: 'Guardando...',
      uploadVideoBtn: 'SUBIR VIDEO',
      originalSizeLabel: 'Tamaño',
      compressedSizeLabel: 'Tamaño',
      savedToGalleryConfirmed: 'Guardado en tu dispositivo.',
      savedViaDownloadFallback: 'Descarga iniciada.',
      saveCancelled: 'Cancelado.',
      readyToSelectHint: 'Video listo para subir.',
      selectCompressedPrompt: 'Por ahora, solo puedes subir videos de hasta 40 MB.',
      chooseCompressedBtn: 'Elegir video',
      compressedValidReady: 'Video listo',
      compressedTooLargeErr: 'Por ahora, solo puedes subir videos de hasta 40 MB.',
      compressedTooLargeWarning: 'Por ahora, solo puedes subir videos de hasta 40 MB.',
      compressedMismatchOriginalErr: 'Por ahora, solo puedes subir videos de hasta 40 MB.',
      waitingUploadDisabledHint: 'La subida permanece bloqueada hasta que tu turno se habilite.',
      queueUnlockedReadyHint: 'Tu turno está habilitado.',
      preparingUploadForCompress: 'Preparando video...',
    },
    profile: {
      guestTitle: 'Perfil de usuario',
      guestDesc: 'Inicia sesión para gestionar tu canal público, biografía y contenido programado.',
      guestBtn: 'Iniciar sesión / Crear usuario',
      channelUnavailable: 'Este canal no está disponible o aún no ha completado su registro.',
      settingsAria: 'Configuración del perfil',
      changePhotoTitle: 'Cambiar foto desde galería',
      publicChannelLabel: 'Canal público:',
      followersLabel: 'Seguidores',
      followingBtn: 'Siguiendo',
      followBtn: 'Seguir',
      biographyLabel: 'Biografía',
      bioPlaceholder: 'Describe tu canal y lo que transmites en TELL TV...',
      noBioYet: 'Sin biografía todavía.',
      myScheduledVideosTitle: 'Mis videos programados',
      noScheduledVideos: 'Aún no has programado videos en tu cuenta.',
      noSlotLabel: 'Sin turno',
      watchBtn: 'Ver',
      bioUpdated: 'Biografía actualizada.',
      bioUpdateError: 'No se pudo guardar la biografía en este momento.',
      bioPermissionError: 'No se pudo actualizar tu biografía en este momento.',
      invalidImageFormat: 'Formato de imagen inválido (usa JPG, PNG o WebP).',
      uploadingPhotoStatus: 'Guardando fotografía...',
      avatarBucketNotFound:
        'No se pudo actualizar tu foto de perfil en este momento. Tu foto actual se conservó intacta.',
      photoUpdated: 'Fotografía de perfil actualizada.',
      photoUploadError: 'Error subiendo fotografía.',
      followError: 'No se pudo actualizar el seguimiento en este momento.',
      followPermissionError: 'No se pudo actualizar el seguimiento en este momento.',
      followBusy: 'Procesando...',
      followLoginRequired: 'Inicia sesión con una cuenta verificada para seguir creadores.',
      followTurnChanged: 'El turno cambió antes de confirmar. Pulsa de nuevo para seguir al creador actual.',
      followersListTitle: 'Seguidores',
      followersListEmpty: 'Aún no tiene seguidores.',
      followersListError: 'No se pudo cargar la lista de seguidores.',
      followersListClose: 'Cerrar',
      connectError: 'No se pudo conectar en este momento. Verifica tu conexión e intenta nuevamente.',
      permissionError: 'No se pudo consultar este perfil en este momento.',
      loadError: 'No se pudo cargar la información del canal en este momento.',
    },
    settings: {
      title: 'Configuración',
      closeAria: 'Cerrar configuración',
      languageSectionTitle: 'Idioma de la aplicación',
      languageSectionDesc: 'Elige Inglés (predeterminado) o Español para toda la interfaz.',
      languageSaved: 'Preferencia de idioma actualizada.',
      languageSaveError: 'No se pudo guardar la preferencia de idioma.',
      menuAccount: 'Información de cuenta',
      menuUsername: 'Cambio de nombre de usuario',
      menuPersonal: 'Información personal',
      menuPassword: 'Cambio de contraseña',
      menuPrivacy: 'Privacidad',
      menuNotifications: 'Notificaciones',
      menuTerms: 'Términos y políticas',
      menuHelp: 'Ayuda',
      menuDelete: 'Eliminar cuenta',
      usernameLabel: 'Nombre de usuario',
      autoPublicChannelLabel: 'Canal público automático',
      emailLabel: 'Correo electrónico',
      usernameChangeDescPrefix: 'Al cambiar tu nombre de usuario se actualizará automáticamente tu canal público',
      checkAndUpdateBtn: 'Comprobar y actualizar',
      updatingBtn: 'Actualizando...',
      sameUsernameErr: 'El nombre de usuario es igual al actual.',
      invalidUsernameErr: 'Formato inválido (3-30 minúsculas, números o _).',
      usernameUnavailableErr: 'Ese nombre de usuario no está disponible.',
      usernameUpdatedPrefix: 'Actualizado a',
      fullNamePlaceholder: 'Nombre completo',
      locationPlaceholder: 'Ubicación',
      savePersonalBtn: 'Guardar información personal',
      personalSaved: 'Información personal guardada.',
      personalSaveError: 'Error guardando datos.',
      passwordDesc: 'Para cuentas creadas con correo y contraseña, ingresa tu contraseña actual y la nueva.',
      currentPasswordPlaceholder: 'Contraseña actual',
      newPasswordPlaceholder: 'Nueva contraseña (mínimo 6 caracteres)',
      updatePasswordBtn: 'Actualizar contraseña',
      passwordTooShortErr: 'La nueva contraseña debe tener al menos 6 caracteres.',
      passwordUpdated: 'Contraseña actualizada correctamente.',
      passwordUpdateError: 'No se pudo actualizar la contraseña.',
      privacyPublicChannelToggle: 'Canal público visible en directorio',
      savePrivacyBtn: 'Guardar privacidad',
      adPrivacyOptionsBtn: 'Opciones de privacidad de anuncios',
      adPrivacyOptionsError: 'No se pudieron abrir las opciones de privacidad de anuncios en este momento.',
      notifAlertsToggle: 'Alertas de programación y reservas',
      savePreferenceBtn: 'Guardar preferencia',
      recentNotificationsTitle: 'Notificaciones recientes',
      noNotifications: 'No tienes notificaciones recientes.',
      preferencesUpdated: 'Preferencias actualizadas.',
      preferencesSaveError: 'No se pudieron guardar las preferencias en este momento.',
      acceptedVersionLabel: 'Versión aceptada:',
      helpScheduleTitle: 'Programación sincronizada:',
      helpScheduleBody:
        '1,437 turnos diarios continuos de 1 minuto (12:03 p. m. a 12:00 p. m. del día siguiente), con ventana de transición entre las 12:00 p. m. y las 12:03 p. m.',
      helpLimitTitle: 'Límite por usuario:',
      helpLimitBody: 'Cada usuario puede reservar hasta 1 turno disponible de 1 minuto en el ciclo activo de hoy.',
      helpUploadTitle: 'Subida desde galería:',
      helpUploadBody:
        'Por ahora, solo puedes subir videos de hasta 40 MB y de hasta 1 minuto de duración.',
      deleteWarning:
        'Esta acción eliminará tu cuenta, tu perfil, tu nombre de usuario y tus archivos asociados, liberando tu @usuario inmediatamente.',
      deleteKeyword: 'ELIMINAR',
      deletePlaceholder: 'Escribe "ELIMINAR" para confirmar',
      confirmDeleteAccountBtn: 'Confirmar eliminación de cuenta',
      deletingAccountBtn: 'Eliminando cuenta...',
      reauthRequiredTitle: 'Reautenticación requerida para eliminar tu cuenta',
      reauthPasswordDesc: 'Ingresa tu contraseña actual',
      confirmPassDeleteBtn: 'Confirmar contraseña y eliminar cuenta',
      verifyingDeletingBtn: 'Verificando y eliminando...',
      reauthGoogleDesc: 'Confirma tu cuenta con Google para completar la eliminación definitiva.',
      confirmGoogleDeleteBtn: 'Confirmar con Google y eliminar cuenta',
      reauthPhoneDesc: 'Confirma tu número telefónico mediante código SMS:',
      smsCodePlaceholder: 'Código SMS de verificación',
      verifyCodeDeleteBtn: 'Verificar código y eliminar cuenta',
      sendSmsConfirmBtn: 'Enviar código SMS de confirmación',
    },
    creator: {
      booting: 'Iniciando TELL TV CREATOR...',
      consoleBadge: 'CONSOLA CREATOR',
      deniedTitle: 'Acceso denegado a TELL TV CREATOR',
      authTitle: 'Acceso administrativo TELL TV CREATOR',
      deniedDesc:
        'Esta consola privada está restringida exclusivamente a la cuenta administradora autorizada. Tu cuenta no tiene acceso.',
      authDesc:
        'Inicia sesión exclusivamente con la cuenta administradora autorizada para gestionar el calendario privado, videos programados y usuarios.',
      adminEmailPlaceholder: 'Correo administrador autorizado',
      passwordPlaceholder: 'Contraseña',
      verifying: 'Verificando...',
      enterEmailPassword: 'Entrar con Correo y Contraseña',
      signInWithGoogle: 'Iniciar sesión administrativa con Google',
      backToTellTv: 'Volver a TELL TV',
      navOverview: 'Panel administrativo',
      navCalendar: 'Calendario Privado',
      navScheduledVideos: 'VIDEOS PROGRAMADOS',
      navUsers: 'Usuarios y canales',
      navReservations: 'Reservas',
      navComments: 'Comentarios reportados',
      navIncidents: 'Incidencias y actividad',
      navDiagnostics: 'Diagnóstico y salud',
      viewTellTv: 'Ver TELL TV',
      slotShort: 'Turno',
      kpiActiveReservations: 'Reservas en ciclo activo',
      kpiAdminVideos: 'Videos programados (Admin)',
      kpiActiveUsers: 'Usuarios activos',
      kpiOpenIncidents: 'Incidencias abiertas',
      officialCycleStateTitle: 'Estado del ciclo sincronizado',
      cycleLabel: 'Ciclo:',
      phaseLabel: 'Fase:',
      phaseLive: 'EN VIVO',
      phaseTransition: 'VENTANA DE TRANSICIÓN (12:00–12:03)',
      currentSlotLabel: 'Turno actual:',
      videoStorageLabel: 'Almacenamiento de videos:',
      supabaseConnected: 'Supabase Storage conectado',
      localBackup: 'Respaldo local (configura Supabase en Secrets)',
      recentActivityTitle: 'Actividad reciente',
      privateCalendarTitle: 'Calendario Privado de Programación',
      privateCalendarDesc:
        'Vista mensual y gestión de los 1,437 turnos diarios (1 min · 12:03 PM – 12:00 PM). Puedes reservar múltiples turnos en fechas presentes o futuras.',
      prevMonthAria: 'Mes anterior',
      nextMonthAria: 'Mes siguiente',
      weekdays: ['Dom', 'Lun', 'Mar', 'Mié', 'Jue', 'Vie', 'Sáb'],
      todayBadge: 'HOY',
      availShort: 'disp',
      resShort: 'res',
      selectedDayLabel: 'Día seleccionado:',
      showingSlotsCount: 'Mostrando turnos de 1 minuto',
      filterAll: 'Todos',
      filterAvailable: 'Disponibles',
      filterOccupied: 'Ocupados',
      filterAdminOnly: 'Solo Admin',
      all479: 'Todos (1,437)',
      colSlot: 'Turno',
      colDateSchedule: 'Fecha / Horario',
      colStatus: 'Estado',
      colCreatorVideo: 'Creador / Video',
      colActions: 'Acciones',
      expiredStatus: 'Vencido',
      availableStatus: 'Disponible',
      reservingBtn: 'Reservando...',
      reserveAdminBtn: 'Reservar (Admin)',
      viewBtn: 'Ver',
      rescheduleBtn: 'Reprogramar',
      scheduledVideosTitle: 'VIDEOS PROGRAMADOS',
      scheduledVideosDesc:
        'Biblioteca privada en Supabase Storage. Guarda videos para después, prográmalos en fechas futuras, reemplázalos o elimínalos antes de emitirse.',
      closeFormBtn: 'Cerrar formulario',
      uploadVideoBtn: 'Subir video',
      newAdminVideoTitle: 'Nuevo video administrativo (máx. 1 minuto · recomendado <= 40 MB)',
      titleLabel: 'Título',
      titlePlaceholder: 'Nombre identificador del video',
      videoFileLabel: 'Archivo de video',
      saveWithoutDate: 'Guardar sin fecha aún (Guardado)',
      scheduleDirect: 'Programar directamente en fecha y turno',
      cycleDateLabel: 'Fecha del ciclo',
      slotNumberLabel: 'Número de turno',
      uploadingPct: 'Subiendo:',
      compressingPct: 'Comprimiendo:',
      savingStorageLabel: 'Guardando video...',
      uploadingOptimizingBtn: 'Subiendo y registrando...',
      uploadAndScheduleBtn: 'Subir y programar',
      uploadAndSaveBtn: 'Subir y guardar',
      noVideosInCategory: 'No hay videos en esta categoría dentro de VIDEOS PROGRAMADOS.',
      noDateAssigned: 'Sin fecha asignada (en biblioteca)',
      replacingPrivatePct: 'Reemplazando archivo en almacenamiento privado',
      editScheduleBtn: 'Editar / Programar',
      replaceBtn: 'Reemplazar',
      confirmDeleteBtn: 'Confirmar eliminación',
      deleteBtn: 'Eliminar',
      usersCountLabel: 'Usuarios registrados',
      colUser: 'Usuario',
      colPublicChannel: 'Canal público',
      colFullName: 'Nombre completo',
      colAction: 'Acción',
      suspendBtn: 'Suspender',
      reactivateBtn: 'Reactivar',
      colCycleSlot: 'Ciclo / Turno',
      colOrigin: 'Origen',
      originAdmin: 'Admin',
      originUser: 'Usuario',
      reportedCommentsTitle: 'Comentarios reportados',
      noReportedComments: 'No hay comentarios reportados.',
      reportReasonLabel: 'Motivo del reporte:',
      commentAuthorLabel: 'Comentario',
      unknownAuthor: 'desconocido',
      unavailableText: 'No disponible',
      removeCommentBtn: 'Eliminar comentario',
      dismissBtn: 'Descartar',
      registerIncidentTitle: 'Registrar nueva incidencia',
      incidentTitlePlaceholder: 'Título de la incidencia',
      catBroadcast: 'Transmisión',
      catSecurity: 'Seguridad',
      catSystem: 'Sistema',
      sevLow: 'Severidad Baja',
      sevMedium: 'Severidad Media',
      sevHigh: 'Severidad Alta',
      sevCritical: 'Crítica',
      incidentDescPlaceholder: 'Descripción técnica o operativa...',
      registerIncidentBtn: 'Registrar incidencia',
      incidentsTitle: 'Incidencias',
      noIncidents: 'No hay incidencias registradas.',
      resolveBtn: 'Resolver',
      resolvedBadge: 'resuelta',
      activityLogTitle: 'Registro de actividades',
      diagnosticsTitle: 'Diagnóstico de consistencia y reparación segura',
      diagnosticsDesc:
        'Escanea integridad SQLite, Supabase Storage, Firebase Auth/Firestore, métricas de limpieza automática y programación de 1,437 turnos.',
      analyzingBtn: 'Analizando...',
      liveScanBtn: 'Escaneo en vivo',
      repairingBtn: 'Reparando...',
      safeRepairBtn: 'Ejecutar reparación segura',
      queuePending: 'Pendiente',
      queueInProgress: 'En proceso',
      queueCompleted: 'Completada',
      queueFailed: 'Fallida',
      queueIntervention: 'Requiere intervención',
      integratedSubsystemsTitle: 'Subsistemas integrados',
      overallStatusLabel: 'Estado general:',
      inconsistenciesTitle: 'Inconsistencias detectadas',
      noInconsistencies: 'Sin inconsistencias detectadas en base de datos, almacenamiento ni colas.',
      requiresInterventionBadge: 'Requiere intervención',
      autoRepairableBadge: 'Auto-reparable',
      syncQueueTitle: 'Cola de sincronización y eliminaciones',
      noQueueTasks: 'No hay tareas registradas en cola.',
      rescheduleModalTitle: 'Reprogramar turno',
      currentSlotPrefix: 'Actual:',
      newDateLabel: 'Nueva fecha',
      saveChangeBtn: 'Guardar cambio',
      editVideoModalTitle: 'Editar / Programar video',
      scheduleRescheduleOpt: 'Programar / Reprogramar fecha y turno',
      keepInLibraryOpt: 'Dejar en biblioteca sin fecha (Guardado)',
      dateLabel: 'Fecha',
      saveChangesBtn: 'Guardar cambios',
      savedInLibrary: 'Guardado en biblioteca',
      avatarStorageTitle: 'Almacenamiento de fotografías de perfil (tell-tv-profiles)',
      avatarStorageDesc:
        'Bucket independiente en Supabase Storage para fotografías persistentes entre dispositivos, aislado de tell-tv-videos.',
      avatarBucketReady: 'Bucket verificado',
      avatarBucketMissing: 'Bucket faltante / sin autorización',
      avatarBucketLabel: 'Bucket de perfiles:',
      avatarVideoBucketLabel: 'Bucket de videos (aislado):',
      avatarVisibilityLabel: 'Acceso:',
      avatarVisibilityPrivate: 'Privado (URLs firmadas)',
      avatarVisibilityPublic: 'Público',
      avatarSupabaseCountLabel: 'Verificadas en Supabase',
      avatarRecoverableCountLabel: 'Locales / recuperables',
      avatarOAuthCountLabel: 'OAuth externo',
      avatarMigrateBtn: 'Migrar fotos recuperables',
      avatarMigrateOAuthBtn: 'Incluir Google OAuth',
      avatarMigratingBtn: 'Migrando...',
      avatarMigrationSummaryPrefix: 'Migración de fotografías finalizada:',
      storageMetricsTitle: 'Métricas de Limpieza Automática de Videos',
      storageBytesFreed: 'Espacio liberado',
      storagePending: 'Pendientes',
      storageProcessing: 'En proceso',
      storageVerifiedDeleted: 'Eliminados verificados',
      storagePermanentFailed: 'Fallos permanentes',
      storageProtectedSaved: 'Guardados protegidos',
    },
  },
};

export function mapFirebaseAuthError(err: unknown, fallback: string, lang: Language = 'en'): string {
  const code = (err as { code?: string })?.code || '';
  if (lang === 'es') {
    switch (code) {
      case 'auth/invalid-email':
        return 'El formato del correo electrónico no es válido.';
      case 'auth/weak-password':
        return 'La contraseña es demasiado débil. Usa al menos 6 caracteres.';
      case 'auth/email-already-in-use':
        return 'Ese correo electrónico ya está registrado. Inicia sesión.';
      case 'auth/user-not-found':
        return 'No existe una cuenta registrada con ese correo electrónico.';
      case 'auth/wrong-password':
      case 'auth/invalid-credential':
        return 'Correo o contraseña incorrectos.';
      case 'auth/too-many-requests':
        return 'Demasiados intentos seguidos. Espera unos minutos e inténtalo de nuevo.';
      case 'auth/network-request-failed':
        return 'Error de conexión. Revisa tu conexión a Internet e inténtalo nuevamente.';
      case 'auth/operation-not-allowed':
      case 'auth/configuration-not-found':
        return 'Este método de acceso no está disponible en este momento.';
      case 'auth/popup-closed-by-user':
        return 'Se cerró la ventana de acceso con Google antes de completar el proceso.';
      case 'auth/popup-blocked':
        return 'El navegador bloqueó la ventana emergente de Google. Usa Correo y Contraseña.';
      case 'auth/requires-recent-login':
        return 'Por seguridad, vuelve a iniciar sesión antes de completar esta acción.';
      default:
        return err instanceof Error ? err.message : fallback;
    }
  }

  switch (code) {
    case 'auth/invalid-email':
      return 'Invalid email address format.';
    case 'auth/weak-password':
      return 'Password is too weak. Use at least 6 characters.';
    case 'auth/email-already-in-use':
      return 'This email is already registered. Please sign in.';
    case 'auth/user-not-found':
      return 'No account found with that email address.';
    case 'auth/wrong-password':
    case 'auth/invalid-credential':
      return 'Incorrect email or password.';
    case 'auth/too-many-requests':
      return 'Too many consecutive attempts. Please wait a few minutes and try again.';
    case 'auth/network-request-failed':
      return 'Connection error. Check your Internet connection and try again.';
    case 'auth/operation-not-allowed':
    case 'auth/configuration-not-found':
      return 'This sign-in method is not available right now.';
    case 'auth/popup-closed-by-user':
      return 'Google sign-in window was closed before completing.';
    case 'auth/popup-blocked':
      return 'Browser blocked the Google popup window. Please use Email & Password.';
    case 'auth/requires-recent-login':
      return 'For security, please sign in again before completing this action.';
    default:
      return err instanceof Error ? err.message : fallback;
  }
}
