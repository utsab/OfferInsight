// Screen capture settings for the Deep Work room, plus the error handling around them.
//
// Chrome on macOS can fail to start an "Entire screen" capture with
// NotReadableError "Timeout starting video source" (sharing a window still works).
// Asking for less (5 fps instead of LiveKit's default 30) lightens the capture, and
// after a failed start the next try asks for no size or frame rate at all.

/** What a screen track gets: 1080p at 5 fps. Partners see a small tile and the AI uses 640x360 frames. */
export const SCREEN_CAPTURE_RESOLUTION = { width: 1920, height: 1080, frameRate: 5 } as const;

/** No constraints: LiveKit leaves size and frame rate to the browser when width and height are 0. */
export const SCREEN_CAPTURE_FALLBACK_RESOLUTION = { width: 0, height: 0 } as const;

export type ScreenCaptureResolution = { width: number; height: number; frameRate?: number };

/** The resolution for the next try: none after the browser failed to start the last capture. */
export function screenCaptureResolution(lastStartFailed: boolean): ScreenCaptureResolution {
  return lastStartFailed ? SCREEN_CAPTURE_FALLBACK_RESOLUTION : SCREEN_CAPTURE_RESOLUTION;
}

function errorName(err: unknown): string {
  return err && typeof err === 'object' && 'name' in err ? String((err as { name: unknown }).name) : '';
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : '';
}

/** The person cancelled the picker, or the browser or OS blocked capture. */
export function isShareBlockedError(err: unknown): boolean {
  return errorName(err) === 'NotAllowedError' || /permission/i.test(errorMessage(err));
}

/** The person picked something, but the browser could not start capturing it. */
export function isVideoSourceStartError(err: unknown): boolean {
  const name = errorName(err);
  return name === 'NotReadableError' || name === 'AbortError' || /video source/i.test(errorMessage(err));
}

export const SHARE_BLOCKED_MESSAGE =
  'Screen sharing was cancelled or blocked by the browser. Click Share screen to try again.';

export const VIDEO_SOURCE_START_MESSAGE =
  "Your browser couldn't start sharing that screen. Click Share screen to try again, or pick a window instead. " +
  'On a Mac, check that your browser is allowed under System Settings > Privacy & Security > Screen & System Audio Recording, then restart the browser.';

/** The message shown under the screen when sharing fails to start. */
export function shareErrorMessage(err: unknown): string {
  if (isShareBlockedError(err)) return SHARE_BLOCKED_MESSAGE;
  if (isVideoSourceStartError(err)) return VIDEO_SOURCE_START_MESSAGE;
  return errorMessage(err) || 'Could not start screen sharing.';
}
