/**
 * Single-source-of-truth clock time controller for clock-in / clock-out capture flow.
 * Guarantees that camera calibration time, form time input, live watermark preview,
 * baked watermark photo (including WHMETA), and submitted record clockIn/clockOut
 * ALWAYS read and write the exact same canonical HH:MM value.
 */

import { parseTimeToMinutes } from './date.js';

export function createClockTimeSource({ initialTime = '', allowClockTimeEdit = false } = {}) {
  let currentTime = parseTimeToMinutes(initialTime) !== null ? initialTime : '';
  let userEdited = false;
  let lockedByPhoto = false;

  return {
    getTime() {
      return currentTime;
    },
    isUserEdited() {
      return userEdited;
    },
    isLockedByPhoto() {
      return lockedByPhoto;
    },
    setCalibratedTime(hhmm) {
      if (!allowClockTimeEdit || parseTimeToMinutes(hhmm) === null) {
        return { changed: false, time: currentTime };
      }
      currentTime = hhmm;
      userEdited = true;
      return { changed: true, time: currentTime };
    },
    setGalleryTime(hhmm) {
      currentTime = parseTimeToMinutes(hhmm) !== null ? hhmm : '';
      lockedByPhoto = true;
      return { changed: true, time: currentTime };
    },
    onTick(liveHHMM) {
      if (userEdited || lockedByPhoto) {
        return { changed: false, time: currentTime };
      }
      if (parseTimeToMinutes(liveHHMM) === null || currentTime === liveHHMM) {
        return { changed: false, time: currentTime };
      }
      currentTime = liveHHMM;
      return { changed: true, time: currentTime };
    },
    onPhotoSnap(liveHHMM) {
      lockedByPhoto = true;
      if (!userEdited && parseTimeToMinutes(liveHHMM) !== null) {
        currentTime = liveHHMM;
        return { changed: true, time: currentTime };
      }
      return { changed: false, time: currentTime };
    },
    onPhotoCleared() {
      lockedByPhoto = false;
      return { time: currentTime, userEdited };
    },
    onSubmit() {
      return currentTime;
    },
    resetToLiveTime(liveHHMM) {
      userEdited = false;
      lockedByPhoto = false;
      if (parseTimeToMinutes(liveHHMM) !== null) {
        currentTime = liveHHMM;
      }
      return { time: currentTime, userEdited: false, lockedByPhoto: false };
    },
  };
}
