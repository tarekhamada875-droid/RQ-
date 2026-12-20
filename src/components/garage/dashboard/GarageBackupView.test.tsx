import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { GarageBackupView } from './GarageBackupView';
import { createMemoryNotebookStorage } from '../../../offline/memoryStorage';
import { setNotebookForTests } from '../../../offline/notebookInstance';
import { buildBackup, backupFingerprint, BACKUP_FORMAT } from '../../../offline/backup';
import type { NotebookGarageProfile } from '../../../offline/types';
import type { Garage } from '../../../types';

vi.mock('../../../hooks/useBodyScrollLock', () => ({ useBodyScrollLock: () => {} }));

const garage: Garage = {
  id: 'garage-1',
  name: 'جراج النصر',
  phone: '01000000000',
  hourlyRate: 10,
  overnightRate: 20,
  createdAt: '2026-01-01',
} as unknown as Garage;

const profile: NotebookGarageProfile = {
  exists: true,
  isDeleting: false,
  isLocked: false,
  isSuspended: false,
  hourlyRate: 10,
  overnightRate: 20,
  lastTransactionDate: null,
  totalRevenue: 0,
  totalVehiclesOut: 0,
  packageEndsAt: 1893456000000,
  subscribersSyncedAt: null,
};

const createObjectUrl = vi.fn((..._args: unknown[]) => 'blob:mock');
const revokeObjectUrl = vi.fn();

async function makeBackupFile(garageId = garage.id): Promise<File> {
  const storage = createMemoryNotebookStorage();
  await storage.putGarageProfile(profile);
  const backup = await buildBackup(storage, garageId);
  return new File([JSON.stringify(backup)], 'RQ-Backup-x.json', { type: 'application/json' });
}

function giantSaveButton() {
  return screen.getByRole('button', { name: /دوس هنا تحفظ سياراتك/ });
}

describe('GarageBackupView', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    createObjectUrl.mockClear();
    revokeObjectUrl.mockClear();
    delete (navigator as unknown as { canShare?: unknown }).canShare;
    delete (navigator as unknown as { share?: unknown }).share;
    window.localStorage.clear();
    setNotebookForTests(createMemoryNotebookStorage());
    Object.defineProperty(URL, 'createObjectURL', { value: createObjectUrl, writable: true });
    Object.defineProperty(URL, 'revokeObjectURL', { value: revokeObjectUrl, writable: true });
  });

  it('shows the one giant save button with the never-backed-up reminder in amber', () => {
    render(<GarageBackupView garage={garage} onClose={() => {}} />);
    expect(giantSaveButton()).toBeInTheDocument();
    const reminder = screen.getByText('عمر ما حفظت');
    expect(reminder.className).toContain('text-amber-300');
    expect(screen.getByRole('button', { name: /ابعت واتساب/ })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /ارجّع نسخة قديمة/ })).toBeInTheDocument();
  });

  it('shows the stale reminder in amber when the last backup is older than a week', () => {
    window.localStorage.setItem('rq-last-backup-at', String(Date.now() - 9 * 24 * 60 * 60 * 1000));
    render(<GarageBackupView garage={garage} onClose={() => {}} />);
    const reminder = screen.getByText(/متسجلش من/);
    expect(reminder.className).toContain('text-amber-300');
  });

  it('saves through the giant button with a smart-named file and stamps the last backup time and fingerprint', async () => {
    const storage = createMemoryNotebookStorage();
    await storage.putGarageProfile(profile);
    setNotebookForTests(storage);

    render(<GarageBackupView garage={garage} onClose={() => {}} />);
    fireEvent.click(giantSaveButton());

    await waitFor(() => {
      expect(createObjectUrl).toHaveBeenCalled();
    });
    const blobArg = createObjectUrl.mock.calls[0]?.[0] as Blob;
    const text = await blobArg.text();
    const parsed = JSON.parse(text);
    expect(parsed.format).toBe(BACKUP_FORMAT);
    expect(parsed.garageId).toBe(garage.id);

    await waitFor(() => {
      expect(window.localStorage.getItem('rq-last-backup-at')).not.toBeNull();
    });
    const expectedFingerprint = backupFingerprint(await buildBackup(storage, garage.id));
    expect(window.localStorage.getItem('rq-last-backup-hash')).toBe(expectedFingerprint);
    expect(screen.getByText('اتحفظت')).toBeInTheDocument();
    expect(await screen.findByText('النسخة في ملفات الهاتف')).toBeInTheDocument();
    const savedButton = screen.getByText('اتحفظت').closest('button') as HTMLButtonElement;
    expect(savedButton).toBeDisabled();
    const callsAfterSave = createObjectUrl.mock.calls.length;
    fireEvent.click(savedButton);
    expect(createObjectUrl.mock.calls.length).toBe(callsAfterSave);
  });

  it('sleeps when the phone data is identical to the last backup', async () => {
    const storage = createMemoryNotebookStorage();
    await storage.putGarageProfile(profile);
    setNotebookForTests(storage);
    const fingerprint = backupFingerprint(await buildBackup(storage, garage.id));
    window.localStorage.setItem('rq-last-backup-hash', fingerprint);
    window.localStorage.setItem('rq-last-backup-at', String(Date.now() - 2 * 60 * 60 * 1000));

    render(<GarageBackupView garage={garage} onClose={() => {}} />);
    expect(await screen.findByText('محفوظ')).toBeInTheDocument();
    expect(screen.getByText('بياناتك زي النسخة الأخيرة — مفيش جديد')).toBeInTheDocument();
    const button = screen.getByText('محفوظ').closest('button') as HTMLButtonElement;
    expect(button).toBeDisabled();
    expect(screen.getByRole('button', { name: /ابعت واتساب/ })).toBeDisabled();
  });

  it('wakes up when the data changed after the last backup', async () => {
    const storage = createMemoryNotebookStorage();
    await storage.putGarageProfile(profile);
    setNotebookForTests(storage);
    window.localStorage.setItem('rq-last-backup-hash', 'stale-hash');
    window.localStorage.setItem('rq-last-backup-at', String(Date.now() - 2 * 60 * 60 * 1000));

    render(<GarageBackupView garage={garage} onClose={() => {}} />);
    expect(await screen.findByText(/سيارة · .*مشتركين/)).toBeInTheDocument();
    expect(giantSaveButton()).toBeEnabled();
  });

  it('rejects a file that is not an RQ backup', async () => {
    render(<GarageBackupView garage={garage} onClose={() => {}} />);
    const input = document.querySelector('input[type="file"]') as HTMLInputElement;
    const file = new File(['{"hello":"world"}'], 'random.json', { type: 'application/json' });

    await act(async () => {
      fireEvent.change(input, { target: { files: [file] } });
    });

    expect(await screen.findByRole('alert')).toHaveTextContent('هذا ليس ملف نسخة احتياطية من RQ');
  });

  it('blocks a backup belonging to another garage', async () => {
    render(<GarageBackupView garage={garage} onClose={() => {}} />);
    const input = document.querySelector('input[type="file"]') as HTMLInputElement;
    const file = await makeBackupFile('garage-other');

    await act(async () => {
      fireEvent.change(input, { target: { files: [file] } });
    });

    expect(await screen.findByRole('alert')).toHaveTextContent('هذا الملف يخص جراج آخر');
  });

  it('previews a valid backup as big numbers and restores it only after confirmation', async () => {
    const target = createMemoryNotebookStorage();
    await target.putGarageProfile({ ...profile, hourlyRate: 99 });
    setNotebookForTests(target);

    render(<GarageBackupView garage={garage} onClose={() => {}} />);
    const input = document.querySelector('input[type="file"]') as HTMLInputElement;
    const file = await makeBackupFile();

    await act(async () => {
      fireEvent.change(input, { target: { files: [file] } });
    });

    expect(await screen.findByText('النسخة دي فيها:')).toBeInTheDocument();
    expect(screen.getByText('سيارة')).toBeInTheDocument();
    expect(screen.getByText('مشتركين')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'استبدل بيانات الهاتف ده' }));

    expect(await screen.findByText('كل حاجة رجعت زي ما كانت')).toBeInTheDocument();
    const restored = await target.getGarageProfile();
    expect(restored?.hourlyRate).toBe(10);

    const restoredBackup = JSON.parse(await file.text());
    expect(window.localStorage.getItem('rq-last-restored-hash')).toBe(
      backupFingerprint(restoredBackup),
    );
  });

  it('warns and asks for a deliberate confirm when restoring the same file twice', async () => {
    const target = createMemoryNotebookStorage();
    await target.putGarageProfile(profile);
    setNotebookForTests(target);
    const file = await makeBackupFile();
    const backup = JSON.parse(await file.text());
    window.localStorage.setItem('rq-last-restored-hash', backupFingerprint(backup));

    render(<GarageBackupView garage={garage} onClose={() => {}} />);
    const input = document.querySelector('input[type="file"]') as HTMLInputElement;

    await act(async () => {
      fireEvent.change(input, { target: { files: [file] } });
    });

    expect(await screen.findByText('النسخة دي فيها:')).toBeInTheDocument();
    expect(screen.getByText('دي نفس آخر نسخة استعادتها — تأكد قبل ما تستبدل تاني')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'استبدل تاني' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'استبدل بيانات الهاتف ده' })).toBeNull();
  });

  it('keeps the restore file input strict: only .json backups are accepted', () => {
    render(<GarageBackupView garage={garage} onClose={() => {}} />);
    expect((document.querySelector('input[type="file"]') as HTMLInputElement).accept).toBe(
      '.json,application/json',
    );
  });

  it('keeps the WhatsApp button awake with a plain notice when WhatsApp refuses (owner report 2026-12-19)', async () => {
    const storage = createMemoryNotebookStorage();
    await storage.putGarageProfile(profile);
    setNotebookForTests(storage);
    Object.defineProperty(navigator, 'canShare', { value: () => true, configurable: true });
    const share = vi.fn(() => Promise.reject(new DOMException('denied', 'NotAllowedError')));
    Object.defineProperty(navigator, 'share', { value: share, configurable: true });

    render(<GarageBackupView garage={garage} onClose={() => {}} />);
    const whatsappButton = screen.getByRole('button', { name: /ابعت واتساب/ });
    fireEvent.click(whatsappButton);

    await waitFor(() => {
      expect(share).toHaveBeenCalled();
    });
    expect(await screen.findByText(/ما قدرناش نفتح واتساب/)).toBeInTheDocument();
    expect(whatsappButton).toBeEnabled();
    expect(giantSaveButton()).toBeEnabled();
    expect(createObjectUrl).not.toHaveBeenCalled();
    expect(window.localStorage.getItem('rq-last-backup-hash')).toBeNull();
    expect(window.localStorage.getItem('rq-last-backup-at')).toBeNull();
    expect(screen.queryByRole('alert')).toBeNull();

    fireEvent.click(whatsappButton);
    await waitFor(() => {
      expect(share).toHaveBeenCalledTimes(2);
    });
  });

  it('puts the giant button to sleep when the WhatsApp send succeeds', async () => {
    const storage = createMemoryNotebookStorage();
    await storage.putGarageProfile(profile);
    setNotebookForTests(storage);
    Object.defineProperty(navigator, 'canShare', { value: () => true, configurable: true });
    Object.defineProperty(navigator, 'share', { value: vi.fn(() => Promise.resolve()), configurable: true });

    render(<GarageBackupView garage={garage} onClose={() => {}} />);
    fireEvent.click(screen.getByRole('button', { name: /ابعت واتساب/ }));

    await waitFor(() => {
      expect(navigator.share).toHaveBeenCalled();
    });
    const sharedFile = (navigator.share as ReturnType<typeof vi.fn>).mock.calls[0]?.[0]?.files?.[0] as File;
    expect(sharedFile?.name).toBe('RQ-backup.json');
    expect((navigator.share as ReturnType<typeof vi.fn>).mock.calls[0]?.[0]?.title).toBe('RQ-backup.json');
    expect(await screen.findByText('اتحفظت')).toBeInTheDocument();
    expect(screen.getByText('النسخة في واتساب')).toBeInTheDocument();
    const expectedFingerprint = backupFingerprint(await buildBackup(storage, garage.id));
    expect(window.localStorage.getItem('rq-last-backup-hash')).toBe(expectedFingerprint);
    const savedButton = screen.getByText('اتحفظت').closest('button') as HTMLButtonElement;
    expect(savedButton).toBeDisabled();
    expect(createObjectUrl).not.toHaveBeenCalled();
  });

  it('falls back to a text file when the phone refuses JSON files for sharing', async () => {
    const storage = createMemoryNotebookStorage();
    await storage.putGarageProfile(profile);
    setNotebookForTests(storage);
    Object.defineProperty(navigator, 'canShare', {
      value: (data: { files?: File[] }) => data.files?.[0]?.type === 'text/plain',
      configurable: true,
    });
    const share = vi.fn((_data?: { files?: File[]; title?: string }) => Promise.resolve());
    Object.defineProperty(navigator, 'share', { value: share, configurable: true });

    render(<GarageBackupView garage={garage} onClose={() => {}} />);
    fireEvent.click(screen.getByRole('button', { name: /ابعت واتساب/ }));

    await waitFor(() => {
      expect(share).toHaveBeenCalled();
    });
    const sharedFile = share.mock.calls[0]?.[0]?.files?.[0] as File;
    expect(sharedFile.name).toBe('RQ-backup.json');
    expect(sharedFile.type).toBe('text/plain');
    const parsed = JSON.parse(await sharedFile.text());
    expect(parsed.format).toBe(BACKUP_FORMAT);
    expect(parsed.garageId).toBe(garage.id);
    expect(await screen.findByText('النسخة في واتساب')).toBeInTheDocument();
  });

  it('does not treat closing the share sheet as a failure', async () => {
    const storage = createMemoryNotebookStorage();
    await storage.putGarageProfile(profile);
    setNotebookForTests(storage);
    Object.defineProperty(navigator, 'canShare', { value: () => true, configurable: true });
    Object.defineProperty(navigator, 'share', {
      value: vi.fn(() => Promise.reject(new DOMException('cancelled', 'AbortError'))),
      configurable: true,
    });

    render(<GarageBackupView garage={garage} onClose={() => {}} />);
    fireEvent.click(screen.getByRole('button', { name: /ابعت واتساب/ }));

    await waitFor(() => {
      expect(navigator.share).toHaveBeenCalled();
    });
    expect(createObjectUrl).not.toHaveBeenCalled();
    expect(screen.queryByText('اتحفظت')).toBeNull();
    expect(screen.queryByText(/ما قدرناش نفتح واتساب/)).toBeNull();
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('explains itself when the phone cannot share files at all', async () => {
    const storage = createMemoryNotebookStorage();
    await storage.putGarageProfile(profile);
    setNotebookForTests(storage);

    render(<GarageBackupView garage={garage} onClose={() => {}} />);
    fireEvent.click(screen.getByRole('button', { name: /ابعت واتساب/ }));

    expect(await screen.findByText(/ما قدرناش نفتح واتساب/)).toBeInTheDocument();
    expect(createObjectUrl).not.toHaveBeenCalled();
    expect(window.localStorage.getItem('rq-last-backup-hash')).toBeNull();
    const giant = giantSaveButton();
    expect(giant).toBeEnabled();
    fireEvent.click(giant);
    await waitFor(() => {
      expect(createObjectUrl).toHaveBeenCalled();
    });
    expect(await screen.findByText('اتحفظت')).toBeInTheDocument();
  });
});
