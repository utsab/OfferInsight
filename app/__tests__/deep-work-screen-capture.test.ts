import {
  SCREEN_CAPTURE_FALLBACK_RESOLUTION,
  SCREEN_CAPTURE_RESOLUTION,
  SHARE_BLOCKED_MESSAGE,
  VIDEO_SOURCE_START_MESSAGE,
  isShareBlockedError,
  isVideoSourceStartError,
  screenCaptureResolution,
  shareErrorMessage,
} from '@/app/lib/deep-work/screen-capture';

function domError(name: string, message: string): Error {
  const err = new Error(message);
  err.name = name;
  return err;
}

describe('screen capture settings', () => {
  it('asks for 1080p at 5 fps by default', () => {
    expect(screenCaptureResolution(false)).toEqual({ width: 1920, height: 1080, frameRate: 5 });
    expect(screenCaptureResolution(false)).toBe(SCREEN_CAPTURE_RESOLUTION);
  });

  it('asks for no size or frame rate after a failed start', () => {
    expect(screenCaptureResolution(true)).toBe(SCREEN_CAPTURE_FALLBACK_RESOLUTION);
    expect(SCREEN_CAPTURE_FALLBACK_RESOLUTION).toEqual({ width: 0, height: 0 });
  });
});

describe('share errors', () => {
  const timeout = domError('NotReadableError', 'Timeout starting video source');

  it('treats Chrome\'s entire-screen timeout as a start failure, not a block', () => {
    expect(isVideoSourceStartError(timeout)).toBe(true);
    expect(isShareBlockedError(timeout)).toBe(false);
    expect(shareErrorMessage(timeout)).toBe(VIDEO_SOURCE_START_MESSAGE);
  });

  it('treats other start failures the same way', () => {
    expect(isVideoSourceStartError(domError('AbortError', 'Could not start video source'))).toBe(true);
    expect(isVideoSourceStartError(domError('Error', 'Could not start video source'))).toBe(true);
  });

  it('keeps the cancelled/blocked message', () => {
    const denied = domError('NotAllowedError', 'Permission denied');
    expect(isShareBlockedError(denied)).toBe(true);
    expect(shareErrorMessage(denied)).toBe(SHARE_BLOCKED_MESSAGE);
  });

  it('passes other errors through', () => {
    expect(shareErrorMessage(new Error('Screen sharing was cancelled.'))).toBe('Screen sharing was cancelled.');
    expect(shareErrorMessage('weird')).toBe('Could not start screen sharing.');
    expect(isVideoSourceStartError(new Error('Screen sharing was cancelled.'))).toBe(false);
  });
});
