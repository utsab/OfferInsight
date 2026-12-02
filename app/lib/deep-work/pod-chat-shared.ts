/**
 * Pod chat shapes and limits shared by the server and the room page (no Prisma or LiveKit
 * server imports, so the browser can use it).
 */
export const MAX_POD_MESSAGE_CHARS = 1000;
/** Topic of the LiveKit data packets that carry pod chat events. */
export const POD_CHAT_TOPIC = 'pod-chat';

export type PodChatMessageView = {
  id: string;
  /** LiveKit identity (user id) of the author */
  authorIdentity: string;
  authorName: string;
  /** null once an instructor removed it */
  content: string | null;
  removed: boolean;
  createdAt: string;
};

/** What the server pushes into the room. */
export type PodChatEvent =
  | { type: 'message'; podId: string; message: PodChatMessageView }
  | { type: 'removed'; podId: string; messageId: string };

/** Add a message once (a push and a reload can both bring it), keeping time order. */
export function mergePodMessage(list: PodChatMessageView[], message: PodChatMessageView): PodChatMessageView[] {
  if (list.some((m) => m.id === message.id)) return list;
  return [...list, message].sort((a, b) => a.createdAt.localeCompare(b.createdAt));
}

/** Mark a message removed in place. */
export function markPodMessageRemoved(list: PodChatMessageView[], messageId: string): PodChatMessageView[] {
  return list.map((m) => (m.id === messageId ? { ...m, content: null, removed: true } : m));
}

/** LiveKit identities of instructors who drop in to watch a pod start with this. */
export const OBSERVER_IDENTITY_PREFIX = 'instructor-';

export function isObserverIdentity(identity: string): boolean {
  return identity.startsWith(OBSERVER_IDENTITY_PREFIX);
}

/** How an instructor shows up in a pod (their LiveKit name and their chat messages). */
export function instructorDisplayName(displayName: string | null | undefined): string {
  return displayName?.trim() ? `Instructor (${displayName.trim()})` : 'Instructor';
}
