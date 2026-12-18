import { useEffect } from 'react';

interface LaunchFileHandle {
  getFile(): Promise<File>;
}

interface LaunchParams {
  files?: readonly LaunchFileHandle[];
}

interface LaunchQueue {
  setConsumer(consumer: (params: LaunchParams) => void): void;
}

/**
 * The backup wizard: when the garage owner shares a backup file to the
 * installed app (WhatsApp share sheet -> RQ), Chrome hands the file to the
 * running PWA through window.launchQueue (manifest share_target). No folder
 * hunting, no file picker — the file arrives already chosen.
 */
export function useBackupShareTarget(onFile: (file: File) => void, enabled = true): void {
  useEffect(() => {
    if (!enabled) return;
    const queue = (window as unknown as { launchQueue?: LaunchQueue }).launchQueue;
    if (!queue?.setConsumer) return;
    queue.setConsumer((params) => {
      const handle = params?.files?.[0];
      if (!handle) return;
      handle
        .getFile()
        .then((file) => onFile(file))
        .catch(() => {});
    });
  }, [onFile, enabled]);
}
