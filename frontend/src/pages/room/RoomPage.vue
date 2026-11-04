<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch, type Component } from "vue";
import { useRoute, useRouter } from "vue-router";
import { useI18n } from "vue-i18n";
import {
  ChatBubbleLeftRightIcon,
  Cog6ToothIcon,
  UserGroupIcon,
  ClipboardDocumentCheckIcon,
} from "@heroicons/vue/24/outline";
import {
  getRoomById,
  getRoomMembers,
  type Room,
} from "@/infra/api/rooms.api";
import BasePill from "@/ui/base/BasePill.vue";
import BaseButton from "@/ui/base/BaseButton.vue";
import BaseDialog from "@/ui/base/BaseDialog.vue";
import AppTabs from "@/ui/layout/AppTabs.vue";
import RoomPlayerStage from "@/features/room/components/RoomPlayerStage.vue";
import RoomPlaybackControls from "@/features/room/components/RoomPlaybackControls.vue";
import RoomChatTab from "@/features/room/components/workspace/RoomChatTab.vue";
import RoomMembersTab from "@/features/room/components/workspace/RoomMembersTab.vue";
import RoomRequestsTab from "@/features/room/components/workspace/RoomRequestsTab.vue";
import RoomSettingsTab from "@/features/room/components/workspace/RoomSettingsTab.vue";
import type { MemberStatus, RoomPanelKey, RoomRole } from "@/features/room/types";
import type { ChatSegment } from "@/features/chat/types";
import { useRoomTheaterLayout } from "@/features/room/composables/useRoomTheaterLayout";
import { useRoomWorkspaceLayout } from "@/features/room/composables/useRoomWorkspaceLayout";
import {
  useRoomSettingsState,
  type RoomSettingsSavePayload,
} from "@/features/room/composables/useRoomSettingsState";
import {
  useRoomPlaybackState,
  type RoomPlayerStageHandle,
} from "@/features/room/composables/useRoomPlaybackState";
import { useRoomJoinRequests } from "@/features/room/composables/useRoomJoinRequests";
import { useRoomMemberActions } from "@/features/room/composables/useRoomMemberActions";
import { useRoomRealtimeSession } from "@/features/room/composables/useRoomRealtimeSession";
import {
  useRoomPlaybackSync,
  type DisplayResourceStatus,
} from "@/features/room/composables/useRoomPlaybackSync";
import { type RoomRealtimeSessionClosed } from "@/infra/realtime/roomRealtime";
import { useMessagesStore } from "@/stores/messages.store";
import { useEntitiesStore } from "@/stores/entities.store";
import { useAuthStore } from "@/stores/auth.store";
import { useAssetsStore } from "@/stores/assets.store";
import { useToastsStore } from "@/stores/toasts.store";
import { resolveMediaUrl } from "@/infra/media";
import { getBackendErrorMessage } from "@/infra/http/client";
import type { MessageResponse } from "@/infra/api/messages.api";
import { bilibiliDesktop, type BilibiliLocalMedia } from "@/infra/bilibili-desktop";
import type { RoomRealtimeVideoSourceState } from "@/infra/realtime/roomRealtime";
import { getQfaceLabel, getQfaceUrl } from "@/features/chat/emoji";
import { stripChatTextCursorAnchors } from "@/features/chat/segments";
import { useRoomDanmakuSettings } from "@/features/room/composables/useRoomDanmakuSettings";
import { useBilibiliDanmakuSettings } from '@/features/room/composables/useBilibiliDanmakuSettings';
import {
  ROOM_DANMAKU_LANES,
  type ChatDanmakuItem,
  type ChatDanmakuSegment,
} from "@/features/room/danmaku/types";

const { t, te } = useI18n();
const route = useRoute();
const router = useRouter();
const auth = useAuthStore();
const entitiesStore = useEntitiesStore();
const messagesStore = useMessagesStore();
const assetsStore = useAssetsStore();
const toasts = useToastsStore();

type RoomRoleState = RoomRole | "unknown";

const room = ref<Room | null>(null);
const isLoading = ref(false);
const error = ref("");
const membersLoading = ref(false);
const membersError = ref("");
const mainGridRef = ref<HTMLElement | null>(null);
const playerStageRef = ref<RoomPlayerStageHandle | null>(null);
const localBilibiliMedia = ref<BilibiliLocalMedia | null>(null);
const bilibiliSourceError = ref("");
const bilibiliPanelOpenKey = ref(0);
let lastBilibiliPanelPromptKey = "";
let preparedBilibiliMedia: BilibiliLocalMedia | null = null;
let bilibiliResolveRequest = 0;
let loadedBilibiliSourceKey = "";
const isWebFullscreen = ref(false);
const danmakuItems = ref<ChatDanmakuItem[]>([]);
let danmakuSequence = 0;

const roomId = computed(() => {
  const raw = route.params.id;
  const parsed = Number(raw);
  return Number.isFinite(parsed) ? parsed : 0;
});

const currentUserRole = ref<RoomRoleState>("unknown");
const activePanel = ref<RoomPanelKey>("chat");
const panelBeforeTheater = ref<RoomPanelKey>("chat");
const canManageRoomRequests = computed(() =>
  currentUserRole.value === "owner" || currentUserRole.value === "manager");
const currentUserIsOwner = computed(() => currentUserRole.value === "owner");
const currentUserCanRemoveMembers = computed(() =>
  currentUserRole.value === "owner" || currentUserRole.value === "manager");
const memberDangerActionDisabled = computed(() => currentUserRole.value === "unknown");

const allPanelOptions = computed<{ key: RoomPanelKey; label: string; badge?: string; icon?: Component }[]>(() => [
  { key: "chat", label: t("room.tabs.chat"), icon: ChatBubbleLeftRightIcon },
  { key: "members", label: t("room.tabs.members"), icon: UserGroupIcon },
  {
    key: "requests",
    label: t("room.tabs.requests"),
    badge: roomRequestItems.value.length > 0 ? String(roomRequestItems.value.length) : undefined,
    icon: ClipboardDocumentCheckIcon,
  },
  { key: "settings", label: t("room.tabs.settings"), icon: Cog6ToothIcon },
]);

const panelOptions = computed(() => {
  if (!canManageRoomRequests.value) {
    return allPanelOptions.value.filter((panel) =>
      panel.key === "chat" || panel.key === "members" || panel.key === "settings");
  }

  return allPanelOptions.value;
});

const roomMessagesState = computed(() => messagesStore.getRoomState(roomId.value));
const roomChatMessages = computed(() => messagesStore.getRoomChatMessages(roomId.value));
const entityRoomMembers = computed(() => entitiesStore.getRoomMembers(roomId.value));
const {
  danmakuSettings,
  setDanmakuEnabled,
  setDanmakuOpacity,
  setDanmakuSpeed,
} = useRoomDanmakuSettings(roomId);
const { bilibiliDanmakuSettings, setBilibiliDanmakuSettings } = useBilibiliDanmakuSettings(
  roomId, computed(() => auth.me?.id ?? 0));
const playback = useRoomPlaybackState({
  roomId,
  playerStageRef,
  t,
});
const {
  playbackIsPlaying,
  playbackDisplayProgress,
  playbackBufferedProgress,
  playbackBufferedRanges,
  playbackCanSeek,
  playbackVolume,
  playbackCurrentTime,
  playbackDuration,
  playbackSourceType,
  playbackSourceUrl,
  playbackSourceFile,
  playbackSourceFileName,
  playbackSourceFileHash,
  playbackSourceRevision,
  playbackTimelineLabel,
  togglePlayback: toggleLocalPlayback,
  handlePlaybackProgressChange: handleLocalPlaybackProgressChange,
  handlePlaybackDurationChange,
  handlePlaybackTimeChange,
  handleApplyPlaybackSource: applyLocalPlaybackSource,
  applyRealtimeVideoSource,
  applyRealtimePlaybackState,
  handleCopyPlayerScreenshot,
  loadLocalPlaybackVolume,
  handlePlaybackVolumeChange,
  handlePlaybackCanSeekChange,
  resetPlaybackState,
  resetPlaybackVolume,
} = playback;
const memberActions = useRoomMemberActions({
  roomId,
  router,
  t,
  syncCurrentUserRole,
  fetchRoomRequests: (options) => fetchRoomRequests(options),
});
const {
  isLeavingRoom,
  isDisbandingRoom,
  invitingMemberUserIds,
  settingManagerUserIds,
  removingMemberUserIds,
  handleLeaveRoom,
  handleDisbandRoom,
  handleInviteUser,
  handleSetMemberManager,
  handleUnsetMemberManager,
  handleRemoveRoomMember,
  resetMemberActionState,
} = memberActions;
const {
  requestsLoading,
  requestsError,
  roomRequestItems,
  pendingMemberInviteStates,
  fetchRoomRequests,
  isRequestActionLoading,
  approveRequest,
  rejectRequest,
  resetRoomRequestsState,
} = useRoomJoinRequests({
  roomId,
  canManageRoomRequests,
  optimisticInviteUserIds: invitingMemberUserIds,
  t,
});
const layout = useRoomWorkspaceLayout({
  activePanel,
  roomId: computed(() => room.value?.id),
  isLoading,
});
const theaterLayout = useRoomTheaterLayout(roomId);
const isMobileTheaterMode = computed(() =>
  theaterLayout.isTheaterMode.value && theaterLayout.isNarrowTheaterViewport.value);
const mainGridStyle = computed(() => layout.mainGridStyle.value);
const workspaceCardStyle = computed(() => layout.workspaceCardStyle.value);
const effectiveMainGridStyle = computed(() =>
  theaterLayout.isTheaterMode.value
    ? theaterLayout.theaterMainGridStyle.value
    : mainGridStyle.value);
const effectiveWorkspaceCardStyle = computed(() =>
  theaterLayout.isTheaterMode.value ? undefined : workspaceCardStyle.value);
const hasOlderMessages = computed(() => roomMessagesState.value.nextBeforeId != null);
const {
  roomSettings,
  roomSettingsLoading,
  roomSettingsError,
  roomSettingsSaving,
  localSyncStrategy,
  localSyncOptions,
  loadLocalSyncStrategy,
  resetRoomSettingsState,
  fetchRoomSettings,
  handleSaveRoomSettings,
} = useRoomSettingsState({
  roomId,
  room,
  currentUserRole,
  canManageRoomSettings: canManageRoomRequests,
  isOwner: currentUserIsOwner,
});
const realtime = useRoomRealtimeSession({
  roomId,
  refreshRoom: () => fetchRoom({ silent: true }),
  refreshRoomMembers: fetchRoomMembers,
  refreshRoomRequests: () => fetchRoomRequests({ force: true }),
  refreshRoomSettings: fetchRoomSettings,
  onSessionClosed: handleRealtimeSessionClosed,
  onRealtimeMessage: handleRealtimeMessage,
  onRealtimeReconnected: fetchRoomMessages,
});
const playbackSync = useRoomPlaybackSync({
  roomId,
  currentUserRole,
  roomSettings,
  routeRequiresSyncGate: () => route.meta.requiresSyncGate === true,
  realtime,
  bilibiliMedia: localBilibiliMedia,
  playback: {
    playbackIsPlaying,
    playbackCurrentTime,
    playbackDuration,
    playbackSourceType,
    playbackSourceUrl,
    playbackSourceFile,
    playbackSourceFileHash,
    toggleLocalPlayback,
    handleLocalPlaybackProgressChange,
    applyLocalPlaybackSource,
    applyRealtimeVideoSource,
    applyRealtimePlaybackState,
  },
  t,
  te,
});
const {
  syncGateState,
  localResourceStatus,
  sourcePanelOpenKey,
  sourcePanelCloseKey,
  sourceApplying,
  sourceHashProgress,
  canControlRealtimePlayback,
  roomRuntimeLocalFileHash,
  needsRoomLocalFileSelection,
  sourcePanelMessage,
  sourcePanelMessageTone,
  unlockSyncGate,
  handleManualSyncNow,
  handlePlaybackPlayStateChange,
  handleApplyPlaybackSource,
  togglePlayback,
  handlePlaybackProgressChange,
  handleResourceStatusChange,
  handleRealtimeVideoSourceEvent,
  handleRealtimePlaybackEvent,
  resetPlaybackSyncState,
} = playbackSync;

function selectBilibili(media: BilibiliLocalMedia) {
  preparedBilibiliMedia = media;
  void handleApplyPlaybackSource({
    sourceType: "bilibili",
    bilibili: { bvid: media.bvid, cid: media.cid, page: media.page },
    externalUrl: "",
    localFile: null,
  });
}

function clearLocalBilibili() {
  bilibiliResolveRequest++;
  loadedBilibiliSourceKey = "";
  preparedBilibiliMedia = null;
  localBilibiliMedia.value = null;
  if (realtime.roomVideoSource.value?.source_type === "bilibili") {
    bilibiliSourceError.value = t("room.sourcePanel.bilibiliNotLoggedIn");
  }
}

async function resolveRoomBilibiliSource(source: RoomRealtimeVideoSourceState | null) {
  const sourceKey = source?.source_type === "bilibili" && source.bilibili
    ? `${source.room_id}:${source.source_revision}:${source.bilibili.bvid}:${source.bilibili.cid}`
    : "";
  if (sourceKey && sourceKey === loadedBilibiliSourceKey && localBilibiliMedia.value) return;
  const request = ++bilibiliResolveRequest;
  loadedBilibiliSourceKey = "";
  localBilibiliMedia.value = null;
  bilibiliSourceError.value = "";
  if (source?.source_type !== "bilibili") {
    preparedBilibiliMedia = null;
    return;
  }
  if (!source.bilibili) {
    bilibiliSourceError.value = t("room.playback.errors.playFailed");
    return;
  }
  if (!bilibiliDesktop) {
    bilibiliSourceError.value = t("room.sourcePanel.bilibiliDesktopOnly", { client: t("room.sourcePanel.bilibiliClient") });
    return;
  }
  const token = localStorage.getItem("access_token");
  const userId = auth.me?.id;
  if (!token || userId == null) {
    bilibiliSourceError.value = t("room.sourcePanel.bilibiliNotLoggedIn");
    return;
  }
  try {
    const selection = source.bilibili;
    const media = preparedBilibiliMedia?.bvid === selection.bvid &&
      preparedBilibiliMedia.cid === selection.cid
      ? preparedBilibiliMedia
      : await bilibiliDesktop.resolve(token, selection.bvid, selection.cid);
    if (request !== bilibiliResolveRequest || roomId.value !== source.room_id ||
      auth.me?.id !== userId || realtime.roomVideoSource.value?.source_revision !== source.source_revision) return;
    loadedBilibiliSourceKey = sourceKey;
    localBilibiliMedia.value = media;
  } catch (error) {
    if (request !== bilibiliResolveRequest || roomId.value !== source.room_id) return;
    bilibiliSourceError.value = error instanceof Error && error.message.includes("BILIBILI_LOGIN_REQUIRED")
      ? t("room.sourcePanel.bilibiliNotLoggedIn")
      : t("room.playback.errors.playFailed");
  }
}
const presentUserIds = computed(() => new Set(realtime.presentUserIds.value));
const displayResourceStatusByUserId = computed(() => {
  const statuses = new Map<number, DisplayResourceStatus>(
    realtime.userResourceStates.value.map((state) => [state.user_id, state.status]),
  );
  if (auth.me?.id && realtime.isRealtimeActive.value && presentUserIds.value.has(auth.me.id)) {
    statuses.set(auth.me.id, localResourceStatus.value);
  }
  return statuses;
});
const bilibiliPlaybackBlocked = computed(() =>
  playbackSourceType.value === "bilibili" && (
    !localBilibiliMedia.value || localResourceStatus.value !== "ready" ||
    !realtime.hasPresenceSnapshot.value ||
    realtime.presentUserIds.value.some((userId) => displayResourceStatusByUserId.value.get(userId) !== "ready")
  ));
watch([() => realtime.roomVideoSource.value, bilibiliSourceError], ([source, error]) => {
  if (source?.source_type !== "bilibili" || !error) return;
  const key = `${source.room_id}:${source.source_revision}`;
  if (key === lastBilibiliPanelPromptKey) return;
  lastBilibiliPanelPromptKey = key;
  bilibiliPanelOpenKey.value++;
});
const roomMemberItems = computed(() => entityRoomMembers.value.map((member) => {
  const user = entitiesStore.getUser(member.user_id);
  const memberStatus: MemberStatus =
    realtime.isRealtimeActive.value && realtime.hasPresenceSnapshot.value && presentUserIds.value.has(member.user_id)
      ? displayResourceStatusByUserId.value.get(member.user_id) ?? "idle"
      : "offline";

  return {
    id: member.user_id,
    name:
      user?.username ||
      user?.email ||
      `User #${member.user_id}`,
    email: user?.email ?? null,
    avatarUrl: resolveMediaUrl(user?.avatar_url),
    role: member.role,
    status: memberStatus,
  };
}));
const roomMemberStatusByUserId = computed<Map<number, MemberStatus>>(() =>
  new Map(roomMemberItems.value.map((member) => [member.id, member.status])));
const syncPolicyStatusLabel = computed(() => {
  if (roomSettingsError.value && !roomSettings.value) {
    return t("room.playback.syncPolicyUnavailable");
  }

  if (!roomSettings.value) {
    return t("room.playback.syncPolicyLoading");
  }

  if (roomSettings.value?.sync_policy === "disabled") {
    return t("room.playback.syncPolicyManual");
  }

  return t("room.playback.syncPolicyAuto");
});

function isTheaterFullscreenActive() {
  return Boolean(
    mainGridRef.value &&
      document.fullscreenElement === mainGridRef.value,
  );
}

async function enterTheaterFullscreen() {
  try {
    await mainGridRef.value?.requestFullscreen?.();
  } catch {
    // The CSS theater layout still works when browser fullscreen is unavailable.
  }
}

async function exitTheaterFullscreen() {
  if (!isTheaterFullscreenActive()) return;

  try {
    await document.exitFullscreen?.();
  } catch {
    // Browser may already be exiting fullscreen.
  }
}

async function toggleTheaterMode() {
  if (theaterLayout.isTheaterMode.value) {
    await exitTheaterFullscreen();
    theaterLayout.setTheaterMode(false);
    activePanel.value = panelBeforeTheater.value;
    return;
  }

  if (!theaterLayout.canUseTheaterMode.value) return;

  panelBeforeTheater.value = activePanel.value;
  activePanel.value = "chat";
  theaterLayout.setTheaterMode(true);
  await enterTheaterFullscreen();
}

async function setWebFullscreen(active: boolean) {
  if (isWebFullscreen.value === active) return;

  if (active && theaterLayout.isTheaterMode.value) {
    await exitTheaterFullscreen();
    theaterLayout.setTheaterMode(false);
    activePanel.value = panelBeforeTheater.value;
  }

  isWebFullscreen.value = active;
  document.body.classList.toggle("icinema-room-web-fullscreen-active", active);
}

function toggleWebFullscreen() {
  void setWebFullscreen(!isWebFullscreen.value);
}

function handleRoomKeydown(event: KeyboardEvent) {
  if (event.key !== "Escape" || !isWebFullscreen.value) return;
  event.preventDefault();
  void setWebFullscreen(false);
}

function syncTheaterFullscreenState() {
  if (!theaterLayout.isTheaterMode.value) return;
  if (theaterLayout.isNarrowTheaterViewport.value) return;
  if (document.fullscreenElement) return;

  theaterLayout.setTheaterMode(false);
  activePanel.value = panelBeforeTheater.value;
}

function syncCurrentUserRole() {
  const meId = auth.me?.id;
  if (!meId) {
    currentUserRole.value = "unknown";
    return;
  }

  if (room.value?.owner_id === meId) {
    currentUserRole.value = "owner";
    return;
  }

  const selfMember = entityRoomMembers.value.find((member) => member.user_id === meId);
  if (selfMember) {
    currentUserRole.value = selfMember.role;
    return;
  }

  currentUserRole.value = "unknown";
}

async function fetchRoom(options?: { silent?: boolean }) {
  if (!roomId.value) {
    error.value = t("room.invalidId");
    return;
  }

  const shouldShowLoading = !options?.silent && !room.value;
  if (shouldShowLoading) {
    isLoading.value = true;
  }
  error.value = "";

  try {
    room.value = await getRoomById(roomId.value);
    entitiesStore.upsertRoom(room.value);
    loadLocalSyncStrategy();
    loadLocalPlaybackVolume();
    syncCurrentUserRole();
  } catch (e: any) {
    if (!options?.silent) {
      room.value = null;
    }
    error.value =
      getBackendErrorMessage(e) ||
      t("room.loadFailed");
  } finally {
    if (shouldShowLoading) {
      isLoading.value = false;
    }
  }
}

async function fetchRoomMembers() {
  if (!roomId.value) {
    membersError.value = t("room.invalidId");
    return;
  }

  membersLoading.value = true;
  membersError.value = "";

  try {
    const response = await getRoomMembers(roomId.value);
    entitiesStore.upsertRoomMembers(response.items);
    syncCurrentUserRole();
    await fetchRoomRequests({ force: true });
  } catch (e: any) {
    membersError.value =
      getBackendErrorMessage(e) ||
      t("room.membersLoadFailed");
  } finally {
    membersLoading.value = false;
  }
}

async function fetchRoomMessages() {
  if (!roomId.value) return;

  try {
    await messagesStore.refreshRoomMessages(roomId.value, 20);
  } catch {
    // messages.store already keeps the error state for the panel
  }
}

async function loadOlderRoomMessages() {
  if (!roomId.value) return;

  try {
    await messagesStore.loadOlderMessages(roomId.value, 20);
  } catch {
    // messages.store already keeps the error state for the panel
  }
}

async function handleSend(segments: ChatSegment[]) {
  if (!roomId.value) return;

  try {
    await messagesStore.sendSegments(roomId.value, segments);
  } catch (error) {
    // messages.store already keeps the error state for the panel
    toasts.push({
      message: t("room.chatSendFailed"),
      tone: "danger",
    });
    throw error;
  }
}

async function handleSaveSettings(payload: RoomSettingsSavePayload) {
  const saved = await handleSaveRoomSettings(payload);
  if (!saved) return;

  setDanmakuEnabled(payload.danmakuEnabled);
  setDanmakuOpacity(payload.danmakuOpacity);
  setDanmakuSpeed(payload.danmakuSpeed);
  setBilibiliDanmakuSettings(payload.bilibiliDanmaku);
}

function mapChatSegmentsToDanmakuSegments(segments: ChatSegment[]) {
  const result: ChatDanmakuSegment[] = [];

  segments.forEach((segment) => {
    if (segment.type === "text") {
      const text = stripChatTextCursorAnchors(segment.content);
      if (text) {
        result.push({ type: "text", text });
      }
      return;
    }

    if (segment.type === "emoji") {
      const src = assetsStore.getAssetDisplayUrl("qface", segment.emojiId) || getQfaceUrl(segment.emojiId);
      if (src) {
        result.push({
          type: "qface",
          emojiId: segment.emojiId,
          src,
          alt: getQfaceLabel(segment.emojiId),
        });
      } else {
        result.push({ type: "text", text: getQfaceLabel(segment.emojiId) });
      }
      return;
    }

    result.push({
      type: "text",
      text: segment.kind === "sticker"
        ? t("room.danmaku.stickerTag")
        : t("room.danmaku.imageTag"),
    });
  });

  return result;
}

function estimateDanmakuWidth(segments: ChatDanmakuSegment[]) {
  const textWidth = segments.reduce((total, segment) => {
    if (segment.type === "qface") return total + 26;
    return total + Array.from(segment.text).reduce((sum, char) => {
      return sum + (/[\u3400-\u9fff\uff00-\uffef]/.test(char) ? 15 : 8);
    }, 0);
  }, 0);

  return Math.min(640, Math.max(96, 58 + textWidth));
}

function getDanmakuDurationMs() {
  return Math.round(9000 / Math.max(0.5, Math.min(2, danmakuSettings.value.speed)));
}

function canUseDanmakuLane(lane: number, now: number) {
  const duration = getDanmakuDurationMs();
  const viewportWidth = Math.max(320, window.innerWidth || 0);
  const spacing = 28;

  return !danmakuItems.value.some((item) => {
    if (item.lane !== lane) return false;

    const elapsed = now - item.createdAt;
    if (elapsed >= duration) return false;

    const totalDistance = viewportWidth + item.estimatedWidth;
    const moved = totalDistance * (elapsed / duration);
    const itemRightEdge = viewportWidth + item.estimatedWidth - moved;

    return itemRightEdge > viewportWidth - spacing || elapsed < 260;
  });
}

function chooseDanmakuLane(now: number) {
  for (let lane = 0; lane < ROOM_DANMAKU_LANES; lane += 1) {
    if (canUseDanmakuLane(lane, now)) {
      return lane;
    }
  }

  const laneCounts = Array.from({ length: ROOM_DANMAKU_LANES }, (_, lane) => ({
    lane,
    count: danmakuItems.value.filter((item) => item.lane === lane).length,
  }));

  laneCounts.sort((a, b) => a.count - b.count || a.lane - b.lane);
  return laneCounts[0]?.lane ?? 0;
}

function pushChatDanmaku(messageId: number) {
  if (!danmakuSettings.value.enabled) return;

  const message = messagesStore
    .getRoomChatMessages(roomId.value)
    .find((item) => item.id === messageId);
  if (!message) return;

  const segments = mapChatSegmentsToDanmakuSegments(message.segments);
  if (segments.length === 0) return;

  const now = Date.now();
  const estimatedWidth = estimateDanmakuWidth(segments);
  const lane = chooseDanmakuLane(now);
  danmakuSequence += 1;
  danmakuItems.value = [
    ...danmakuItems.value.slice(-48),
    {
      id: `${message.id}-${danmakuSequence}`,
      lane,
      createdAt: now,
      estimatedWidth,
      avatarUrl: message.avatarUrl,
      avatarName: message.author,
      segments,
    },
  ];
}

function handleRealtimeMessage(payload: MessageResponse) {
  if (payload.room_id !== roomId.value) return;
  pushChatDanmaku(payload.id);
}

function removeDanmaku(id: string) {
  danmakuItems.value = danmakuItems.value.filter((item) => item.id !== id);
}

function handleRealtimeSessionClosed(payload: RoomRealtimeSessionClosed) {
  if (payload.reason === "entered_elsewhere") {
    playerStageRef.value?.pauseVideo();
    return;
  }

  if (payload.reason === "room_deleted") {
    messagesStore.clearRoom(roomId.value);
  }

  toasts.push({
    message: t(`room.realtime.sessionClosed.${payload.reason}`),
    tone: "warning",
  });

  if (payload.reason === "removed_from_room" || payload.reason === "room_deleted") {
    void router.push("/");
  }
}

onMounted(() => {
  document.addEventListener("fullscreenchange", syncTheaterFullscreenState);
  document.addEventListener("keydown", handleRoomKeydown);
  void fetchRoom();
  void fetchRoomMessages();
  void fetchRoomMembers();
});

onBeforeUnmount(() => {
  bilibiliResolveRequest++;
  unsubscribeBilibiliLogin?.();
  document.removeEventListener("fullscreenchange", syncTheaterFullscreenState);
  document.removeEventListener("keydown", handleRoomKeydown);
  document.body.classList.remove("icinema-room-web-fullscreen-active");
});
watch(roomId, () => {
  lastBilibiliPanelPromptKey = "";
  bilibiliResolveRequest++;
  loadedBilibiliSourceKey = "";
  preparedBilibiliMedia = null;
  localBilibiliMedia.value = null;
  bilibiliSourceError.value = "";
  currentUserRole.value = "unknown";
  resetPlaybackSyncState();
  resetRoomRequestsState();
  resetRoomSettingsState();
  resetMemberActionState();
  resetPlaybackVolume();
  resetPlaybackState();
  danmakuItems.value = [];
  void setWebFullscreen(false);
  theaterLayout.setTheaterMode(false);
  void fetchRoom();
  void fetchRoomMessages();
  void fetchRoomMembers();
});
watch(panelOptions, (nextPanels) => {
  if (!nextPanels.some((panel) => panel.key === activePanel.value)) {
    activePanel.value = nextPanels[0]?.key ?? "chat";
  }
});
watch(() => auth.me?.id, () => {
  preparedBilibiliMedia = null;
  loadedBilibiliSourceKey = "";
  void resolveRoomBilibiliSource(realtime.roomVideoSource.value);
  syncCurrentUserRole();
});
const unsubscribeBilibiliLogin = bilibiliDesktop?.onLoginComplete(({ userId }) => {
  if (auth.me?.id === userId) {
    loadedBilibiliSourceKey = "";
    void resolveRoomBilibiliSource(realtime.roomVideoSource.value);
  }
});
watch(() => realtime.roomVideoSource.value, (source) => {
  void resolveRoomBilibiliSource(source);
}, { immediate: true });
watch([roomId, currentUserRole], () => {
  void fetchRoomRequests();
  void fetchRoomSettings();
});
watch(activePanel, (panel) => {
  if (panel === "requests") {
    void fetchRoomRequests();
  }
});

watch(
  () => realtime.roomVideoSourceEvent.value,
  (event) => {
    handleRealtimeVideoSourceEvent(event);
  },
);
watch(
  () => realtime.roomPlaybackEvent.value,
  (event) => {
    handleRealtimePlaybackEvent(event);
  },
);
watch(
  () => theaterLayout.isTheaterMode.value,
  (active) => {
    if (!active) {
      void exitTheaterFullscreen();
      return;
    }
    void setWebFullscreen(false);
  },
);
watch(
  () => theaterLayout.canUseTheaterMode.value,
  async (canUse) => {
    if (canUse || !theaterLayout.isTheaterMode.value) return;
    await exitTheaterFullscreen();
    theaterLayout.setTheaterMode(false);
    activePanel.value = panelBeforeTheater.value;
  },
);
</script>

<template>
  <BaseLayout :max-width="1320">
    <div class="roomShell">
      <div v-if="isLoading" class="state">{{ t("common.loading") }}</div>

      <div v-else-if="error" class="state error">{{ error }}</div>

      <template v-else-if="room">
        <BaseCard v-if="!theaterLayout.isTheaterMode.value" class="topStrip">
          <div class="roomIntro">
            <h2 class="roomName">{{ room.name }}</h2>
          </div>

          <div class="statusBar">
            <BasePill tone="default">{{ syncPolicyStatusLabel }}</BasePill>
          </div>
        </BaseCard>

        <div
          ref="mainGridRef"
          class="mainGrid"
          :class="{
            theaterMode: theaterLayout.isTheaterMode.value,
            mobileTheaterMode: isMobileTheaterMode,
            webFullscreen: isWebFullscreen,
          }"
          :style="effectiveMainGridStyle"
        >
          <section
            :ref="(el) => { layout.setStageColumnEl(el as HTMLElement | null); }"
            class="stageColumn"
          >
            <BaseCard class="stageCard">
              <div
                class="stageContent"
                :inert="syncGateState === 'locked'"
              >
                <RoomPlayerStage
                  ref="playerStageRef"
                  class="playerStage"
                  :title="t('room.playback.emptyTitle')"
                  :hint="t('room.playback.emptyHint')"
                  :source-type="playbackSourceType"
                  :source-url="playbackSourceUrl"
                  :source-file="playbackSourceFile"
                  :source-revision="playbackSourceRevision"
                  :local-bilibili="localBilibiliMedia"
                  :source-error="bilibiliSourceError"
                  :volume="playbackVolume"
                  :video-fullscreen-label="t('room.playback.controls.videoFullscreen')"
                  :exit-video-fullscreen-label="t('room.playback.controls.exitVideoFullscreen')"
                  :web-fullscreen-label="t('room.playback.controls.webFullscreen')"
                  :exit-web-fullscreen-label="t('room.playback.controls.exitWebFullscreen')"
                  :theater-mode-label="t('room.playback.controls.theaterMode')"
                  :exit-theater-mode-label="t('room.playback.controls.exitTheaterMode')"
                  :is-web-fullscreen="isWebFullscreen"
                  :is-theater-mode="theaterLayout.isTheaterMode.value"
                  :theater-mode-available="theaterLayout.canUseTheaterMode.value"
                  :flush-layout="isMobileTheaterMode"
                  :danmaku-items="danmakuItems"
                  :danmaku-opacity="danmakuSettings.opacity"
                  :danmaku-speed="danmakuSettings.speed"
                  :bilibili-danmaku-settings="bilibiliDanmakuSettings"
                  :chat-send-label="t('room.chat.send')"
                  :chat-sending="roomMessagesState.isSending"
                  :send-chat-message="handleSend"
                  @toggle-web-fullscreen="toggleWebFullscreen"
                  @toggle-theater-mode="toggleTheaterMode"
                  @danmaku-expired="removeDanmaku"
                  @play-state-change="handlePlaybackPlayStateChange"
                  @resource-status-change="handleResourceStatusChange"
                  @duration-change="handlePlaybackDurationChange"
                  @time-change="handlePlaybackTimeChange"
                  @buffered-progress-change="playbackBufferedProgress = $event"
                  @buffered-ranges-change="playbackBufferedRanges = $event"
                  @seek-capability-change="handlePlaybackCanSeekChange"
                />

        <RoomPlaybackControls
          :room-id="roomId"
                  class="playbackControls"
                  :is-playing="playbackIsPlaying"
                  :progress="playbackDisplayProgress"
                  :buffered-progress="playbackBufferedProgress"
                  :buffered-ranges="playbackBufferedRanges"
                  :seek-disabled="!playbackCanSeek"
                  :play-disabled="!playbackIsPlaying && bilibiliPlaybackBlocked"
                  :play-disabled-label="t('room.playback.errors.bilibili_playback_members_not_ready')"
                  :volume="playbackVolume"
                  :source-type="playbackSourceType"
                  :source-url="playbackSourceUrl"
                  :source-file-name="playbackSourceFileName"
                  :current-time="playbackCurrentTime"
                  :duration="playbackDuration"
                  :timeline-label="playbackTimelineLabel"
                  :play-label="t('room.playback.controls.play')"
                  :pause-label="t('room.playback.controls.pause')"
                  :sync-label="t('room.playback.controls.syncNow')"
                  :source-label="t('room.playback.controls.source')"
                  :source-panel-title="t('room.sourcePanel.title')"
                  :omofun="realtime.roomVideoSource.value?.omofun"
                  :source-revision="realtime.roomVideoSource.value?.source_revision ?? 0"
                  :source-attention="needsRoomLocalFileSelection"
                  :source-panel-open-key="sourcePanelOpenKey"
                  :source-panel-bilibili-open-key="bilibiliPanelOpenKey"
                  :source-panel-close-key="sourcePanelCloseKey"
                  :local-room-target-set="Boolean(roomRuntimeLocalFileHash)"
                  :can-set-local-room-target="canControlRealtimePlayback"
                  :source-message="sourcePanelMessage"
                  :source-message-tone="sourcePanelMessageTone"
                  :source-hash-progress="sourceHashProgress"
                  :source-applying="sourceApplying"
                  :flush-layout="isMobileTheaterMode"
                  :volume-label="t('room.playback.controls.volume')"
                  @toggle-play="togglePlayback"
                  @sync-now="handleManualSyncNow"
                  @update:progress="handlePlaybackProgressChange"
                  @update:volume="handlePlaybackVolumeChange"
                  @apply-source="handleApplyPlaybackSource"
                  @select-bilibili="selectBilibili"
                  @clear-bilibili-local="clearLocalBilibili"
                />
              </div>

              <button
                v-if="syncGateState === 'locked'"
                class="stageSyncGateOverlay"
                type="button"
                @click="unlockSyncGate"
              >
                <span class="stageSyncGatePrompt">
                  <span class="stageSyncGateTitle">{{ t('room.playback.syncGateStart') }}</span>
                </span>
              </button>
            </BaseCard>
          </section>

          <div
            v-if="theaterLayout.isTheaterMode.value && !theaterLayout.isNarrowTheaterViewport.value"
            class="theaterDivider"
            :class="{ resizing: theaterLayout.isResizing.value }"
            role="separator"
            aria-orientation="vertical"
            :aria-label="t('room.playback.resizeChatPanel')"
            @pointerdown="theaterLayout.startWorkspaceResize"
          >
            <span class="dividerHandle" />
          </div>

          <aside
            :ref="(el) => { layout.setWorkspaceColumnEl(el as HTMLElement | null); }"
            class="workspaceColumn"
          >
            <BaseCard
              class="workspaceCard"
              :class="{ theaterWorkspaceCard: theaterLayout.isTheaterMode.value }"
              :style="effectiveWorkspaceCardStyle"
            >
              <AppTabs
                v-if="!theaterLayout.isTheaterMode.value"
                v-model="activePanel"
                :items="panelOptions"
              />

              <RoomChatTab
                v-show="activePanel === 'chat'"
                :room-key="roomId"
                :active="activePanel === 'chat'"
                :messages="roomChatMessages"
                :member-status-by-user-id="roomMemberStatusByUserId"
                :send-label="t('room.chat.send')"
                :loading="roomMessagesState.isLoading"
                :sending="roomMessagesState.isSending"
                :loading-history="roomMessagesState.isLoadingHistory"
                :has-older="hasOlderMessages"
                :error="roomMessagesState.error"
                :loading-label="t('common.loading')"
                :empty-label="t('room.chatEmpty')"
                :send-message="handleSend"
                :capture-screenshot="handleCopyPlayerScreenshot"
                @load-older="loadOlderRoomMessages"
              />

              <RoomMembersTab
                v-if="!theaterLayout.isTheaterMode.value || !theaterLayout.isNarrowTheaterViewport.value"
                v-show="activePanel === 'members'"
                :members="roomMemberItems"
                :search-placeholder="t('room.members.searchPlaceholder')"
                :invite-label="t('room.members.invite')"
                :leave-room-label="t('room.members.leaveRoom')"
                :disband-room-label="t('room.members.disbandRoom')"
                :is-owner="currentUserIsOwner"
                :can-remove-members="currentUserCanRemoveMembers"
                :action-disabled="memberDangerActionDisabled"
                :leaving="isLeavingRoom"
                :disbanding="isDisbandingRoom"
                :pending-join-requests="pendingMemberInviteStates"
                :setting-manager-user-ids="settingManagerUserIds"
                :removing-member-user-ids="removingMemberUserIds"
                :loading="membersLoading"
                :loading-label="t('common.loading')"
                :empty-label="membersError || t('room.membersEmpty')"
                @leave-room="handleLeaveRoom"
                @disband-room="handleDisbandRoom"
                @invite-user="handleInviteUser"
                @set-manager="handleSetMemberManager"
                @unset-manager="handleUnsetMemberManager"
                @remove-member="handleRemoveRoomMember"
              />

              <RoomRequestsTab
                v-if="!theaterLayout.isTheaterMode.value || !theaterLayout.isNarrowTheaterViewport.value"
                v-show="activePanel === 'requests'"
                :loading="requestsLoading"
                :error="requestsError"
                :empty-label="t('room.requestsEmpty')"
                :items="roomRequestItems"
                :is-request-action-loading="isRequestActionLoading"
                @approve="approveRequest"
                @reject="rejectRequest"
              />

              <RoomSettingsTab
                v-if="!theaterLayout.isTheaterMode.value || !theaterLayout.isNarrowTheaterViewport.value"
                v-show="activePanel === 'settings'"
                :room="room"
                :room-settings="roomSettings"
                :settings-loading="roomSettingsLoading"
                :settings-error="roomSettingsError"
                :settings-saving="roomSettingsSaving"
                :can-manage-room-settings="canManageRoomRequests"
                :is-owner="currentUserIsOwner"
                :local-sync-strategy="localSyncStrategy"
                :local-sync-options="localSyncOptions"
                :danmaku-enabled="danmakuSettings.enabled"
                :danmaku-opacity="danmakuSettings.opacity"
                :danmaku-speed="danmakuSettings.speed"
                :bilibili-danmaku="bilibiliDanmakuSettings"
                :bilibili-danmaku-available="playbackSourceType === 'bilibili' && Boolean(localBilibiliMedia)"
                @reload-bilibili-danmaku="playerStageRef?.reloadBilibiliDanmaku()"
                @save="handleSaveSettings"
              />
            </BaseCard>
          </aside>
        </div>
      </template>
    </div>
  </BaseLayout>
  <BaseDialog
    :model-value="realtime.isRoomSessionReplaced.value"
    :close-on-overlay="false"
    :close-on-esc="false"
    :z-index="200"
    :aria-label="t('room.realtime.replacedTitle')"
  >
    <BaseCard class="sessionReplacedCard">
      <h2 class="sessionReplacedTitle">{{ t('room.realtime.replacedTitle') }}</h2>
      <p class="sessionReplacedMessage">{{ t('room.realtime.sessionClosed.entered_elsewhere') }}</p>
      <BaseButton class="sessionReplacedAction" variant="primary" @click="router.replace('/')">
        {{ t('room.realtime.backHome') }}
      </BaseButton>
    </BaseCard>
  </BaseDialog>
</template>

<style scoped>
.sessionReplacedCard {
  display: grid;
  justify-items: start;
  gap: 16px;
  padding: 24px;
  box-shadow: var(--shadow-lg, 0 10px 30px rgb(0 0 0 / 0.18));
}

.sessionReplacedTitle,
.sessionReplacedMessage {
  margin: 0;
}

.sessionReplacedTitle {
  font-size: 18px;
  color: var(--c-text);
}

.sessionReplacedMessage {
  color: var(--c-text-muted);
  line-height: 1.5;
}

.sessionReplacedAction {
  justify-self: end;
}

.roomShell {
  display: grid;
  grid-template-rows: auto minmax(0, 1fr);
  gap: 16px;
  padding-top: 6px;
  min-height: 0;
}

.state {
  color: var(--c-text-muted);
  font-size: 14px;
}

.state.error {
  color: var(--c-danger);
}

.topStrip {
  padding: 18px 20px;
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 16px;
  background:
    radial-gradient(circle at top right, rgb(210 233 255 / 0.75), transparent 28%),
    linear-gradient(180deg, color-mix(in srgb, var(--c-surface) 92%, white), color-mix(in srgb, var(--c-surface) 88%, var(--c-bg)));
}

.roomIntro {
  min-width: 0;
}

.roomName {
  margin: 0;
  font-size: 24px;
  color: var(--c-text);
}

.statusBar {
  margin-top: 10px;
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
}

.mainGrid {
  display: grid;
  grid-template-columns: minmax(0, 1fr) minmax(260px, 320px);
  gap: 16px;
  align-items: start;
}

.mainGrid.theaterMode {
  position: fixed;
  top: var(--room-visual-viewport-offset-top, 0px);
  right: 0;
  bottom: auto;
  left: 0;
  z-index: 80;
  height: var(--room-visual-viewport-height, 100dvh);
  min-height: 0;
  padding: 16px;
  box-sizing: border-box;
  gap: 0;
  align-items: stretch;
  grid-template-rows: minmax(0, 1fr);
  background:
    radial-gradient(
      circle at top left,
      color-mix(in srgb, var(--c-primary) 14%, transparent),
      transparent 34%
    ),
    linear-gradient(
      145deg,
      color-mix(in srgb, var(--c-bg) 92%, var(--c-surface)),
      color-mix(in srgb, var(--c-surface) 84%, var(--c-bg))
    );
}

:global([data-theme="dark"]) .mainGrid.theaterMode {
  background:
    radial-gradient(circle at top left, rgb(65 93 126 / 0.26), transparent 32%),
    linear-gradient(145deg, rgb(10 14 20), rgb(18 24 34));
}

.stageColumn,
.workspaceColumn {
  min-width: 0;
}

.workspaceColumn {
  align-self: start;
  height: 100%;
  max-height: 100%;
  overflow: hidden;
}

.mainGrid.theaterMode .stageColumn,
.mainGrid.theaterMode .workspaceColumn {
  align-self: stretch;
  height: 100%;
  max-height: 100%;
  overflow: hidden;
}

.stageCard {
  position: relative;
  padding: 16px;
  background:
    linear-gradient(180deg, color-mix(in srgb, var(--c-surface) 92%, white), color-mix(in srgb, var(--c-surface) 86%, var(--c-bg)));
  overflow: visible;
  z-index: 2;
}

.stageContent {
  display: grid;
  gap: 14px;
}

.mainGrid.theaterMode .stageCard {
  height: 100%;
  min-height: 0;
  padding: 0;
  border: 0;
  border-radius: 0;
  background: transparent;
  overflow: hidden;
}

.mainGrid.theaterMode .stageContent {
  height: 100%;
  min-height: 0;
  display: grid;
  grid-template-rows: minmax(0, 1fr) auto;
  gap: 12px;
}

.mainGrid.theaterMode .playerStage {
  width: 100%;
  height: 100%;
  min-height: 0;
}

.mainGrid.theaterMode .playerStage :deep(.playerSurface) {
  height: 100%;
  aspect-ratio: auto;
}

.mainGrid.theaterMode .playbackControls {
  width: 100%;
}

.mainGrid.webFullscreen .stageCard {
  position: fixed;
  inset: 0;
  z-index: 120;
  width: 100vw;
  height: 100dvh;
  min-height: 0;
  padding: 16px;
  border: 0;
  border-radius: 0;
  background:
    radial-gradient(
      circle at top left,
      color-mix(in srgb, var(--c-primary) 14%, transparent),
      transparent 34%
    ),
    linear-gradient(
      145deg,
      color-mix(in srgb, var(--c-bg) 92%, var(--c-surface)),
      color-mix(in srgb, var(--c-surface) 84%, var(--c-bg))
    );
  box-shadow: none;
  overflow: hidden;
}

:global([data-theme="dark"]) .mainGrid.webFullscreen .stageCard {
  background:
    radial-gradient(circle at top left, rgb(65 93 126 / 0.26), transparent 32%),
    linear-gradient(145deg, rgb(10 14 20), rgb(18 24 34));
}

.mainGrid.webFullscreen .stageContent {
  width: 100%;
  height: 100%;
  min-height: 0;
  display: grid;
  grid-template-rows: minmax(0, 1fr) auto;
  gap: 12px;
}

.mainGrid.webFullscreen .playerStage {
  width: 100%;
  height: 100%;
  min-height: 0;
}

.mainGrid.webFullscreen .playerStage :deep(.playerShell) {
  height: 100%;
  border: 0;
  border-radius: 16px;
  background: #05070a;
  box-shadow: none;
  overflow: hidden;
}

.mainGrid.webFullscreen .playerStage :deep(.playerSurface) {
  height: 100%;
  aspect-ratio: auto;
  border-radius: inherit;
  overflow: hidden;
}

.mainGrid.webFullscreen .playerStage :deep(.playerVideo) {
  border-radius: inherit;
}

.mainGrid.webFullscreen .playbackControls {
  width: 100%;
}

.stageSyncGateOverlay {
  position: absolute;
  inset: 0;
  z-index: 8;
  border: 0;
  display: grid;
  place-items: center;
  padding: 24px;
  background:
    radial-gradient(circle at center, color-mix(in srgb, var(--c-primary) 14%, transparent), transparent 44%),
    color-mix(in srgb, var(--c-surface) 70%, transparent);
  color: var(--c-text);
  cursor: pointer;
  transition: background-color 160ms ease;
  backdrop-filter: blur(3px);
}

.stageSyncGateOverlay:hover {
  background:
    radial-gradient(circle at center, color-mix(in srgb, var(--c-primary) 18%, transparent), transparent 46%),
    color-mix(in srgb, var(--c-surface) 64%, transparent);
}

:global([data-theme="dark"]) .stageSyncGateOverlay {
  background:
    radial-gradient(circle at center, rgb(98 165 255 / 0.16), transparent 42%),
    rgb(3 7 12 / 0.68);
  color: rgb(245 248 252 / 0.96);
}

:global([data-theme="dark"]) .stageSyncGateOverlay:hover {
  background:
    radial-gradient(circle at center, rgb(98 165 255 / 0.22), transparent 44%),
    rgb(3 7 12 / 0.62);
}

.stageSyncGatePrompt {
  min-width: min(220px, 100%);
  min-height: 52px;
  padding: 12px 20px;
  border: 1px solid color-mix(in srgb, var(--c-primary) 18%, var(--c-border));
  border-radius: 14px;
  background: color-mix(in srgb, var(--c-surface) 86%, white);
  box-shadow:
    0 18px 42px rgb(20 31 45 / 0.12),
    inset 0 1px 0 rgb(255 255 255 / 0.5);
  display: inline-flex;
  align-items: center;
  justify-content: center;
}

:global([data-theme="dark"]) .stageSyncGatePrompt {
  border-color: rgb(255 255 255 / 0.2);
  background: rgb(255 255 255 / 0.1);
  box-shadow:
    0 18px 42px rgb(0 0 0 / 0.3),
    inset 0 1px 0 rgb(255 255 255 / 0.1);
  backdrop-filter: blur(12px);
}

.stageSyncGateTitle {
  font-size: 17px;
  font-weight: 700;
  letter-spacing: 0;
}

.theaterDivider {
  height: 100%;
  display: grid;
  place-items: center;
  cursor: col-resize;
  touch-action: none;
}

.dividerHandle {
  width: 3px;
  height: 78px;
  border-radius: 999px;
  background: color-mix(in srgb, var(--c-text-muted) 62%, var(--c-border));
  transition:
    background-color 160ms ease,
    box-shadow 180ms ease,
    height 180ms ease;
}

:global([data-theme="dark"]) .dividerHandle {
  background: rgb(255 255 255 / 0.18);
}

.theaterDivider:hover .dividerHandle,
.theaterDivider.resizing .dividerHandle {
  height: 112px;
  background: color-mix(in srgb, var(--c-primary) 62%, white);
  box-shadow: 0 0 0 4px rgb(255 255 255 / 0.08);
}

.workspaceCard {
  display: grid;
  grid-template-rows: auto minmax(0, 1fr);
  gap: 0;
  height: 100%;
  overflow: hidden;
  max-height: 100%;
}

.workspaceCard.theaterWorkspaceCard {
  grid-template-rows: minmax(0, 1fr);
  height: 100%;
  max-height: 100%;
  border-radius: 16px;
  border-color: rgb(255 255 255 / 0.12);
  background: color-mix(in srgb, var(--c-surface) 94%, var(--c-bg));
  box-shadow: 0 20px 46px rgb(0 0 0 / 0.22);
}

:global([data-theme="dark"]) .workspaceCard.theaterWorkspaceCard {
  background: color-mix(in srgb, var(--c-surface) 92%, rgb(18 24 34));
}

:deep(.workspaceCard.card) {
  padding: 0;
}

@media (max-width: 720px) {
  :deep(.page) {
    height: calc(100dvh - 56px);
    padding: 8px;
    overflow: hidden;
    box-sizing: border-box;
  }

  :deep(.container) {
    height: 100%;
  }

  .roomShell {
    height: 100%;
    overflow: hidden;
  }

  .mainGrid {
    grid-template-columns: 1fr;
    grid-template-rows: auto minmax(0, 1fr);
    height: 100%;
    min-height: 0;
  }

  .workspaceCard {
    min-height: 0;
  }

  .workspaceColumn {
    min-height: 0;
    overflow: hidden;
  }

  .mainGrid.mobileTheaterMode {
    --room-mobile-statusbar-height: max(env(safe-area-inset-top, 0px), 24px);
    --room-mobile-bottom-safe-height: max(env(safe-area-inset-bottom, 0px), 10px);
    position: fixed;
    top: var(--room-visual-viewport-offset-top, 0px);
    right: 0;
    bottom: auto;
    left: 0;
    z-index: 80;
    height: var(--room-visual-viewport-height, 100dvh);
    min-height: 0;
    padding:
      var(--room-mobile-statusbar-height)
      0
      calc(var(--room-keyboard-inset, 0px) + var(--room-mobile-bottom-safe-height));
    gap: 0;
    box-sizing: border-box;
    grid-template-columns: minmax(0, 1fr) !important;
    grid-template-rows: auto minmax(0, 1fr) !important;
    align-items: stretch;
    overflow: hidden;
  }

  .mainGrid.mobileTheaterMode::before {
    content: "";
    position: absolute;
    top: 0;
    right: 0;
    left: 0;
    height: var(--room-mobile-statusbar-height);
    background: #05070a;
    pointer-events: none;
  }

  .mainGrid.mobileTheaterMode .stageColumn {
    position: relative;
    z-index: 3;
    align-self: start;
    height: auto;
    max-height: none;
    overflow: visible;
  }

  .mainGrid.mobileTheaterMode .stageCard {
    height: auto;
    min-height: 0;
    padding: 0;
    border: 0;
    border-radius: 0;
    background: transparent;
    overflow: visible;
  }

  .mainGrid.mobileTheaterMode .stageContent {
    height: auto;
    min-height: 0;
    display: grid;
    grid-template-rows: auto auto;
    gap: 0;
    padding: 0;
    box-sizing: border-box;
  }

  .mainGrid.mobileTheaterMode .playerStage {
    width: 100%;
    height: auto;
    min-height: 0;
  }

  .mainGrid.mobileTheaterMode .playerStage :deep(.playerSurface) {
    height: auto;
    aspect-ratio: 16 / 9;
  }

  .mainGrid.mobileTheaterMode .playbackControls {
    position: relative;
    z-index: 4;
    width: 100%;
  }

  .mainGrid.mobileTheaterMode .workspaceColumn {
    position: relative;
    z-index: 1;
    min-height: 0;
    height: 100%;
    max-height: 100%;
    display: grid;
    padding: 0;
    box-sizing: border-box;
    overflow: hidden;
  }

  .mainGrid.mobileTheaterMode .workspaceCard {
    height: 100%;
    min-height: 0;
    max-height: 100%;
    border: 0;
    border-radius: 0;
    background: color-mix(in srgb, var(--c-surface) 92%, rgb(18 24 34));
    overflow: hidden;
  }

  .mainGrid.mobileTheaterMode :deep(.chatPanelBody) {
    padding: 0 10px 10px;
  }
}

@media (max-width: 800px) {
  .topStrip {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 10px;
  }
}

@media (max-width: 640px) {
  .topStrip,
  .stageCard {
    padding: 12px;
  }

  .roomName {
    font-size: 20px;
  }

  .topStrip {
    gap: 8px;
  }

  .statusBar {
    margin-top: 0;
    flex-wrap: nowrap;
    justify-content: flex-end;
  }

  .statusBar :deep(.pill) {
    min-width: 0;
  }
}

:global(body.icinema-room-theater-active .app > .header) {
  display: none;
}

:global(body.icinema-room-theater-active .app > .body) {
  grid-template-columns: 1fr;
  min-height: 100dvh;
}

:global(body.icinema-room-theater-active .app > .body > .sidebar) {
  display: none;
}

:global(body.icinema-room-theater-active .app > .body > .content) {
  z-index: 90;
}

:global(body.icinema-room-web-fullscreen-active .app > .header) {
  display: none;
}

:global(body.icinema-room-web-fullscreen-active .app > .body) {
  grid-template-columns: 1fr;
  min-height: 100dvh;
}

:global(body.icinema-room-web-fullscreen-active .app > .body > .sidebar) {
  display: none;
}

:global(body.icinema-room-web-fullscreen-active .app > .body > .content) {
  z-index: 130;
}

:global(body.icinema-room-web-fullscreen-active) {
  overflow: hidden;
}
</style>
